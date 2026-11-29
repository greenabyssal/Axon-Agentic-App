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
import { registerSettingsRoutes } from './routes/settings.js';
import { registerSkillsRoutes } from './routes/skills.js';
import { registerSignalsRoutes } from './routes/signals.js';
import { registerTelegramRoutes } from './routes/telegram.js';

export interface AppDependencies {
  db: AppDatabase;
  vault: SecretVault;
  wsHub: WsHub;
  skillsManager?: SkillsManager;
  orchestrator?: AnalysisOrchestrator;
  telegramService?: TelegramService;
  webDistDir?: string;
  fetchImpl?: typeof fetch;
}

export async function buildApp(deps: AppDependencies): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });

  await app.register(websocket);
  await app.register(multipart, { limits: { fileSize: 200 * 1024 } });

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
    await registerSignalsRoutes(app, { db: deps.db, orchestrator: deps.orchestrator });
  }

  if (deps.telegramService) {
    await registerTelegramRoutes(app, deps.telegramService);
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
