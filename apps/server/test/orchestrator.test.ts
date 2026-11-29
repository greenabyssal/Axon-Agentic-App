import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { WsEvent } from '@agentapp/shared';
import { AppDatabase } from '../src/storage/db.js';
import { SecretVault } from '../src/storage/vault.js';
import { WsHub } from '../src/ws/hub.js';
import { SkillsManager } from '../src/skills/manager.js';
import { AnalysisOrchestrator } from '../src/pipeline/orchestrator.js';
import { buildApp } from '../src/app.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentapp-orch-'));
}

function makeDexPayload(liquidityUsd: number) {
  return {
    pairs: [
      {
        chainId: 'solana',
        dexId: 'raydium',
        url: 'https://dexscreener.com/solana/pair1',
        pairAddress: 'pair1',
        baseToken: {
          address: '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU',
          name: 'AlphaDog',
          symbol: 'ADOG',
        },
        quoteToken: { address: 'sol', name: 'Solana', symbol: 'SOL' },
        priceUsd: '0.015',
        txns: {
          m5: { buys: 5, sells: 2 },
          h1: { buys: 30, sells: 10 },
          h24: { buys: 200, sells: 80 },
        },
        volume: { m5: 1000, h1: 12000, h24: 80000 },
        priceChange: { m5: 3, h1: 12, h6: 25, h24: 60 },
        liquidity: { usd: liquidityUsd },
        fdv: 400000,
        marketCap: 400000,
        pairCreatedAt: Date.now() - 2 * 3600 * 1000,
      },
    ],
  };
}

