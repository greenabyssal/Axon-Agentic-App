import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppDatabase } from '../src/storage/db.js';
import { SecretVault } from '../src/storage/vault.js';
import { WsHub } from '../src/ws/hub.js';
import { SkillsManager } from '../src/skills/manager.js';
import { AnalysisOrchestrator } from '../src/pipeline/orchestrator.js';
import { buildApp } from '../src/app.js';
import {
  chatAudioDirFor,
  resolveChatAudioFile,
  type ChatAudioBridge,
} from '../src/tools/audioTools.js';
import type { BgmToolInput, SfxToolInput } from '../src/media/audioGenerator.js';

function sseOf(events: unknown[]): Response {
  const body = events.map((e) => `data: ${JSON.stringify(e)}`).join('\n\n') + '\n\ndata: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}
const toolCalls = (calls: Array<{ name: string; args: unknown }>) =>
  sseOf([
    {
      choices: [
        {
          delta: {
            tool_calls: calls.map((c, i) => ({
              index: i,
              id: `call_${i}`,
              function: { name: c.name, arguments: JSON.stringify(c.args) },
            })),
          },
        },
      ],
    },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ]);
const textReply = (content: string) => sseOf([{ choices: [{ delta: { content }, finish_reason: 'stop' }] }]);

const GEMINI_KEY = 'AIzaFAKE-gemini-key-1234567890';

interface Opts {
  /** Tool calls the model makes on its first reply. */
  calls?: Array<{ name: string; args: unknown }>;
  geminiKey?: string | null;
  bgmError?: (key: string | undefined) => Error;
}

function setup(opts: Opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-chat-audio-'));
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const wsHub = new WsHub();
  const mediaDir = path.join(dir, 'media');
  const chatAudioDir = chatAudioDirFor(mediaDir);

  const bgmCalls: Array<{ input: BgmToolInput; key?: string }> = [];
  const sfxCalls: SfxToolInput[] = [];
  const bridge: ChatAudioBridge = {
    async generateBgm(input, key) {
      bgmCalls.push({ input, key });
      if (opts.bgmError) throw opts.bgmError(key);
      fs.mkdirSync(path.dirname(input.outPath), { recursive: true });
      fs.writeFileSync(input.outPath, 'ID3-fake-mp3');
      return { outPath: input.outPath, model: input.model, mimeType: 'audio/mpeg' };
    },
    async generateSfx(input) {
      sfxCalls.push(input);
      fs.mkdirSync(path.dirname(input.outPath), { recursive: true });
      fs.writeFileSync(input.outPath, 'RIFF-fake-wav');
      return { outPath: input.outPath, preset: input.preset, durationSec: input.durationSec ?? 0.5 };
    },
  };

  const bodies: any[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    const hasToolResult = body.messages.some((m: any) => m.role === 'tool');
    if (!hasToolResult && opts.calls?.length) return toolCalls(opts.calls);
    return textReply('Sudah jadi, cek player di atas.');
  };

  const skillsManager = new SkillsManager({ skillsDir: path.join(dir, 'skills'), db, vault, fetchImpl });
  const orch = new AnalysisOrchestrator({
    db,
    vault,
    wsHub,
    skillsManager,
    fetchImpl,
    chatAudio: { dir: chatAudioDir, bridge },
  });
  const prof = db.createProfile({
    name: 'Default',
    providerType: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    model: 'm',
    systemPrompt: 'Helpful assistant',
    temperature: 0.2,
    maxTokens: 1500,
    isActive: true,
  });
  vault.setLlmKey(prof.id, 'sk-test-llm-key');
  if (opts.geminiKey !== null) vault.setGeminiAudioKey(opts.geminiKey ?? GEMINI_KEY);

  const toolResults = () =>
    bodies.flatMap((b) => b.messages).filter((m: any) => m.role === 'tool').map((m: any) => String(m.content));
  const toolNames = (body: any): string[] => (body.tools ?? []).map((t: any) => t.function.name);

  return {
    db,
    orch,
    vault,
    wsHub,
    skillsManager,
    bodies,
    bgmCalls,
    sfxCalls,
    chatAudioDir,
    toolResults,
    toolNames,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** resolveGeminiAudioKey falls back to the env; keep the developer's real key out of tests. */
async function withoutEnvKey<T>(fn: () => Promise<T>): Promise<T> {
  const saved = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    return await fn();
  } finally {
    if (saved !== undefined) process.env.GEMINI_API_KEY = saved;
  }
}

const systemOf = (body: any): string => body.messages.find((m: any) => m.role === 'system')?.content ?? '';

test('generate_bgm / generate_sfx are offered in General Chat only', async () => {
  const s = setup();
  try {
    await s.orch.startGeneralChat('halo');
    assert.ok(s.toolNames(s.bodies[0]).includes('generate_bgm'));
    assert.ok(s.toolNames(s.bodies[0]).includes('generate_sfx'));
    assert.match(systemOf(s.bodies[0]), /call generate_bgm \(music\) or generate_sfx/);
    assert.match(systemOf(s.bodies[0]), /Never say chat has no audio tool/);

    for (const agentType of ['crypto', 'video_clip'] as const) {
      const other = s.db.createSignal({
        agentType,
        title: agentType,
        sourceType: agentType === 'crypto' ? 'manual' : 'video',
        sourceChannelId: null,
        sourceChannelName: null,
        sourceMessageId: null,
        rawText: 'x',
        extractedAddress: agentType === 'crypto' ? 'So11111111111111111111111111111111111111112' : '',
        chainHint: null,
        status: 'completed',
      });
      const before = s.bodies.length;
      await s.orch.sendFollowUpChat(other.id, 'generate bgm lofi');
      const body = s.bodies[before];
      assert.ok(body, `${agentType} chat reached the model`);
      assert.ok(!s.toolNames(body).includes('generate_bgm'), `${agentType} must not get generate_bgm`);
      assert.ok(!s.toolNames(body).includes('generate_sfx'), `${agentType} must not get generate_sfx`);
    }
  } finally {
    s.cleanup();
  }
});

test('generate_bgm writes into the app chat-audio folder with the key passed only to the bridge', async () => {
  const s = setup({
    calls: [
      {
        name: 'generate_bgm',
        args: { prompt: 'chill lofi hip hop, 80 BPM, instrumental', durationSec: 30, outPath: 'C:/Windows/evil.mp3' },
      },
    ],
  });
  try {
    const { signal } = await s.orch.startGeneralChat('generate bgm random tema lofi');
    assert.equal(s.bgmCalls.length, 1);
    const { input, key } = s.bgmCalls[0];
    assert.equal(key, GEMINI_KEY);
    assert.equal(input.model, 'lyria-3-clip-preview');
    assert.equal(input.durationSec, 30);
    assert.equal(input.targetLufs, -18);

    // Path is chosen by the server, inside <mediaDir>/chat-audio/<signalId>/, never by the model.
    const expectedDir = path.join(s.chatAudioDir, signal.id);
    assert.equal(path.dirname(input.outPath), expectedDir);
    assert.match(path.basename(input.outPath), /^bgm-[a-z0-9-]+\.mp3$/);
    assert.ok(fs.existsSync(input.outPath));

    const run = s.db.listToolRuns(signal.id).find((r) => r.stepName === 'audio_generate' && r.status === 'success');
    assert.ok(run, 'success step recorded');
    const out = JSON.parse(run!.outputJson!);
    assert.equal(out.kind, 'bgm');
    assert.equal(out.fileName, path.basename(input.outPath));
    assert.equal(out.url, `/api/chat-audio/${signal.id}/${out.fileName}`);
    const stored = run!.outputJson! + (run!.inputJson ?? '');
    assert.ok(!stored.includes(GEMINI_KEY) && !stored.includes(s.chatAudioDir), 'no key or server path stored');

    const result = s.toolResults().join('\n');
    assert.match(result, /BGM generated: bgm-/);
    assert.ok(!result.includes(GEMINI_KEY));
    assert.ok(!result.includes(s.chatAudioDir), 'no server path handed to the model');
  } finally {
    s.cleanup();
  }
});

test('at most 2 audio generations per turn', async () => {
  const s = setup({
    calls: [
      { name: 'generate_sfx', args: { preset: 'whoosh' } },
      { name: 'generate_sfx', args: { preset: 'impact', durationSec: 0.4 } },
      { name: 'generate_bgm', args: { prompt: 'lofi' } },
    ],
  });
  try {
    const { signal } = await s.orch.startGeneralChat('bikin sfx whoosh, impact, dan bgm lofi');
    assert.equal(s.sfxCalls.length, 2);
    assert.equal(s.bgmCalls.length, 0);
    assert.match(s.toolResults().join('\n'), /at most 2 audio generations per message/);
    const files = fs.readdirSync(path.join(s.chatAudioDir, signal.id));
    assert.equal(files.length, 2);
    assert.ok(files.every((f) => /^sfx-(whoosh|impact)-[a-z0-9-]+\.wav$/.test(f)));

    // One step row per session: earlier files stay listed so their players remain in the chat.
    const run = s.db.listToolRuns(signal.id).find((r) => r.stepName === 'audio_generate');
    const listed = JSON.parse(run!.outputJson!).files.map((f: any) => f.fileName).sort();
    assert.deepEqual(listed, [...files].sort());

    // A new message gets a fresh budget (the fake model asks for all three again).
    await s.orch.sendFollowUpChat(signal.id, 'satu lagi dong');
    assert.equal(s.sfxCalls.length, 4);
    assert.equal(s.bgmCalls.length, 0);
  } finally {
    s.cleanup();
  }
});

test('generate_bgm without a Gemini key points to Settings and never calls Lyria', async () => {
  await withoutEnvKey(async () => {
    const s = setup({ geminiKey: null, calls: [{ name: 'generate_bgm', args: { prompt: 'lofi' } }] });
    try {
      await s.orch.startGeneralChat('generate bgm lofi');
      assert.equal(s.bgmCalls.length, 0);
      const result = s.toolResults().join('\n');
      assert.match(result, /Settings → Media & Audio/);
      assert.ok(!result.includes('sk-test-llm-key'));
    } finally {
      s.cleanup();
    }
  });
});

test('a failing generator never leaks the Gemini key or server paths', async () => {
  const s = setup({
    calls: [{ name: 'generate_bgm', args: { prompt: 'lofi' } }],
    bgmError: (key) =>
      Object.assign(new Error(`Command failed: node audio-generator.mjs bgm --out ${s.chatAudioDir}/x.mp3`), {
        stderr: `Gemini Lyria request failed (HTTP 400): {"error":"API key ${key} not valid", "path":"${s.chatAudioDir}"}`,
      }),
  });
  try {
    const { signal } = await s.orch.startGeneralChat('generate bgm lofi');
    const result = s.toolResults().join('\n');
    assert.match(result, /BGM generation failed: Gemini Lyria request failed/);
    assert.ok(!result.includes(GEMINI_KEY), 'key redacted from the model');
    assert.match(result, /\[REDACTED\]/);
    assert.ok(!result.includes(s.chatAudioDir));
    const run = s.db.listToolRuns(signal.id).find((r) => r.stepName === 'audio_generate');
    assert.equal(run?.status, 'error');
    assert.ok(!run?.errorMessage?.includes(GEMINI_KEY), 'key redacted from the step card');
    // Nothing half-written is left behind.
    assert.deepEqual(fs.readdirSync(path.join(s.chatAudioDir, signal.id)), []);
  } finally {
    s.cleanup();
  }
});

test('GET /api/chat-audio serves generated files and refuses path traversal', async () => {
  const s = setup({ calls: [{ name: 'generate_sfx', args: { preset: 'chime' } }] });
  const app = await buildApp({
    security: false,
    db: s.db,
    vault: s.vault,
    wsHub: s.wsHub,
    skillsManager: s.skillsManager,
    orchestrator: s.orch,
    chatAudioDir: s.chatAudioDir,
  });
  try {
    const { signal } = await s.orch.startGeneralChat('bikin sfx chime');
    const fileName = fs.readdirSync(path.join(s.chatAudioDir, signal.id))[0];

    const ok = await app.inject({ method: 'GET', url: `/api/chat-audio/${signal.id}/${fileName}` });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.headers['content-type'], 'audio/wav');
    assert.equal(ok.body, 'RIFF-fake-wav');

    const dl = await app.inject({ method: 'GET', url: `/api/chat-audio/${signal.id}/${fileName}?download=1` });
    assert.match(String(dl.headers['content-disposition']), /^attachment; filename="sfx-chime-/);

    const ranged = await app.inject({
      method: 'GET',
      url: `/api/chat-audio/${signal.id}/${fileName}`,
      headers: { range: 'bytes=0-3' },
    });
    assert.equal(ranged.statusCode, 206);
    assert.equal(ranged.body, 'RIFF');

    // Files outside chat-audio, even ones with an allowed-looking name.
    fs.writeFileSync(path.join(s.chatAudioDir, '..', 'bgm-secret.mp3'), 'outside');
    fs.writeFileSync(path.join(s.chatAudioDir, '..', '..', 'secrets.enc.json.mp3'), 'outside');
    for (const url of [
      `/api/chat-audio/..%2F/bgm-secret.mp3`,
      `/api/chat-audio/${signal.id}/..%2F..%2Fbgm-secret.mp3`,
      `/api/chat-audio/${signal.id}/..%5C..%5Cbgm-secret.mp3`,
      `/api/chat-audio/..%2F..%2F/secrets.enc.json.mp3`,
      `/api/chat-audio/${signal.id}/%2e%2e%2fagentapp.db`,
      `/api/chat-audio/${signal.id}/agentapp.db`,
      `/api/chat-audio/${signal.id}/sfx-missing.wav`,
      `/api/chat-audio/..%5C..%5C..%5C/bgm-secret.mp3`,
    ]) {
      const res = await app.inject({ method: 'GET', url });
      assert.equal(res.statusCode, 404, url);
      assert.ok(!res.body.includes('outside'), url);
    }

    assert.equal(resolveChatAudioFile(s.chatAudioDir, '..', 'bgm-secret.mp3'), null);
    assert.equal(resolveChatAudioFile(s.chatAudioDir, signal.id, '../bgm-secret.mp3'), null);
    assert.ok(resolveChatAudioFile(s.chatAudioDir, signal.id, fileName));

    // Deleting the session removes its audio folder.
    const del = await app.inject({ method: 'DELETE', url: `/api/signals/${signal.id}` });
    assert.equal(del.statusCode, 200);
    assert.ok(!fs.existsSync(path.join(s.chatAudioDir, signal.id)));
  } finally {
    await app.close();
    s.cleanup();
  }
});
