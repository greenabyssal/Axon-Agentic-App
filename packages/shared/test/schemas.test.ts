import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LlmProfileInputSchema,
  FilterSettingsSchema,
  WsEventSchema,
  MediaSettingsSchema,
  VideoJobInputSchema,
  SignalRecordSchema,
} from '../src/index.js';

test('LlmProfileInputSchema validates supported providers and rejects invalid baseUrl', () => {
  const valid = LlmProfileInputSchema.parse({
    name: 'OpenRouter DeepSeek',
    providerType: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'deepseek/deepseek-chat',
    apiKey: 'sk-or-v1-test',
  });
  assert.equal(valid.providerType, 'openai-compatible');
  assert.equal(valid.temperature, 0.2);

  assert.throws(() =>
    LlmProfileInputSchema.parse({
      name: 'Bad URL',
      providerType: 'openai-compatible',
      baseUrl: 'not-a-url',
      model: 'gpt-4o-mini',
    })
  );
});

test('FilterSettingsSchema applies default safety thresholds', () => {
  const defaults = FilterSettingsSchema.parse({});
  assert.equal(defaults.autoAnalyze, true);
  assert.equal(defaults.dedupeMinutes, 15);
  assert.equal(defaults.minLiquidityUsd, 0);
  assert.equal(defaults.minVolume24hUsd, 0);
  assert.equal(defaults.maxPairAgeHours, 0);
});

test('WsEventSchema discriminates signal:created, chat:chunk, and telegram:status', () => {
  const chunkEvent = WsEventSchema.parse({
    type: 'chat:chunk',
    payload: { signalId: 'sig-1', messageId: 'msg-1', chunk: 'Liquidity looks healthy' },
  });
  assert.equal(chunkEvent.type, 'chat:chunk');

  const tgEvent = WsEventSchema.parse({
    type: 'telegram:status',
    payload: {
      state: 'awaiting_code',
      phoneMasked: '+62••••8901',
      watchedCount: 0,
      error: null,
    },
  });
  assert.equal(tgEvent.type, 'telegram:status');

  assert.throws(() =>
    WsEventSchema.parse({
      type: 'unknown:event',
      payload: {},
    })
  );
});

test('MediaSettingsSchema and VideoJobInputSchema validate clipper defaults', () => {
  const media = MediaSettingsSchema.parse({});
  assert.equal(media.sttModel, 'whisper-1');
  assert.equal(media.ffmpegPath, 'ffmpeg');
  assert.equal(media.ytDlpPath, 'yt-dlp');

  const job = VideoJobInputSchema.parse({
    sourceType: 'youtube',
    sourceInput: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  });
  assert.equal(job.aspectRatio, '9:16');
  assert.equal(job.burnSubtitles, true);
  assert.equal(job.targetClipCount, 3);

  const cryptoSignal = SignalRecordSchema.parse({
    id: 'sig-1',
    sourceType: 'manual',
    sourceChannelId: null,
    sourceChannelName: null,
    sourceMessageId: null,
    rawText: '0x1111111111111111111111111111111111111111',
    extractedAddress: '0x1111111111111111111111111111111111111111',
    chainHint: null,
    status: 'pending',
    verdict: 'UNKNOWN',
    dexscreener: null,
    filterReason: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  assert.equal(cryptoSignal.agentType, 'crypto');
  assert.equal(cryptoSignal.videoJob, null);
});