test('Orchestrator handles Auto-Analyze OFF -> pending, liquidity filter -> filtered_out, dedupe, manual scan, and follow-up chat', async () => {
  const dir = makeTempDir();
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const wsHub = new WsHub();
  const broadcasted: WsEvent[] = [];
  const origBroadcast = wsHub.broadcast.bind(wsHub);
  wsHub.broadcast = (e: WsEvent) => {
    broadcasted.push(e);
    origBroadcast(e);
  };

  let llmCalls = 0;
  let dexLiquidity = 3500;
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('dexscreener.com')) {
      return new Response(JSON.stringify(makeDexPayload(dexLiquidity)), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    llmCalls++;
    return new Response(
      'data: {"choices":[{"delta":{"content":"VERDICT: BULLISH\\n\\nStrong momentum."}}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
    );
  };

  const skillsManager = new SkillsManager({
    skillsDir: path.join(dir, 'skills'),
    db,
    vault,
    fetchImpl: mockFetch,
  });
  skillsManager.seedDefaults();

  const orchestrator = new AnalysisOrchestrator({
    db,
    vault,
    wsHub,
    skillsManager,
    fetchImpl: mockFetch,
  });

  const app = await buildApp({
    security: false,
    db,
    vault,
    wsHub,
    skillsManager,
    orchestrator,
    fetchImpl: mockFetch,
  });

  try {
    // 1. Auto-Analyze OFF -> capture + Dexscreener -> pending (no LLM call)
    db.updateFilterSettings({
      autoAnalyze: false,
      dedupeMinutes: 15,
      minLiquidityUsd: 10000,
      minVolume24hUsd: 0,
      maxPairAgeHours: 0,
    });

    const pendingSig = await orchestrator.ingestTelegramMessage({
      channelId: '-1001',
      channelName: 'Alpha',
      messageId: '101',
      rawText: 'Watch 7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU',
    });
    assert.ok(pendingSig);
    assert.equal(pendingSig.status, 'pending');
    assert.equal(pendingSig.dexscreener?.baseToken.symbol, 'ADOG');
    assert.equal(llmCalls, 0);

    // 2. Duplicate address within dedupe window is skipped for Telegram
    const dup = await orchestrator.ingestTelegramMessage({
      channelId: '-1001',
      channelName: 'Alpha',
      messageId: '102',
      rawText: 'Again 7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU',
    });
    assert.equal(dup, null);

    // 3. Turn Auto-Analyze ON + configure LLM profile, but low liquidity -> filtered_out
    const profile = db.createProfile({
      name: 'OpenAI',
      providerType: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      systemPrompt: 'Analyze',
      temperature: 0.2,
      maxTokens: 1000,
      isActive: true,
    });
    vault.setLlmKey(profile.id, 'sk-test');
    db.updateFilterSettings({
      autoAnalyze: true,
      dedupeMinutes: 0,
      minLiquidityUsd: 10000,
      minVolume24hUsd: 0,
      maxPairAgeHours: 0,
    });

    const filteredSig = await orchestrator.ingestTelegramMessage({
      channelId: '-1001',
      channelName: 'Alpha',
      messageId: '103',
      rawText: 'Low liq 7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU',
    });
    assert.ok(filteredSig);
    assert.equal(filteredSig.status, 'filtered_out');
    assert.ok(filteredSig.filterReason?.includes('Liquidity'));
    assert.equal(llmCalls, 0);

    // 4. Force Analyze runs LLM and updates verdict to BULLISH
    const forceRes = await app.inject({
      method: 'POST',
      url: `/api/signals/${filteredSig.id}/analyze`,
      payload: { force: true },
    });
    assert.equal(forceRes.statusCode, 200);
    assert.equal(forceRes.json().status, 'completed');
    assert.equal(forceRes.json().verdict, 'BULLISH');
    assert.equal(llmCalls, 1);

    // 5. Manual scan bypasses filters & dedupe
    dexLiquidity = 2000;
    const manualRes = await app.inject({
      method: 'POST',
      url: '/api/signals/manual',
      payload: { input: '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU' },
    });
    assert.equal(manualRes.statusCode, 201);
    assert.equal(manualRes.json().status, 'completed');
    assert.equal(llmCalls, 2);

    // 6. Follow-up chat streams assistant message
    const chatRes = await app.inject({
      method: 'POST',
      url: `/api/signals/${manualRes.json().id}/chat`,
      payload: { message: 'Is liquidity safe?' },
    });
    assert.equal(chatRes.statusCode, 200);
    assert.equal(llmCalls, 3);

    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/signals/${manualRes.json().id}`,
    });
    assert.equal(detailRes.statusCode, 200);
    assert.equal(detailRes.json().chatMessages.length, 3); // initial analysis + user + follow-up assistant
    assert.ok(broadcasted.some((e) => e.type === 'chat:chunk'));
  } finally {
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Orchestrator preserves partial stream on abort and merges consecutive same-role messages for Anthropic', async () => {
  const dir = makeTempDir();
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const wsHub = new WsHub();
  const events: WsEvent[] = [];
  wsHub.broadcast = (e: WsEvent) => {
    events.push(e);
  };

  let capturedAnthropicMessages: Array<{ role: string; content: string }> = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('dexscreener.com')) {
      return new Response(JSON.stringify(makeDexPayload(25000)), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const parsedBody = JSON.parse(String(init?.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    capturedAnthropicMessages = parsedBody.messages;

    if (parsedBody.messages.some((m) => m.content.includes('Follow up question'))) {
      return new Response(
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Answer OK"}}\n\n',
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      );
    }

    // Slow stream that yields 1 chunk then waits for abort
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"VERDICT: BULLISH\\nPartial "}}\n\n'
          )
        );
        init?.signal?.addEventListener('abort', () => {
          controller.error(new DOMException('Aborted', 'AbortError'));
        });
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  };

  const skillsManager = new SkillsManager({
    skillsDir: path.join(dir, 'skills'),
    db,
    vault,
    fetchImpl: mockFetch,
  });
  const orchestrator = new AnalysisOrchestrator({
    db,
    vault,
    wsHub,
    skillsManager,
    fetchImpl: mockFetch,
  });

  try {
    // 1. Follow-up chat on a pending signal must merge context + user prompt (no consecutive user roles)
    const prof = db.createProfile({
      name: 'Claude',
      providerType: 'anthropic',
      baseUrl: '',
      model: 'claude-3-5-sonnet-latest',
      systemPrompt: 'Analyze',
      temperature: 0.2,
      maxTokens: 1000,
      isActive: true,
    });
    vault.setLlmKey(prof.id, 'sk-ant-test');
    db.updateFilterSettings({
      autoAnalyze: false,
      dedupeMinutes: 0,
      minLiquidityUsd: 0,
      minVolume24hUsd: 0,
      maxPairAgeHours: 0,
    });

    const sig = await orchestrator.ingestTelegramMessage({
      channelId: '-1001',
      channelName: 'Alpha',
      messageId: '500',
      rawText: 'Check 7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU',
    });
    assert.ok(sig);

    await orchestrator.sendFollowUpChat(sig.id, 'Follow up question');
    assert.equal(capturedAnthropicMessages.length, 1);
    assert.equal(capturedAnthropicMessages[0].role, 'user');
    assert.ok(capturedAnthropicMessages[0].content.includes('Follow up question'));

    // 2. Abort mid-stream preserves partial text and finishes cleanly without chat:error
    events.length = 0;
    const analyzePromise = orchestrator.analyzeSignal(sig.id, { force: true });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(orchestrator.abortSignal(sig.id), true);
    const afterAbort = await analyzePromise;

    assert.equal(afterAbort.status, 'completed');
    assert.equal(events.some((e) => e.type === 'chat:error'), false);
    assert.equal(events.some((e) => e.type === 'chat:done'), true);
    const msgs = db.listChatMessages(sig.id);
    assert.ok(msgs.at(-1)?.content.includes('Partial'));
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
