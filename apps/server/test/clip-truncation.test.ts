import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppDatabase } from '../src/storage/db.js';
import { SecretVault } from '../src/storage/vault.js';
import { WsHub } from '../src/ws/hub.js';
import { SkillsManager } from '../src/skills/manager.js';
import { MediaRunner } from '../src/media/runner.js';
import {
  VideoClipOrchestrator,
  parseClipsFromLlm,
  salvageJsonArrayObjects,
} from '../src/media/clipOrchestrator.js';
import { streamCompletion } from '../src/llm/client.js';
import { adviseOnError } from '../src/pipeline/capabilityAdvisor.js';
import { resetLanguageMemory } from '../src/pipeline/replyLanguage.js';
import { AnalysisOrchestrator } from '../src/pipeline/orchestrator.js';

function sse(content: string, finishReason: string | null = 'stop'): Response {
  const events = [
    `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finishReason }] })}`,
    'data: [DONE]',
  ];
  return new Response(events.join('\n\n') + '\n\n', {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

// Exactly the shape from the bug report: model stopped inside the first object
const CUT_OFF_OUTPUT =
  '```json\n[\n  {\n    "title": "Your Brain Is Trapped By One Unfinished Quest",\n    "startSec": 0.0,\n    "endSec": 23.0,\n    "score": 94,\n    "hookReason": "Opens on a';

const GOOD_OUTPUT =
  '```json\n[{"title":"Unfinished Quest Hook","startSec":0,"endSec":23,"score":94,"hookReason":"Opens on a cliffhanger"}]\n```\nHook langsung di detik pertama.';

test('salvageJsonArrayObjects keeps complete objects from a cut-off array', () => {
  assert.deepEqual(salvageJsonArrayObjects(CUT_OFF_OUTPUT), []);
  const partial =
    '[{"title":"A \\"quoted\\" {brace}","startSec":1,"endSec":30},{"title":"B","startSec":40,"endSec":7';
  const objs = salvageJsonArrayObjects(partial) as Array<{ title: string }>;
  assert.equal(objs.length, 1);
  assert.equal(objs[0].title, 'A "quoted" {brace}');

  const clips = parseClipsFromLlm('```json\n' + partial, 120);
  assert.equal(clips.length, 1);
});

test('parseClipsFromLlm enforces min/max clip length and clip count', () => {
  const raw = JSON.stringify([
    { title: 'Too long', startSec: 0, endSec: 200, score: 90 },
    { title: 'Too short', startSec: 50, endSec: 53, score: 80 },
    { title: 'Near end', startSec: 118, endSec: 119, score: 70 },
    { title: 'Third best', startSec: 60, endSec: 90, score: 60 },
  ]);
  const clips = parseClipsFromLlm(raw, 120, { minClipSec: 20, maxClipSec: 60, maxClips: 2 });
  assert.equal(clips.length, 2);
  assert.equal(clips[0].title, 'Too long');
  assert.equal(clips[0].endSec - clips[0].startSec, 60);
  assert.equal(clips[1].title, 'Too short');
  assert.equal(clips[1].endSec - clips[1].startSec, 20);

  // "Near end" can only be 2s long (< half of min) and is dropped
  const all = parseClipsFromLlm(raw, 120, { minClipSec: 20, maxClipSec: 60 });
  assert.equal(all.some((c) => c.title === 'Near end'), false);
});

test('streamCompletion reports token-limit truncation', async () => {
  const profile = {
    id: 'p',
    name: 'p',
    providerType: 'openai-compatible' as const,
    baseUrl: 'https://api.example.com/v1',
    model: 'm',
    systemPrompt: '',
    temperature: 0,
    maxTokens: 256,
    isActive: true,
    createdAt: '',
    updatedAt: '',
  };
  const cut = await streamCompletion({
    profile,
    apiKey: 'k',
    systemPrompt: '',
    messages: [{ role: 'user', content: 'x' }],
    onChunk: () => {},
    fetchImpl: async () => sse(CUT_OFF_OUTPUT, 'length'),
  });
  assert.equal(cut.truncated, true);
  assert.equal(cut.finishReason, 'length');

  const ok = await streamCompletion({
    profile,
    apiKey: 'k',
    systemPrompt: '',
    messages: [{ role: 'user', content: 'x' }],
    onChunk: () => {},
    fetchImpl: async () => sse(GOOD_OUTPUT, 'stop'),
  });
  assert.equal(ok.truncated, false);
});

async function runJob(responses: Response[], opts: { customPrompt?: string } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-trunc-'));
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const requests: Array<{ max_tokens: number; user: string }> = [];
  const mockFetch: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    requests.push({ max_tokens: body.max_tokens, user: body.messages.at(-1).content });
    return responses.shift() ?? sse('', 'stop');
  };
  const skillsManager = new SkillsManager({ skillsDir: path.join(dir, 'skills'), db, vault });
  const runner = new MediaRunner(async () => ({
    stdout: JSON.stringify({
      format: { duration: '120' },
      streams: [{ codec_type: 'video', width: 1920, height: 1080 }],
    }),
    stderr: '',
  }));
  const video = path.join(dir, 'zeigarnik-quest.mp4');
  fs.writeFileSync(video, 'fake');
  const orch = new VideoClipOrchestrator({
    db,
    vault,
    wsHub: new WsHub(),
    skillsManager,
    runner,
    mediaDir: path.join(dir, 'media'),
    fetchImpl: mockFetch,
  });
  const prof = db.createProfile({
    name: 'DeepSeek',
    providerType: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    model: 'deepseek-v4.1-flash',
    systemPrompt: 'x',
    temperature: 0.2,
    maxTokens: 1500,
    isActive: true,
  });
  vault.setLlmKey(prof.id, 'sk-test');
  try {
    const signal = await orch.startVideoJob({
      sourceType: 'local_path',
      sourceInput: video,
      manualTranscript: '00:00 Your brain hates unfinished quests\n00:20 That is the Zeigarnik effect',
      aspectRatio: '9:16',
      burnSubtitles: true,
      targetClipCount: 3,
      minClipSec: 20,
      maxClipSec: 60,
      customPrompt: opts.customPrompt,
    });
    const steps = db.listToolRuns(signal.id).filter((r) => r.stepName === 'llm_clip_detect');
    const messages = db.listChatMessages(signal.id);
    return { signal, steps, messages, requests };
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('clip detection retries once with more tokens when output is cut off', async () => {
  const { signal, steps, requests } = await runJob([sse(CUT_OFF_OUTPUT, 'length'), sse(GOOD_OUTPUT)]);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].max_tokens, 1500);
  assert.equal(requests[1].max_tokens, 4096);
  assert.ok(requests[1].user.includes('ONLY the fenced json array'));
  assert.equal(signal.status, 'completed');
  assert.equal(signal.videoJob?.clips.length, 1);
  const done = steps.find((s) => s.status === 'success');
  assert.ok(done);
  assert.equal(JSON.parse(done.outputJson ?? '{}').retried, true);
});

test('clip detection fails loudly with a concrete fix instead of fake SUCCESS', async () => {
  const { signal, steps, messages } = await runJob([
    sse(CUT_OFF_OUTPUT, 'length'),
    sse(CUT_OFF_OUTPUT, 'length'),
  ]);
  assert.equal(signal.status, 'error');
  assert.equal(steps.some((s) => s.status === 'success'), false);
  const err = steps.find((s) => s.status === 'error');
  assert.ok(err?.errorMessage?.includes('Max Tokens'));
  assert.ok(messages.some((m) => m.content.includes('Clip job stopped') && m.content.includes('Fix:') && m.content.includes('8192')));
});

test('clip job errors follow the language of the job brief', async () => {
  const { messages } = await runJob([sse(CUT_OFF_OUTPUT, 'length'), sse(CUT_OFF_OUTPUT, 'length')], {
    customPrompt: 'tolong pilih momen yang paling lucu dan jangan terlalu panjang',
  });
  assert.ok(messages.some((m) => m.content.includes('Clip job terhenti') && m.content.includes('Solusi:') && m.content.includes('8192')));
  assert.ok(messages.some((m) => m.content.includes('Output tidak lengkap')));
  resetLanguageMemory();
});

test('error advisor does not mistake words like "both" for YouTube anti-bot blocks', () => {
  const advised = adviseOnError('Failed to merge both audio tracks');
  assert.equal(advised.includes('anti-bot'), false);
  assert.ok(adviseOnError('ERROR: Sign in to confirm you are not a bot').includes('anti-bot'));
});

test('chat system prompt enforces concise, solution-first style', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-style-'));
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const systems: string[] = [];
  const mockFetch: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    systems.push(body.messages[0].content);
    return sse('Pakai tab Clipper.');
  };
  const skillsManager = new SkillsManager({ skillsDir: path.join(dir, 'skills'), db, vault });
  const orch = new AnalysisOrchestrator({ db, vault, wsHub: new WsHub(), skillsManager, fetchImpl: mockFetch });
  const prof = db.createProfile({
    name: 'Default',
    providerType: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    model: 'm',
    systemPrompt: 'Always start your very first line with exactly one verdict tag:\nVERDICT: BULLISH',
    temperature: 0.2,
    maxTokens: 1500,
    isActive: true,
  });
  vault.setLlmKey(prof.id, 'sk');
  try {
    await orch.startGeneralChat('Gimana cara potong video jadi shorts?');
    const sys = systems[0] ?? '';
    assert.ok(sys.includes('RESPONSE STYLE'));
    assert.ok(sys.includes('Answer first'));
    assert.equal(sys.includes('brainstorming partner'), false);
    assert.equal(sys.includes('thoughtful follow-up questions'), false);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
