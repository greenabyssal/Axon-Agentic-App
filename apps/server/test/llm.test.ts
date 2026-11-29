import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeOpenAiBaseUrl,
  normalizeAnthropicBaseUrl,
  normalizeGeminiBaseUrl,
} from '../src/llm/normalize.js';
import { streamCompletion, testLlmConnection } from '../src/llm/client.js';
import type { LlmProfileRow } from '../src/storage/db.js';
import { AppDatabase } from '../src/storage/db.js';
import { SecretVault } from '../src/storage/vault.js';
import { WsHub } from '../src/ws/hub.js';
import { buildApp } from '../src/app.js';

function makeSseResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function makeProfile(overrides: Partial<LlmProfileRow> = {}): LlmProfileRow {
  return {
    id: 'p1',
    name: 'Test Profile',
    providerType: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'deepseek/deepseek-chat',
    systemPrompt: 'Analyze token',
    temperature: 0.2,
    maxTokens: 1000,
    isActive: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

test('baseUrl normalizers handle trailing slashes and optional /v1', () => {
  assert.equal(
    normalizeOpenAiBaseUrl('https://api.openai.com'),
    'https://api.openai.com/v1/chat/completions'
  );
  assert.equal(
    normalizeOpenAiBaseUrl('https://openrouter.ai/api/v1/'),
    'https://openrouter.ai/api/v1/chat/completions'
  );
  assert.equal(
    normalizeOpenAiBaseUrl('http://localhost:11434/v1'),
    'http://localhost:11434/v1/chat/completions'
  );
  assert.equal(
    normalizeOpenAiBaseUrl('https://proxy.example.com/custom/chat/completions'),
    'https://proxy.example.com/custom/chat/completions'
  );
  assert.equal(
    normalizeAnthropicBaseUrl(''),
    'https://api.anthropic.com/v1/messages'
  );
  assert.equal(
    normalizeAnthropicBaseUrl('https://my-anthropic-proxy.dev/v1/'),
    'https://my-anthropic-proxy.dev/v1/messages'
  );
  assert.equal(
    normalizeGeminiBaseUrl('', 'gemini-2.5-flash'),
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse'
  );
  assert.equal(
    normalizeGeminiBaseUrl('', 'models/gemini-2.5-flash'),
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse'
  );
});

test('streamCompletion handles split-chunk SSE across OpenAI, Anthropic, and Gemini', async () => {
  const openAiChunks: string[] = [];
  const openAiRes = await streamCompletion({
    profile: makeProfile({ providerType: 'openai-compatible' }),
    apiKey: 'sk-test',
    systemPrompt: 'sys',
    messages: [{ role: 'user', content: 'hi' }],
    onChunk: (c) => openAiChunks.push(c),
    fetchImpl: async () =>
      makeSseResponse([
        'data: {"choices":[{"delta":{"content":"Hel',
        'lo "}}]}\n\ndata: {"choices":[{"delta":{"content":"world"}}]}\n\ndata: [DONE]\n\n',
      ]),
  });
  assert.equal(openAiRes.fullText, 'Hello world');
  assert.equal(openAiChunks.join(''), 'Hello world');

  const anthropicChunks: string[] = [];
  const anthropicRes = await streamCompletion({
    profile: makeProfile({
      providerType: 'anthropic',
      baseUrl: '',
      model: 'claude-3-5-sonnet-latest',
    }),
    apiKey: 'sk-ant-test',
    systemPrompt: 'sys',
    messages: [{ role: 'user', content: 'hi' }],
    onChunk: (c) => anthropicChunks.push(c),
    fetchImpl: async () =>
      makeSseResponse([
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Anthropic "}}\n\n',
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}\n\n',
      ]),
  });
  assert.equal(anthropicRes.fullText, 'Anthropic OK');

  const geminiRes = await streamCompletion({
    profile: makeProfile({
      providerType: 'google-gemini',
      baseUrl: '',
      model: 'gemini-2.5-flash',
    }),
    apiKey: 'AIzaTestKey',
    systemPrompt: 'sys',
    messages: [{ role: 'user', content: 'hi' }],
    onChunk: () => {},
    fetchImpl: async () =>
      makeSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"Gemini "}]}}]}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"text":"ready"}]}}]}\n\n',
      ]),
  });
  assert.equal(geminiRes.fullText, 'Gemini ready');

  // Anthropic non-streaming JSON fallback
  const anthNonStream = await streamCompletion({
    profile: makeProfile({
      providerType: 'anthropic',
      baseUrl: '',
      model: 'claude-3-5-sonnet-latest',
    }),
    apiKey: 'sk-ant-test',
    systemPrompt: 'sys',
    messages: [{ role: 'user', content: 'hi' }],
    onChunk: () => {},
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ type: 'message', content: [{ type: 'text', text: 'Anthropic JSON' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      ),
  });
  assert.equal(anthNonStream.fullText, 'Anthropic JSON');

  // HTTP 200 SSE carrying error event must throw rather than return empty success
  await assert.rejects(
    () =>
      streamCompletion({
        profile: makeProfile({ providerType: 'anthropic', baseUrl: '' }),
        apiKey: 'sk-ant-test',
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        onChunk: () => {},
        fetchImpl: async () =>
          makeSseResponse([
            'event: error\ndata: {"type":"error","error":{"message":"overloaded_error"}}\n\n',
          ]),
      }),
    /overloaded_error/
  );
});

test('streamCompletion and testLlmConnection redact API keys on HTTP errors', async () => {
  const secret = 'sk-super-secret-leak-test';
  await assert.rejects(
    () =>
      streamCompletion({
        profile: makeProfile(),
        apiKey: secret,
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        onChunk: () => {},
        fetchImpl: async () =>
          new Response(`Unauthorized: invalid Bearer ${secret}`, { status: 401 }),
      }),
    (err: Error) => {
      assert.equal(err.message.includes(secret), false);
      assert.ok(err.message.includes('[REDACTED]'));
      return true;
    }
  );

  const testResult = await testLlmConnection({
    profile: makeProfile(),
    apiKey: secret,
    fetchImpl: async () => new Response(`Bad key ${secret}`, { status: 401 }),
  });
  assert.equal(testResult.ok, false);
  assert.equal(testResult.error?.includes(secret), false);
  assert.ok(testResult.error?.includes('[REDACTED]'));
});

test('POST /api/llm-profiles/:id/test uses stored vault key without leaking it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentapp-llm-route-'));
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const wsHub = new WsHub();
  const app = await buildApp({
    security: false,
    db,
    vault,
    wsHub,
    fetchImpl: async () =>
      makeSseResponse(['data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n']),
  });

  try {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/llm-profiles',
      payload: {
        name: 'Test',
        providerType: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        apiKey: 'sk-test-route-secret',
      },
    });
    const created = createRes.json();

    const pingRes = await app.inject({
      method: 'POST',
      url: `/api/llm-profiles/${created.id}/test`,
    });
    assert.equal(pingRes.statusCode, 200);
    const body = pingRes.json();
    assert.equal(body.ok, true);
    assert.equal(body.reply, 'OK');
  } finally {
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
