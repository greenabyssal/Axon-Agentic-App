import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SecretVault, maskSecret, redactSecrets } from '../src/storage/vault.js';
import { AppDatabase } from '../src/storage/db.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentapp-test-'));
}

test('maskSecret masks short and standard secrets safely', () => {
  assert.equal(maskSecret(undefined), null);
  assert.equal(maskSecret(''), null);
  assert.equal(maskSecret('short'), '••••');
  assert.equal(maskSecret('sk-proj-1234567890'), 'sk-p••••7890');
});

test('redactSecrets strips known secrets and Bearer/API key tokens', () => {
  const raw = 'HTTP 401: Invalid Authorization Bearer sk-live-secret-999 and key tg_hash_abc';
  const redacted = redactSecrets(raw, ['sk-live-secret-999', 'tg_hash_abc']);
  assert.equal(redacted.includes('sk-live-secret-999'), false);
  assert.equal(redacted.includes('tg_hash_abc'), false);
  assert.ok(redacted.includes('[REDACTED]'));
});

test('SecretVault encrypts secrets at rest and reloads via master key', () => {
  const dir = makeTempDir();
  try {
    const vault1 = new SecretVault(dir);
    vault1.setLlmKey('prof-1', 'sk-super-secret-value-1234');
    vault1.setTelegramSecrets({
      apiHash: 'tg-hash-secret',
      session: 'tg-session-string-xyz',
    });

    const encryptedRaw = fs.readFileSync(path.join(dir, 'secrets.enc.json'), 'utf8');
    assert.equal(encryptedRaw.includes('sk-super-secret-value-1234'), false);
    assert.equal(encryptedRaw.includes('tg-session-string-xyz'), false);

    const vault2 = new SecretVault(dir);
    assert.equal(vault2.getLlmKey('prof-1'), 'sk-super-secret-value-1234');
    assert.deepEqual(vault2.getTelegramSecrets(), {
      apiHash: 'tg-hash-secret',
      session: 'tg-session-string-xyz',
    });

    vault2.deleteLlmKey('prof-1');
    assert.equal(vault2.getLlmKey('prof-1'), undefined);

    vault2.setSttKey('stt-secret-key-5678');
    const vault3 = new SecretVault(dir);
    assert.equal(vault3.getSttKey(), 'stt-secret-key-5678');
    assert.ok(vault3.getAllKnownSecrets().includes('stt-secret-key-5678'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AppDatabase manages profiles, deduplicated telegram signals, tool runs, and chat', () => {
  const dir = makeTempDir();
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  try {
    db.migrate();

    const p1 = db.createProfile({
      name: 'OpenRouter',
      providerType: 'openai-compatible',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'deepseek/deepseek-chat',
      systemPrompt: 'Analyze token',
      temperature: 0.2,
      maxTokens: 1200,
      isActive: true,
    });
    assert.equal(p1.isActive, true);

    const p2 = db.createProfile({
      name: 'Local Ollama',
      providerType: 'openai-compatible',
      baseUrl: 'http://localhost:11434/v1',
      model: 'qwen2.5:14b',
      systemPrompt: 'Analyze token',
      temperature: 0.2,
      maxTokens: 1200,
      isActive: true,
    });
    const list = db.listProfiles();
    assert.equal(list.length, 2);
    assert.equal(list.find((p) => p.id === p1.id)?.isActive, false);
    assert.equal(list.find((p) => p.id === p2.id)?.isActive, true);

    const s1 = db.createSignal({
      sourceType: 'telegram',
      sourceChannelId: '-100123456',
      sourceChannelName: 'Alpha Calls',
      sourceMessageId: '42',
      rawText: 'Check 0x1111111111111111111111111111111111111111',
      extractedAddress: '0x1111111111111111111111111111111111111111',
      chainHint: 'ethereum',
      status: 'pending',
    });
    assert.ok(s1.id);

    // Duplicate (sourceType, sourceChannelId, sourceMessageId) is rejected
    assert.throws(() =>
      db.createSignal({
        sourceType: 'telegram',
        sourceChannelId: '-100123456',
        sourceChannelName: 'Alpha Calls',
        sourceMessageId: '42',
        rawText: 'Duplicate message',
        extractedAddress: '0x1111111111111111111111111111111111111111',
        chainHint: 'ethereum',
        status: 'pending',
      })
    );

    // Manual signals allow null channel/message IDs repeatedly
    const m1 = db.createSignal({
      sourceType: 'manual',
      sourceChannelId: null,
      sourceChannelName: null,
      sourceMessageId: null,
      rawText: '0x1111111111111111111111111111111111111111',
      extractedAddress: '0x1111111111111111111111111111111111111111',
      chainHint: null,
      status: 'pending',
    });
    const m2 = db.createSignal({
      sourceType: 'manual',
      sourceChannelId: null,
      sourceChannelName: null,
      sourceMessageId: null,
      rawText: '0x1111111111111111111111111111111111111111',
      extractedAddress: '0x1111111111111111111111111111111111111111',
      chainHint: null,
      status: 'pending',
    });
    assert.notEqual(m1.id, m2.id);

    const run = db.upsertToolRun({
      signalId: s1.id,
      stepName: 'dexscreener_fetch',
      status: 'success',
      inputJson: '{"address":"0x111"}',
      outputJson: '{"liquidityUsd":50000}',
      errorMessage: null,
      durationMs: 120,
    });
    assert.equal(db.listToolRuns(s1.id).length, 1);
    assert.equal(run.stepName, 'dexscreener_fetch');

    const msg = db.createChatMessage({
      signalId: s1.id,
      role: 'assistant',
      content: 'VERDICT: BULLISH',
      modelUsed: 'qwen2.5:14b',
    });
    assert.equal(db.listChatMessages(s1.id).length, 1);
    assert.equal(msg.role, 'assistant');

    // Video job storage + media settings
    const mediaCfg = db.updateMediaSettings({
      sttBaseUrl: 'https://api.groq.com/openai/v1',
      sttModel: 'whisper-large-v3-turbo',
      ffmpegPath: 'ffmpeg',
      ffprobePath: 'ffprobe',
      ytDlpPath: 'yt-dlp',
    });
    assert.equal(mediaCfg.sttModel, 'whisper-large-v3-turbo');

    const vidSig = db.createSignal({
      agentType: 'video_clip',
      title: 'Podcast Ep 12',
      sourceType: 'video',
      sourceChannelId: null,
      sourceChannelName: 'YouTube',
      sourceMessageId: null,
      rawText: 'https://www.youtube.com/watch?v=abc',
      extractedAddress: 'video:abc',
      chainHint: 'youtube',
      status: 'analyzing',
      videoJob: {
        sourceType: 'youtube',
        sourceInput: 'https://www.youtube.com/watch?v=abc',
        sourceVideoPath: null,
        durationSec: 300,
        width: 1920,
        height: 1080,
        aspectRatio: '9:16',
        burnSubtitles: true,
        targetClipCount: 3,
        minClipSec: 20,
        maxClipSec: 60,
        transcriptSource: 'youtube_subs',
        transcriptSegments: [],
        clips: [],
      },
    });
    assert.equal(vidSig.agentType, 'video_clip');
    assert.equal(vidSig.title, 'Podcast Ep 12');
    assert.equal(vidSig.videoJob?.aspectRatio, '9:16');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
