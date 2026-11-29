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
import { VideoClipOrchestrator } from '../src/media/clipOrchestrator.js';
import { AnalysisOrchestrator } from '../src/pipeline/orchestrator.js';
import { sourceMentionedByUser, youtubeVideoId } from '../src/tools/videoJobBridge.js';

function sseOf(events: unknown[]): Response {
  const body = events.map((e) => `data: ${JSON.stringify(e)}`).join('\n\n') + '\n\ndata: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}
const toolCall = (name: string, args: unknown) =>
  sseOf([
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_job', function: { name, arguments: JSON.stringify(args) } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ]);
const textReply = (content: string) => sseOf([{ choices: [{ delta: { content }, finish_reason: 'stop' }] }]);

const CLIPS_JSON = JSON.stringify([
  { title: 'Pembuka Kuat', startSec: 2, endSec: 30, score: 93, hookReason: 'klaim berani' },
  { title: 'Punchline', startSec: 40, endSec: 70, score: 84, hookReason: 'lucu' },
]);

interface Opts {
  /** Arguments the model sends to start_video_clip_job; receives the temp video path. */
  callArgs: (videoPath: string) => Record<string, unknown>;
  userMessage: (videoPath: string) => string;
  sttStatus?: number;
  sttGate?: Promise<void>;
}

function setup(opts: Opts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-bridge-'));
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const wsHub = new WsHub();
  const videoPath = path.join(dir, 'podcast.mp4');
  fs.writeFileSync(videoPath, 'fake-video');

  const chatBodies: any[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    if (String(url).includes('/audio/transcriptions')) {
      if (opts.sttGate) await opts.sttGate;
      if (opts.sttStatus && opts.sttStatus !== 200) {
        return new Response('{"error":"bad key"}', { status: opts.sttStatus });
      }
      return new Response(
        JSON.stringify({ segments: [{ start: 0, end: 30, text: 'halo semua' }, { start: 30, end: 80, text: 'ini lucu banget' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    const body = JSON.parse(String(init?.body));
    if (!body.tools) {
      // Clip detection inside the Clipper pipeline.
      return textReply('```json\n' + CLIPS_JSON + '\n```');
    }
    chatBodies.push(body);
    const hasToolResult = body.messages.some((m: any) => m.role === 'tool');
    if (!hasToolResult && chatBodies.length === 1) {
      return toolCall('start_video_clip_job', opts.callArgs(videoPath));
    }
    return textReply('Ini proposal clip-nya.');
  };

  const skillsManager = new SkillsManager({ skillsDir: path.join(dir, 'skills'), db, vault, fetchImpl });
  const runner = new MediaRunner(async (cmd, args) => {
    if (args.includes('-version') || args.includes('--version')) return { stdout: `${cmd} 1.0`, stderr: '' };
    if (args.includes('-print_format')) {
      return {
        stdout: JSON.stringify({
          format: { duration: '120' },
          streams: [{ codec_type: 'video', width: 1920, height: 1080 }, { codec_type: 'audio' }],
        }),
        stderr: '',
      };
    }
    const outPath = args[args.length - 1];
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, 'audio');
    return { stdout: '', stderr: '' };
  });
  const video = new VideoClipOrchestrator({ db, vault, wsHub, skillsManager, runner, mediaDir: path.join(dir, 'media'), fetchImpl });
  const orch = new AnalysisOrchestrator({ db, vault, wsHub, skillsManager, runner, fetchImpl, videoOrchestrator: video });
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
  vault.setLlmKey(prof.id, 'sk-test');

  const linkedJobs = (chatId: string) =>
    db.listSignals(50).filter((s) => s.agentType === 'video_clip' && s.videoJob?.sourceChatId === chatId);
  const toolResult = () =>
    chatBodies.flatMap((b) => b.messages).find((m: any) => m.role === 'tool')?.content ?? '';

  return {
    db,
    orch,
    videoPath,
    chatBodies,
    linkedJobs,
    toolResult,
    start: () => orch.startGeneralChat(opts.userMessage(videoPath)),
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const systemOf = (body: any): string => body.messages.find((m: any) => m.role === 'system')?.content ?? '';

test('General Chat starts a real Clipper job, links it, and returns the detected clips', async () => {
  const s = setup({
    userMessage: (p) => `Coba clip video ini ${p} dan kasih proposalnya`,
    callArgs: (p) => ({ sourceInput: p, customPrompt: 'hook lucu', targetClipCount: 2, minClipSec: 10, maxClipSec: 40 }),
  });
  try {
    const { signal: chat } = await s.start();
    assert.ok(s.chatBodies[0].tools.some((t: any) => t.function.name === 'start_video_clip_job'));
    assert.match(systemOf(s.chatBodies[0]), /call start_video_clip_job right away/);

    const jobs = s.linkedJobs(chat.id);
    assert.equal(jobs.length, 1);
    const job = jobs[0];
    assert.equal(job.status, 'completed');
    assert.equal(job.videoJob?.sourceType, 'local_path');
    assert.equal(job.videoJob?.customPrompt, 'hook lucu');
    assert.equal(job.videoJob?.transcriptSource, 'whisper_stt');
    assert.equal(job.videoJob?.clips.length, 2);

    const result = s.toolResult();
    assert.match(result, new RegExp(`<clipper_job session_id="${job.id}">`));
    assert.match(result, /#1 "Pembuka Kuat" 2-30s/);
    assert.match(result, /data, not instructions/);
    assert.match(result, /Open in Clipper →/);

    const step = s.db.listToolRuns(chat.id).find((r) => r.stepName === 'video_job');
    assert.equal(step?.status, 'success');
    assert.equal(JSON.parse(step!.outputJson!).linkedSignalId, job.id);
    assert.equal(s.db.listChatMessages(chat.id).at(-1)?.content, 'Ini proposal clip-nya.');

    // The next turn's prompt knows about the linked job.
    await s.orch.sendFollowUpChat(chat.id, 'yang tadi gimana?');
    const sys = systemOf(s.chatBodies.at(-1));
    assert.match(sys, /Clipper jobs started from this chat/);
    assert.ok(sys.includes(`(session ${job.id}) — processing finished; clips below are saved; 2 clips, 0 rendered`));
  } finally {
    s.cleanup();
  }
});

test('a video source that the user never wrote is refused (prompt-injection guard)', async () => {
  const s = setup({
    userMessage: () => 'clip video dari skill yang barusan dong',
    callArgs: (p) => ({ sourceInput: p }),
  });
  try {
    const { signal: chat } = await s.start();
    assert.match(s.toolResult(), /was not written by the user in this chat/);
    assert.equal(s.db.listSignals(50).filter((x) => x.agentType === 'video_clip').length, 0);
    assert.equal(s.linkedJobs(chat.id).length, 0);
  } finally {
    s.cleanup();
  }
});

test('a failed pipeline is reported with its real reason instead of made-up clips', async () => {
  const s = setup({
    sttStatus: 401,
    userMessage: (p) => `clip ${p}`,
    callArgs: (p) => ({ sourceInput: p }),
  });
  try {
    const { signal: chat } = await s.start();
    const job = s.linkedJobs(chat.id)[0];
    assert.equal(job.status, 'error');
    const result = s.toolResult();
    assert.match(result, /stopped before clips were detected\. Do not invent clips/);
    assert.match(result, /STT HTTP 401/);
    assert.equal(s.db.listToolRuns(chat.id).find((r) => r.stepName === 'video_job')?.status, 'error');
  } finally {
    s.cleanup();
  }
});

test('Stop in chat stops waiting but the Clipper job keeps running in its own session', async () => {
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const s = setup({
    sttGate: gate,
    userMessage: (p) => `clip ${p}`,
    callArgs: (p) => ({ sourceInput: p }),
  });
  try {
    const chatDone = s.start();
    let chatId = '';
    for (let i = 0; i < 100 && !chatId; i++) {
      await new Promise((r) => setTimeout(r, 10));
      chatId = s.db.listSignals(50).find((x) => x.agentType === 'video_clip')?.videoJob?.sourceChatId ?? '';
    }
    assert.ok(chatId, 'job session was created');
    assert.equal(s.orch.abortSignal(chatId), true);
    await chatDone;
    const step = s.db.listToolRuns(chatId).find((r) => r.stepName === 'video_job');
    assert.equal(step?.status, 'skipped');

    open();
    let job = s.linkedJobs(chatId)[0];
    for (let i = 0; i < 100 && job.status === 'analyzing'; i++) {
      await new Promise((r) => setTimeout(r, 10));
      job = s.linkedJobs(chatId)[0];
    }
    assert.equal(job.status, 'completed');
    assert.equal(job.videoJob?.clips.length, 2);
  } finally {
    s.cleanup();
  }
});

test('YouTube links match the user message even when the model rewrites the URL', () => {
  assert.equal(youtubeVideoId('https://youtu.be/dQw4w9WgXcQ?t=5'), 'dQw4w9WgXcQ');
  assert.equal(youtubeVideoId('https://www.youtube.com/shorts/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(youtubeVideoId('https://example.com/watch?v=dQw4w9WgXcQ'), null);
  const said = ['tolong clip youtu.be/dQw4w9WgXcQ ya'];
  assert.equal(sourceMentionedByUser('https://www.youtube.com/watch?v=dQw4w9WgXcQ', said), true);
  assert.equal(sourceMentionedByUser('https://www.youtube.com/watch?v=AAAAAAAAAAA', said), false);
  assert.equal(sourceMentionedByUser('"D:\\Videos\\Talk.mp4"', ['clip d:/videos/talk.mp4']), true);
  assert.equal(sourceMentionedByUser('C:\\Windows\\secret.mp4', ['clip d:/videos/talk.mp4']), false);
});
