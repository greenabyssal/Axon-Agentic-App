import type { FastifyInstance } from 'fastify';
import {
  RegisteredToolInputSchema,
  UserMemoryInputSchema,
  WebSearchSettingsInputSchema,
  type WebSearchSettingsPublic,
} from '@agentapp/shared';
import { maskSecret } from '../storage/vault.js';
import type { AppDatabase } from '../storage/db.js';
import type { SecretVault } from '../storage/vault.js';
import type { SkillsManager } from '../skills/manager.js';
import type { MediaRunner } from '../media/runner.js';
import type { TelegramService } from '../telegram/service.js';
import { collectCapabilitySnapshot } from '../pipeline/capabilityAdvisor.js';
import { executeRegisteredTool } from '../tools/executor.js';

export async function registerToolsRoutes(
  app: FastifyInstance,
  deps: {
    db: AppDatabase;
    vault: SecretVault;
    skillsManager?: SkillsManager;
    mediaRunner?: MediaRunner;
    telegramService?: TelegramService;
  }
): Promise<void> {
  const { db, vault, skillsManager, mediaRunner, telegramService } = deps;

  const webSearchPublic = (): WebSearchSettingsPublic => {
    const keys = vault.getWebSearchKeys();
    return {
      activeProvider: keys.brave ? 'brave' : keys.tavily ? 'tavily' : 'duckduckgo',
      braveKeyMasked: maskSecret(keys.brave),
      tavilyKeyMasked: maskSecret(keys.tavily),
    };
  };

  app.get('/api/web-search/settings', async () => webSearchPublic());

  app.put('/api/web-search/settings', async (req, reply) => {
    const parsed = WebSearchSettingsInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid web search settings' });
    }
    vault.setWebSearchKeys({ brave: parsed.data.braveApiKey, tavily: parsed.data.tavilyApiKey });
    return webSearchPublic();
  });

  app.get('/api/tools', async () => {
    return db.listTools();
  });

  app.post('/api/tools', async (req, reply) => {
    const parsed = RegisteredToolInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: parsed.error.issues[0]?.message ?? 'Invalid tool payload' });
    }
    if (db.getToolByName(parsed.data.name)) {
      return reply
        .code(409)
        .send({ error: `A tool named "${parsed.data.name}" is already registered.` });
    }
    const created = db.createTool(parsed.data);
    return reply.code(201).send(created);
  });

  app.patch<{ Params: { id: string } }>('/api/tools/:id', async (req, reply) => {
    const existing = db.getTool(req.params.id);
    if (!existing) {
      return reply.code(404).send({ error: 'Tool not found' });
    }
    const parsed = RegisteredToolInputSchema.partial().safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: parsed.error.issues[0]?.message ?? 'Invalid tool update' });
    }
    if (parsed.data.name && parsed.data.name !== existing.name && db.getToolByName(parsed.data.name)) {
      return reply
        .code(409)
        .send({ error: `A tool named "${parsed.data.name}" is already registered.` });
    }
    return db.updateTool(req.params.id, parsed.data);
  });

  app.delete<{ Params: { id: string } }>('/api/tools/:id', async (req, reply) => {
    const removed = db.deleteTool(req.params.id);
    if (!removed) {
      return reply.code(404).send({ error: 'Tool not found' });
    }
    return { ok: true };
  });

  app.post<{ Params: { id: string }; Body: { args?: string[] } }>(
    '/api/tools/:id/test',
    async (req, reply) => {
      const tool = db.getTool(req.params.id);
      if (!tool) {
        return reply.code(404).send({ error: 'Tool not found' });
      }
      const args = Array.isArray(req.body?.args) ? req.body.args.map(String) : [];
      try {
        const result = await executeRegisteredTool({
          tool: { ...tool, enabled: true },
          callArgs: args,
          knownSecrets: vault.getAllKnownSecrets(),
        });
        return { ok: true, ...result };
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  app.get('/api/capabilities', async () => {
    const tgConnected = telegramService
      ? telegramService.getStatus().state === 'connected'
      : false;
    const cap = skillsManager
      ? await collectCapabilitySnapshot({
          db,
          vault,
          skillsManager,
          runner: mediaRunner,
          telegramConnected: tgConnected,
        })
      : {
          activeProfile: null,
          hasGeminiAudioKey: false,
          hasSttConfigured: false,
          binaries: { ffmpeg: false, ffprobe: false, ytDlp: false },
          enabledSkillSlugs: [],
          telegramConnected: tgConnected,
        };

    return {
      ...cap,
      registeredTools: db.listTools().map((t) => ({
        id: t.id,
        name: t.name,
        description: t.description,
        runner: t.runner,
        enabled: t.enabled,
      })),
    };
  });

  app.get('/api/memories', async () => {
    return db.listMemories(50);
  });

  app.post('/api/memories', async (req, reply) => {
    const parsed = UserMemoryInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: parsed.error.issues[0]?.message ?? 'Invalid memory payload' });
    }
    return reply.code(201).send(db.upsertMemory({ ...parsed.data, source: 'manual' }));
  });

  app.delete<{ Params: { id: string } }>('/api/memories/:id', async (req, reply) => {
    const removed = db.deleteMemory(req.params.id);
    if (!removed) return reply.code(404).send({ error: 'Memory not found' });
    return { ok: true };
  });
}
