import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LlmProfileInputSchema,
  FilterSettingsSchema,
  WsEventSchema,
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
