import type { FastifyInstance } from 'fastify';
import {
  FilterSettingsSchema,
  LlmProfileInputSchema,
  type LlmProfilePublic,
} from '@agentapp/shared';
import type { AppDatabase, LlmProfileRow } from '../storage/db.js';
import { maskSecret, type SecretVault } from '../storage/vault.js';
import { testLlmConnection } from '../llm/client.js';

export function toPublicProfile(row: LlmProfileRow, vault: SecretVault): LlmProfilePublic {
  const key = vault.getLlmKey(row.id);
  return {
    id: row.id,
    name: row.name,
    providerType: row.providerType,
    baseUrl: row.baseUrl,
    model: row.model,
    systemPrompt: row.systemPrompt,
    temperature: row.temperature,
    maxTokens: row.maxTokens,
    toolMode: row.toolMode,
    isActive: row.isActive,
    hasApiKey: Boolean(key),
    apiKeyPreview: maskSecret(key),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function registerSettingsRoutes(
  app: FastifyInstance,
  deps: { db: AppDatabase; vault: SecretVault; fetchImpl?: typeof fetch }
): Promise<void> {
  const { db, vault, fetchImpl } = deps;

  app.get('/api/llm-profiles', async () => {
    return db.listProfiles().map((p) => toPublicProfile(p, vault));
  });

  app.post('/api/llm-profiles', async (req, reply) => {
    const parsed = LlmProfileInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid profile' });
    }
    const { apiKey, ...rest } = parsed.data;
    const isFirst = db.listProfiles().length === 0;
    const created = db.createProfile({
      ...rest,
      isActive: rest.isActive || isFirst,
    });
    if (apiKey) {
      vault.setLlmKey(created.id, apiKey);
    }
    return reply.code(201).send(toPublicProfile(created, vault));
  });

  app.put<{ Params: { id: string } }>('/api/llm-profiles/:id', async (req, reply) => {
    const parsed = LlmProfileInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid profile' });
    }
    const { apiKey, ...rest } = parsed.data;
    const updated = db.updateProfile(req.params.id, rest);
    if (!updated) {
      return reply.code(404).send({ error: 'Profile not found' });
    }
    if (apiKey) {
      vault.setLlmKey(updated.id, apiKey);
    }
    return toPublicProfile(updated, vault);
  });

  app.post<{ Params: { id: string } }>('/api/llm-profiles/:id/activate', async (req, reply) => {
    const activated = db.activateProfile(req.params.id);
    if (!activated) {
      return reply.code(404).send({ error: 'Profile not found' });
    }
    return toPublicProfile(activated, vault);
  });

  app.post<{ Params: { id: string } }>('/api/llm-profiles/:id/test', async (req, reply) => {
    const profile = db.getProfile(req.params.id);
    if (!profile) {
      return reply.code(404).send({ error: 'Profile not found' });
    }
    const apiKey = vault.getLlmKey(profile.id) ?? '';
    return testLlmConnection({ profile, apiKey, fetchImpl });
  });

  app.delete<{ Params: { id: string } }>('/api/llm-profiles/:id', async (req, reply) => {
    const deleted = db.deleteProfile(req.params.id);
    if (!deleted) {
      return reply.code(404).send({ error: 'Profile not found' });
    }
    vault.deleteLlmKey(req.params.id);
    return { ok: true };
  });

  app.get('/api/filters', async () => {
    return db.getFilterSettings();
  });

  app.put('/api/filters', async (req, reply) => {
    const parsed = FilterSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid filters' });
    }
    return db.updateFilterSettings(parsed.data);
  });
}
