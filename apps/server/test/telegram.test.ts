import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TelegramDialog } from '@agentapp/shared';
import { AppDatabase } from '../src/storage/db.js';
import { SecretVault } from '../src/storage/vault.js';
import { WsHub } from '../src/ws/hub.js';
import { SkillsManager } from '../src/skills/manager.js';
import { AnalysisOrchestrator } from '../src/pipeline/orchestrator.js';
import { TelegramService, type MtprotoClientLike } from '../src/telegram/service.js';
import { buildApp } from '../src/app.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentapp-tg-'));
}

test('TelegramService transitions OTP -> 2FA -> connected, persists session, filters watchlist, and disconnects', async () => {
  const dir = makeTempDir();
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const wsHub = new WsHub();
  const skillsManager = new SkillsManager({
    skillsDir: path.join(dir, 'skills'),
    db,
    vault,
  });
  skillsManager.seedDefaults();

  const ingested: Array<{ channelId: string; rawText: string }> = [];
  const orchestrator = new AnalysisOrchestrator({
    db,
    vault,
    wsHub,
    skillsManager,
  });
  orchestrator.ingestTelegramMessage = async (input) => {
    ingested.push({ channelId: input.channelId, rawText: input.rawText });
    return null;
  };

  let messageCallback: ((ev: { chatId: string; chatTitle: string; messageId: string; text: string }) => void) | null = null;
  const dialogs: TelegramDialog[] = [
    { id: '-100111', title: 'Alpha Calls', username: 'alphacalls', type: 'channel', isWatched: false },
    { id: '-100222', title: 'General Chat', username: null, type: 'group', isWatched: false },
  ];

  const service = new TelegramService({
    db,
    vault,
    wsHub,
    orchestrator,
    clientFactory: (): MtprotoClientLike => ({
      async startInteractive(handlers) {
        const phone = await handlers.phoneNumber();
        assert.equal(phone, '+6281234567890');
        const code = await handlers.phoneCode();
        assert.equal(code, '12345');
        const pw = await handlers.password();
        assert.equal(pw, 'secret2fa');
        return 'saved-mtproto-session-token';
      },
      async connectSaved() {
        return;
      },
      async disconnect() {
        return;
      },
      async getDialogs() {
        return dialogs;
      },
      onMessage(cb) {
        messageCallback = cb;
      },
    }),
  });

  const app = await buildApp({
    security: false,
    db,
    vault,
    wsHub,
    skillsManager,
    orchestrator,
    telegramService: service,
  });

  try {
    const startRes = await app.inject({
      method: 'POST',
      url: '/api/telegram/auth/start',
      payload: { apiId: 123456, apiHash: 'tg-hash-secret', phone: '+6281234567890' },
    });
    assert.equal(startRes.statusCode, 200);
    assert.equal(startRes.json().state, 'awaiting_code');

    const codeRes = await app.inject({
      method: 'POST',
      url: '/api/telegram/auth/code',
      payload: { code: '12345' },
    });
    assert.equal(codeRes.statusCode, 200);
    assert.equal(codeRes.json().state, 'awaiting_password');

    const pwRes = await app.inject({
      method: 'POST',
      url: '/api/telegram/auth/password',
      payload: { password: 'secret2fa' },
    });
    assert.equal(pwRes.statusCode, 200);
    assert.equal(pwRes.json().state, 'connected');
    assert.equal(vault.getTelegramSecrets().session, 'saved-mtproto-session-token');

    const dialogsRes = await app.inject({ method: 'GET', url: '/api/telegram/dialogs' });
    assert.equal(dialogsRes.statusCode, 200);
    assert.equal(dialogsRes.json().length, 2);

    const watchRes = await app.inject({
      method: 'PUT',
      url: '/api/telegram/watchlist',
      payload: { dialogIds: ['-100111'] },
    });
    assert.equal(watchRes.statusCode, 200);
    assert.equal(watchRes.json().watchedCount, 1);

    // Watched channel -> ingested; unwatched channel -> ignored
    assert.ok(messageCallback);
    await messageCallback!({
      chatId: '-100222',
      chatTitle: 'General Chat',
      messageId: '1',
      text: 'Ignore 0x1111111111111111111111111111111111111111',
    });
    await messageCallback!({
      chatId: '-100111',
      chatTitle: 'Alpha Calls',
      messageId: '2',
      text: 'Watch 0x1111111111111111111111111111111111111111',
    });
    assert.equal(ingested.length, 1);
    assert.equal(ingested[0].channelId, '-100111');

    const discRes = await app.inject({ method: 'POST', url: '/api/telegram/disconnect' });
    assert.equal(discRes.statusCode, 200);
    assert.equal(discRes.json().state, 'disconnected');
    assert.equal(vault.getTelegramSecrets().session, undefined);
  } finally {
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TelegramService onError returns true to stop GramJS retry loop and preserves error state', async () => {
  const dir = makeTempDir();
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const wsHub = new WsHub();
  const skillsManager = new SkillsManager({ skillsDir: path.join(dir, 'skills'), db, vault });
  const orchestrator = new AnalysisOrchestrator({ db, vault, wsHub, skillsManager });

  let errorCalls = 0;
  const service = new TelegramService({
    db,
    vault,
    wsHub,
    orchestrator,
    clientFactory: (): MtprotoClientLike => ({
      async startInteractive(handlers) {
        await handlers.phoneNumber();
        await handlers.phoneCode();
        // Simulate GramJS while(1) retry loop checking boolean return of onError
        for (let i = 0; i < 5; i++) {
          errorCalls++;
          const stop = await handlers.onError(new Error('PHONE_CODE_INVALID'));
          if (stop) {
            throw new Error('AUTH_USER_CANCEL');
          }
        }
        return 'should-not-reach';
      },
      async connectSaved() {},
      async disconnect() {},
      async getDialogs() {
        return [];
      },
      onMessage() {},
    }),
  });

  try {
    const s1 = await service.startAuth({
      apiId: 12345,
      apiHash: 'hash-1234567890',
      phone: '+6281234567890',
    });
    assert.equal(s1.state, 'awaiting_code');

    const s2 = await service.submitCode('00000');
    assert.equal(s2.state, 'error');
    assert.equal(errorCalls, 1);
    assert.ok(s2.error?.includes('PHONE_CODE_INVALID'));
    assert.equal(s2.error?.includes('AUTH_USER_CANCEL'), false);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
