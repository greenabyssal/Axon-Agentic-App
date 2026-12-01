import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppDatabase } from './storage/db.js';
import { SecretVault } from './storage/vault.js';
import { WsHub } from './ws/hub.js';
import { SkillsManager } from './skills/manager.js';
import { AnalysisOrchestrator } from './pipeline/orchestrator.js';
import { TelegramService } from './telegram/service.js';
import { MediaRunner } from './media/runner.js';
import { VideoClipOrchestrator } from './media/clipOrchestrator.js';
import { buildApp } from './app.js';
import { McpManager } from './mcp/manager.js';
import { AttachmentStore } from './storage/attachments.js';
import { AudioGeneratorBridge } from './media/audioGenerator.js';
import { chatAudioDirFor } from './tools/audioTools.js';
import { createApiToken, parseAllowedHostnamesEnv } from './security.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..');

const envPath = path.join(repoRoot, '.env');
if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(envPath);
}

const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 3456);
const dataDir = path.resolve(repoRoot, process.env.DATA_DIR || './data');
const webDistDir = path.join(repoRoot, 'apps', 'web', 'dist');

async function main(): Promise<void> {
  const db = new AppDatabase(path.join(dataDir, 'agentapp.db'));
  db.migrate();
  const recovered = db.recoverInterruptedWork();
  if (recovered.signals + recovered.toolRuns + recovered.clips > 0) {
    console.log(
      `[Axon] Marked work interrupted by the last shutdown: ${recovered.signals} session(s), ${recovered.toolRuns} step(s), ${recovered.clips} clip render(s).`
    );
  }
  const vault = new SecretVault(dataDir);
  const wsHub = new WsHub();
  const skillsManager = new SkillsManager({
    skillsDir: path.join(dataDir, 'skills'),
    db,
    vault,
  });
  skillsManager.seedDefaults();
  const mediaDir = path.join(dataDir, 'media');
  const mediaRunner = new MediaRunner();
  const mcpManager = new McpManager({
    db,
    vault,
    onStatus: (status) => wsHub.broadcast({ type: 'mcp:status', payload: { status } }),
  });
  const videoOrchestrator = new VideoClipOrchestrator({
    db,
    vault,
    wsHub,
    skillsManager,
    runner: mediaRunner,
    mediaDir,
  });
  const attachments = new AttachmentStore(db, path.join(mediaDir, 'attachments'));
  const chatAudioDir = chatAudioDirFor(mediaDir);
  const chatAudio = { dir: chatAudioDir, bridge: new AudioGeneratorBridge() };
  attachments.cleanupUnclaimed();
  const orchestrator = new AnalysisOrchestrator({
    db,
    vault,
    wsHub,
    skillsManager,
    runner: mediaRunner,
    mcpManager,
    videoOrchestrator,
    attachments,
    chatAudio,
  });
  const telegramService = new TelegramService({ db, vault, wsHub, orchestrator });

  const app = await buildApp({
    db,
    vault,
    wsHub,
    skillsManager,
    orchestrator,
    telegramService,
    videoOrchestrator,
    mediaRunner,
    mediaDir,
    webDistDir,
    mcpManager,
    attachments,
    chatAudioDir,
    security: {
      apiToken: createApiToken(),
      extraAllowedHostnames: parseAllowedHostnamesEnv(process.env.AXON_ALLOWED_HOSTS),
    },
  });

  const shutdown = async () => {
    await telegramService.stop().catch(() => {});
    await app.close();
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await app.listen({ host, port });
  console.log(`Axon running at http://${host}:${port}`);
  void telegramService.initFromSavedSession();
}

main().catch((err) => {
  console.error('Failed to start Axon:', err);
  process.exit(1);
});
