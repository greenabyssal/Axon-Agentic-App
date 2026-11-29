import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import type { AppDatabase } from './storage/db.js';
import type { SecretVault } from './storage/vault.js';
import type { WsHub } from './ws/hub.js';
import type { SkillsManager } from './skills/manager.js';
import type { AnalysisOrchestrator } from './pipeline/orchestrator.js';
import type { TelegramService } from './telegram/service.js';
import type { MediaRunner } from './media/runner.js';
import type { VideoClipOrchestrator } from './media/clipOrchestrator.js';
import { registerSettingsRoutes } from './routes/settings.js';
import { registerSkillsRoutes } from './routes/skills.js';
import { registerSignalsRoutes } from './routes/signals.js';
import { registerTelegramRoutes } from './routes/telegram.js';
import { registerMediaRoutes } from './routes/media.js';
import { registerToolsRoutes } from './routes/tools.js';
import { registerMcpRoutes } from './routes/mcp.js';
import type { DiscoveryEnv } from './mcp/discovery.js';
import { registerAttachmentRoutes } from './routes/attachments.js';
import { registerChatAudioRoutes } from './routes/chatAudio.js';
import type { AttachmentStore } from './storage/attachments.js';
import type { McpManager } from './mcp/manager.js';
import { registerLocalSecurity, type LocalSecurityOptions } from './security.js';

export interface AppDependencies {
  db: AppDatabase;
  vault: SecretVault;
  wsHub: WsHub;
  skillsManager?: SkillsManager;
  orchestrator?: AnalysisOrchestrator;
  telegramService?: TelegramService;
  videoOrchestrator?: VideoClipOrchestrator;
  mediaRunner?: MediaRunner;
  mediaDir?: string;
  webDistDir?: string;
  fetchImpl?: typeof fetch;
  mcpManager?: McpManager;
  /** Overrides where MCP config discovery looks (tests). */
  mcpDiscoveryEnv?: DiscoveryEnv;
  /** Chat image storage (upload / serve routes). */
  attachments?: AttachmentStore;
  /** Folder of General Chat generate_bgm / generate_sfx output (GET /api/chat-audio). */
  chatAudioDir?: string;
  /**
   * Host/Origin/session-token guard. Pass `false` only in tests that drive the app
   * through `app.inject` and are not exercising the guard itself.
   */
  security: LocalSecurityOptions | false;
}

export async function buildApp(deps: AppDependencies): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });

  if (deps.security !== false) {
    registerLocalSecurity(app, deps.security);
  }

  await app.register(websocket);
  await app.register(multipart, { limits: { fileSize: 500 * 1024 * 1024 } });

  app.get('/api/health', async () => ({ ok: true }));

  app.get('/ws', { websocket: true }, (socket) => {
    deps.wsHub.register(socket);
  });

  await registerSettingsRoutes(app, {
    db: deps.db,
    vault: deps.vault,
    fetchImpl: deps.fetchImpl,
  });

  if (deps.skillsManager) {
    await registerSkillsRoutes(app, deps.skillsManager);
  }

  if (deps.orchestrator) {
    await registerSignalsRoutes(app, {
      db: deps.db,
      orchestrator: deps.orchestrator,
      videoOrchestrator: deps.videoOrchestrator,
      attachments: deps.attachments,
      chatAudioDir: deps.chatAudioDir,
    });
  }

  if (deps.chatAudioDir) {
    await registerChatAudioRoutes(app, { dir: deps.chatAudioDir });
  }

  if (deps.attachments) {
    await registerAttachmentRoutes(app, deps.attachments);
  }

  if (deps.telegramService) {
    await registerTelegramRoutes(app, deps.telegramService);
  }

  await registerToolsRoutes(app, {
    db: deps.db,
    vault: deps.vault,
    skillsManager: deps.skillsManager,
    mediaRunner: deps.mediaRunner,
    telegramService: deps.telegramService,
  });

  if (deps.mcpManager) {
    const manager = deps.mcpManager;
    await registerMcpRoutes(app, { db: deps.db, vault: deps.vault, manager, discoveryEnv: deps.mcpDiscoveryEnv });
    app.addHook('onClose', async () => {
      await manager.closeAll();
    });
  }

  if (deps.videoOrchestrator && deps.mediaRunner && deps.mediaDir) {
    await registerMediaRoutes(app, {
      db: deps.db,
      vault: deps.vault,
      runner: deps.mediaRunner,
      videoOrchestrator: deps.videoOrchestrator,
      mediaDir: deps.mediaDir,
    });
  }

  if (deps.webDistDir && fs.existsSync(deps.webDistDir)) {
    await app.register(fastifyStatic, {
      root: deps.webDistDir,
      prefix: '/',
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api') || req.url.startsWith('/ws')) {
        return reply.code(404).send({ error: 'Not found' });
      }
      return reply.sendFile('index.html');
    });
  }

  return app;
}
