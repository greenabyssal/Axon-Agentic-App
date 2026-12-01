import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { VideoClipCandidate, VideoJobSnapshot } from '@agentapp/shared';
import { AppDatabase } from '../src/storage/db.js';
import { SecretVault } from '../src/storage/vault.js';
import { WsHub } from '../src/ws/hub.js';
import { SkillsManager } from '../src/skills/manager.js';
import { MediaRunner } from '../src/media/runner.js';
import type { AudioGeneratorBridge } from '../src/media/audioGenerator.js';
import { VideoClipOrchestrator } from '../src/media/clipOrchestrator.js';
import { AnalysisOrchestrator } from '../src/pipeline/orchestrator.js';

function sseOf(events: unknown[]): Response {
  const body = events.map((e) => `data: ${JSON.stringify(e)}`).join('\n\n') + '\n\ndata: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

const toolCall = (name: string, args: unknown, id = 'call_1') =>
  sseOf([
    { choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ]);
const textReply = (content: string) => sseOf([{ choices: [{ delta: { content }, finish_reason: 'stop' }] }]);

function clip(id: string, title: string, startSec: number, endSec: number, extra: Partial<VideoClipCandidate> = {}): VideoClipCandidate {
  return {
    id,
    title,
    hookReason: 'hook',
    startSec,
    endSec,
    score: 90,
    status: 'suggested',
    outputFilename: null,
    errorMessage: null,
    audioPlan: null,
    audioMixed: false,
    ...extra,
  };
}

interface Setup {
  db: AppDatabase;
  orch: AnalysisOrchestrator;
  video: VideoClipOrchestrator;
  signalId: string;
  bodies: any[];
  bgmCalls: number;
  mixCalls: number;
  mediaDir: string;
  cleanup: () => void;
}

function setup(opts: {
  replies: Array<(body: any) => Response>;
  binariesAvailable?: boolean;
  renderGate?: Promise<void>;
  clips?: VideoClipCandidate[];
}): Setup {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-clipper-'));
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const wsHub = new WsHub();
  const bodies: any[] = [];
  const fetchImpl: typeof fetch = async (_u, init) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    const reply = opts.replies[bodies.length - 1] ?? (() => textReply('selesai'));
    return reply(body);
  };
  const skillsManager = new SkillsManager({ skillsDir: path.join(dir, 'skills'), db, vault, fetchImpl });

  const runner = new MediaRunner(async (cmd, args) => {
    if (args.includes('-version') || args.includes('--version')) {
      if (opts.binariesAvailable === false) throw new Error(`spawn ${cmd} ENOENT`);
      return { stdout: `${cmd} 1.0`, stderr: '' };
    }
    if (opts.renderGate) await opts.renderGate;
    const outPath = args[args.length - 1];
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, Buffer.from('rendered'));
    return { stdout: '', stderr: '' };
  });

  const state = { bgmCalls: 0, mixCalls: 0 };
  const audioBridge = {
    async generateBgm(input: { outPath: string }) {
      state.bgmCalls++;
      fs.writeFileSync(input.outPath, 'bgm');
      return { outPath: input.outPath };
    },
    async generateSfx(input: { outPath: string }) {
      fs.writeFileSync(input.outPath, 'sfx');
      return { outPath: input.outPath };
    },
    async mixVideoAudio(input: { outPath: string }) {
      state.mixCalls++;
      fs.writeFileSync(input.outPath, 'mixed');
      return { outPath: input.outPath };
    },
  } as unknown as AudioGeneratorBridge;

  const mediaDir = path.join(dir, 'media');
  const video = new VideoClipOrchestrator({ db, vault, wsHub, skillsManager, runner, audioBridge, mediaDir, fetchImpl });
  const orch = new AnalysisOrchestrator({ db, vault, wsHub, skillsManager, runner, fetchImpl, videoOrchestrator: video });

  const prof = db.createProfile({
    name: 'Default',
    providerType: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    model: 'm',
    systemPrompt: 'Helpful editor',
    temperature: 0.2,
    maxTokens: 1500,
    isActive: true,
  });
  vault.setLlmKey(prof.id, 'sk-test');

  const sourceVideo = path.join(dir, 'source.mp4');
  fs.writeFileSync(sourceVideo, 'source');
  const job: VideoJobSnapshot = {
    sourceType: 'local_path',
    sourceInput: sourceVideo,
    sourceVideoPath: sourceVideo,
    durationSec: 120,
    width: 1920,
    height: 1080,
    aspectRatio: '9:16',
    burnSubtitles: false,
    targetClipCount: 2,
    minClipSec: 5,
    maxClipSec: 60,
    transcriptSource: 'whisper_stt',
    transcriptSegments: [{ startSec: 0, endSec: 5, text: 'halo semua' }],
    clips: opts.clips ?? [clip('clip-a', 'Hook A', 10, 40), clip('clip-b', 'Hook B', 50, 80)],
    customPrompt: null,
  };
  const signal = db.createSignal({
    agentType: 'video_clip',
    title: 'Podcast',
    sourceType: 'video',
    sourceChannelId: null,
    sourceChannelName: null,
    sourceMessageId: null,
    rawText: sourceVideo,
    extractedAddress: '',
    chainHint: null,
    status: 'completed',
    videoJob: job,
  });

  return {
    db,
    orch,
    video,
    signalId: signal.id,
    bodies,
    get bgmCalls() {
      return state.bgmCalls;
    },
    get mixCalls() {
      return state.mixCalls;
    },
    mediaDir,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const systemOf = (body: any): string => body.messages.find((m: any) => m.role === 'system')?.content ?? '';
const toolResultOf = (body: any): string => body.messages.find((m: any) => m.role === 'tool')?.content ?? '';

test('"klik render" in Clipper calls render_clips, renders every unrendered clip, and reports real files', async () => {
  const s = setup({ replies: [() => toolCall('render_clips', {}), () => textReply('Dua clip sudah jadi.')] });
  try {
    await s.orch.sendFollowUpChat(s.signalId, 'klik render');
    assert.equal(s.bodies.length, 2);
    assert.ok(s.bodies[0].tools.some((t: any) => t.function.name === 'render_clips'));
    assert.ok(s.bodies[0].tools.some((t: any) => t.function.name === 'mix_clip_audio'));

    const sys = systemOf(s.bodies[0]);
    assert.match(sys, /CLIPPER STATE/);
    assert.match(sys, /#1 id=clip-a "Hook A" 10-40s/);
    assert.match(sys, /status suggested/);
    assert.match(sys, /Transcript: Whisper\/STT transcription, 1 segments/);
    assert.match(sys, /ffmpeg yes/);
    assert.match(sys, /no draft state/);
    assert.match(sys, /GROUNDING/);
    assert.match(sys, /CLIPPER TOOL RULES/);

    const result = toolResultOf(s.bodies[1]);
    assert.match(result, /#1 "Hook A" \(id clip-a\): ready -> clip-a\.mp4/);
    assert.match(result, /#2 "Hook B" \(id clip-b\): ready -> clip-b\.mp4/);

    const clips = s.db.getSignal(s.signalId)!.videoJob!.clips;
    assert.deepEqual(clips.map((c) => c.status), ['ready', 'ready']);
    assert.ok(fs.existsSync(path.join(s.video.getClipsDir(s.signalId), 'clip-a.mp4')));
    assert.equal(s.db.listChatMessages(s.signalId).at(-1)?.content, 'Dua clip sudah jadi.');
  } finally {
    s.cleanup();
  }
});

test('render_clips accepts clip numbers and rejects clips outside this job without rendering', async () => {
  const s = setup({
    replies: [
      () => toolCall('render_clips', { clipIds: ['other-job-clip'] }),
      () => toolCall('render_clips', { clipIds: ['2'] }, 'call_2'),
      () => textReply('Clip 2 siap.'),
    ],
  });
  try {
    await s.orch.sendFollowUpChat(s.signalId, 'render clip 2');
    const firstResult = toolResultOf(s.bodies[1]);
    assert.match(firstResult, /Unknown clip "other-job-clip"\. Valid clips: #1 clip-a, #2 clip-b\. Nothing was rendered\./);
    const clips = s.db.getSignal(s.signalId)!.videoJob!.clips;
    assert.equal(clips[0].status, 'suggested');
    assert.equal(clips[1].status, 'ready');
  } finally {
    s.cleanup();
  }
});

test('render_clips does not start when ffmpeg is missing and says how to fix it', async () => {
  const s = setup({
    binariesAvailable: false,
    replies: [() => toolCall('render_clips', {}), () => textReply('ffmpeg belum ada.')],
  });
  try {
    await s.orch.sendFollowUpChat(s.signalId, 'render semua');
    assert.match(systemOf(s.bodies[0]), /ffmpeg no/);
    assert.match(toolResultOf(s.bodies[1]), /ffmpeg\/ffprobe is not available.*winget install Gyan\.FFmpeg/);
    assert.deepEqual(
      s.db.getSignal(s.signalId)!.videoJob!.clips.map((c) => c.status),
      ['suggested', 'suggested']
    );
  } finally {
    s.cleanup();
  }
});

test('mix_clip_audio mixes SFX on a rendered clip and leaves paid BGM off unless asked', async () => {
  const s = setup({
    clips: [
      clip('clip-a', 'Hook A', 10, 40, {
        status: 'ready',
        outputFilename: 'clip-a.mp4',
        audioPlan: {
          bgm: { model: 'lyria-3-clip-preview', prompt: 'lofi', targetLufs: -18 },
          sfx: [{ preset: 'whoosh', atSec: 0, durationSec: 0.4 }],
        },
      }),
      clip('clip-b', 'Hook B', 50, 80),
    ],
    replies: [
      () => toolCall('mix_clip_audio', { clipId: '2' }),
      () => toolCall('mix_clip_audio', { clipId: '1' }, 'call_2'),
      () => textReply('SFX sudah masuk ke clip 1.'),
    ],
  });
  try {
    const clipsDir = s.video.getClipsDir(s.signalId);
    fs.mkdirSync(clipsDir, { recursive: true });
    fs.writeFileSync(path.join(clipsDir, 'clip-a.mp4'), 'rendered');

    await s.orch.sendFollowUpChat(s.signalId, 'tambahin sfx');
    assert.match(toolResultOf(s.bodies[1]), /#2 "Hook B" .* is not rendered yet .*Call render_clips/);
    const second = s.bodies[2].messages.filter((m: any) => m.role === 'tool').at(-1).content;
    assert.match(second, /audio mixed \(AI BGM off, preset SFX on\)/);
    assert.equal(s.mixCalls, 1);
    assert.equal(s.bgmCalls, 0);
    assert.equal(s.db.getSignal(s.signalId)!.videoJob!.clips[0].audioMixed, true);
  } finally {
    s.cleanup();
  }
});

test('a clip JSON array sent after a render in the same turn keeps the render result', async () => {
  const clipsJson = JSON.stringify([
    { title: 'Hook A', startSec: 10, endSec: 40, score: 95, hookReason: 'x' },
    { title: 'Hook B', startSec: 50, endSec: 80, score: 85, hookReason: 'y' },
    { title: 'Hook C', startSec: 90, endSec: 110, score: 70, hookReason: 'z' },
  ]);
  const s = setup({
    replies: [
      () => toolCall('render_clips', { clipIds: ['1'] }),
      () => textReply('```json\n' + clipsJson + '\n```\nClip C ditambah.'),
    ],
  });
  try {
    await s.orch.sendFollowUpChat(s.signalId, 'render clip 1 lalu tambah clip baru');
    const clips = s.db.getSignal(s.signalId)!.videoJob!.clips;
    assert.equal(clips.length, 3);
    const a = clips.find((c) => c.title === 'Hook A')!;
    assert.equal(a.id, 'clip-a');
    assert.equal(a.status, 'ready');
    assert.equal(a.outputFilename, 'clip-a.mp4');
    assert.equal(clips.find((c) => c.title === 'Hook C')!.status, 'suggested');
  } finally {
    s.cleanup();
  }
});

test('the same clip cannot render twice at once (UI button + chat tool)', async () => {
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const s = setup({ replies: [], renderGate: gate });
  try {
    const first = s.video.renderClip(s.signalId, 'clip-a');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(s.video.isClipBusy(s.signalId, 'clip-a'), true);
    await assert.rejects(s.video.renderClip(s.signalId, 'clip-a'), /already rendering or mixing/);
    open();
    await first;
    assert.equal(s.video.isClipBusy(s.signalId, 'clip-a'), false);
  } finally {
    s.cleanup();
  }
});

test('a render does not overwrite clip edits saved while it was running', async () => {
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const s = setup({ replies: [], renderGate: gate });
  try {
    const rendering = s.video.renderClip(s.signalId, 'clip-a');
    await new Promise((r) => setTimeout(r, 10));
    const current = s.db.getSignal(s.signalId)!;
    s.db.updateSignal(s.signalId, {
      videoJob: {
        ...current.videoJob!,
        clips: [...current.videoJob!.clips, clip('clip-c', 'Hook C', 90, 110)],
      },
    });
    open();
    await rendering;
    const clips = s.db.getSignal(s.signalId)!.videoJob!.clips;
    assert.deepEqual(clips.map((c) => c.id), ['clip-a', 'clip-b', 'clip-c']);
    assert.equal(clips[0].status, 'ready');
  } finally {
    s.cleanup();
  }
});

test('chat prompt carries the real skills folder and this session\'s approval cards', async () => {
  const s = setup({ replies: [() => textReply('ok')] });
  try {
    const { signal } = await s.orch.startGeneralChat('halo');
    s.db.createPendingAction({
      signalId: signal.id,
      actionType: 'run_command',
      title: 'Run Terminal Command',
      description: 'cek',
      payload: { command: 'yt-dlp --version' },
    });
    await s.orch.sendFollowUpChat(signal.id, 'kartunya mana?');
    const sys = systemOf(s.bodies.at(-1));
    assert.match(sys, /AXON STATE/);
    assert.ok(sys.includes(`Skills folder: ${path.join(path.dirname(s.mediaDir), 'skills')}`));
    assert.match(sys, /\[pending\] Run Terminal Command `yt-dlp --version`/);
    assert.match(sys, /GROUNDING/);
    assert.equal(s.bodies.at(-1).tools.some((t: any) => t.function.name === 'render_clips'), false);
  } finally {
    s.cleanup();
  }
});
