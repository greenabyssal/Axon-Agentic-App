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
import { MediaRunner, buildFfmpegStyledArgs, buildStyledFilter, fitCrop } from '../src/media/runner.js';
import type { AudioGeneratorBridge } from '../src/media/audioGenerator.js';
import { VideoClipOrchestrator, parseClipsFromLlm } from '../src/media/clipOrchestrator.js';
import { AnalysisOrchestrator } from '../src/pipeline/orchestrator.js';
import {
  buildAssSubtitles,
  chunkWordsForPop,
  highlightAssText,
  parseSubtitles,
  searchTranscript,
  snapToTranscript,
} from '../src/media/subtitles.js';
import { transcribeAudioWithStt } from '../src/media/stt.js';
import { parseTimeArg } from '../src/tools/clipperTools.js';
import { buildClipperStateBlock } from '../src/pipeline/groundTruth.js';

// Shape of YouTube auto-captions: each cue repeats the previous line and adds timed words.
const YT_AUTO_VTT = `WEBVTT
Kind: captions
Language: en

00:00:00.200 --> 00:00:01.490 align:start position:0%

I<00:00:00.300><c> don't</c><00:00:00.400><c> want</c><00:00:00.500><c> to</c><00:00:00.600><c> get</c><00:00:00.700><c> jumpscared.</c><00:00:01.300><c> Oh,</c><00:00:01.400><c> we</c>

00:00:01.490 --> 00:00:01.500 align:start position:0%
I don't want to get jumpscared. Oh, we


00:00:01.500 --> 00:00:03.190 align:start position:0%
I don't want to get jumpscared. Oh, we
got<00:00:01.700><c> cash,</c><00:00:02.100><c> though.</c>

00:00:03.190 --> 00:00:03.200 align:start position:0%
got cash, though.


00:00:03.200 --> 00:00:05.990 align:start position:0%
got cash, though.
one?
`;

test('YouTube auto-captions keep each word once, with its own timing', () => {
  const segs = parseSubtitles(YT_AUTO_VTT);
  const text = segs.map((s) => s.text).join(' ');
  assert.equal(text, "I don't want to get jumpscared. Oh, we got cash, though. one?");
  assert.equal(segs[0].text, "I don't want to get jumpscared.");
  const words = segs.flatMap((s) => s.words ?? []);
  assert.equal(words.length, 12);
  assert.equal(words[1].text, "don't");
  assert.equal(words[1].startSec, 0.3);
  assert.ok(words.every((w) => w.endSec > w.startSec));
});

test('word-pop captions: 1-3 upper-case words, title with red highlight, positioned for the layout', () => {
  const segs = parseSubtitles(YT_AUTO_VTT);
  const ass = buildAssSubtitles({
    segments: segs,
    clipStartSec: 0.2,
    clipEndSec: 4,
    captionStyle: 'word_pop',
    layout: { width: 1080, height: 1920, captionY: 1560, title: { centerY: 740, boxed: false } },
    hookTitle: 'Foltyn opened the WRONG TRUNK in GTA 6',
    hookHighlight: ['wrong trunk'],
  });
  assert.match(ass, /PlayResX: 1080\nPlayResY: 1920/);
  assert.match(
    ass,
    /Dialogue: 0,0:00:00\.00,0:00:03\.80,Title,,0,0,0,,\{\\pos\(540,740\)\}Foltyn opened the \{\\c&H003539E5&\}WRONG TRUNK\{\\c&H00000000&\} in GTA 6/
  );
  const pops = ass.split('\n').filter((l) => l.includes(',Pop,'));
  assert.ok(pops.length >= 4);
  for (const line of pops) {
    const text = line.split('}').at(-1)!;
    assert.equal(text, text.toUpperCase());
    assert.ok(text.split(' ').length <= 3, line);
    assert.match(line, /\\pos\(540,1560\)/);
  }
  // Times are relative to the clip start.
  assert.match(pops[0], /^Dialogue: 0,0:00:00\.00,/);

  const off = buildAssSubtitles({
    segments: segs,
    clipStartSec: 0,
    clipEndSec: 4,
    captionStyle: 'off',
    layout: { width: 1080, height: 1920, captionY: 1500, title: { centerY: 250, boxed: true } },
    hookTitle: 'Only {a} title\\',
  });
  assert.equal(off.split('\n').filter((l) => l.startsWith('Dialogue')).length, 1);
  assert.match(off, /,TitleBox,,0,0,0,,\{\\pos\(540,250\)\}Only \(a\) title\//);
});

test('caption chunks never flash a word for a split second and highlight is case-insensitive', () => {
  const chunks = chunkWordsForPop([
    { startSec: 0, endSec: 0.1, text: 'Oh,' },
    { startSec: 0.1, endSec: 0.4, text: 'we' },
    { startSec: 0.4, endSec: 0.7, text: 'got' },
    { startSec: 0.7, endSec: 1.0, text: 'cash.' },
  ]);
  assert.deepEqual(chunks.map((c) => c.map((w) => w.text).join(' ')), ['Oh, we got', 'cash.']);
  assert.equal(highlightAssText('a Wrong turn', ['WRONG']), 'a {\\c&H003539E5&}Wrong{\\c&H00000000&} turn');
});

test('split_facecam stacks a facecam crop, white title bar and gameplay crop into 1080x1920', () => {
  const spec = {
    layout: 'split_facecam' as const,
    aspectRatio: '9:16' as const,
    sourceWidth: 1920,
    sourceHeight: 1080,
    focusX: 0.5,
    zoom: 1,
    facecam: { x: 0.7, y: 0, w: 0.3, h: 0.3 },
  };
  const { graph, complex } = buildStyledFilter(spec);
  assert.equal(complex, true);
  // Facecam box 576x324 at (1344,0) cropped to the 1080:640 band aspect.
  assert.match(graph, /\[fsrc\]crop=546:324:1359:0,scale=1080:640,setsar=1,pad=1080:840:0:0:white\[top\]/);
  assert.match(graph, /\[gsrc\]crop=\d+:1080:\d+:0,scale=1080:1080,setsar=1\[bottom\]/);
  assert.match(graph, /\[top\]\[bottom\]vstack=inputs=2$/);

  const args = buildFfmpegStyledArgs({
    sourceVideoPath: 'D:\\v\\src.mp4',
    outPath: 'D:\\v\\out.mp4',
    startSec: 10,
    endSec: 24,
    spec,
    assPath: 'D:\\v\\c1.ass',
  });
  const fc = args[args.indexOf('-filter_complex') + 1];
  assert.ok(fc.endsWith(",subtitles='D\\:/v/c1.ass'[vout]"), fc);
  assert.deepEqual(args.slice(args.indexOf('-map'), args.indexOf('-map') + 4), ['-map', '[vout]', '-map', '0:a?']);
  assert.equal(args[args.indexOf('-t') + 1], '14.00');
});

test('center 9:16 crop follows focusX and zoom and stays inside the frame', () => {
  const left = buildStyledFilter({
    layout: 'center',
    aspectRatio: '9:16',
    sourceWidth: 1920,
    sourceHeight: 1080,
    focusX: 0,
    zoom: 1,
  });
  assert.equal(left.graph, 'crop=606:1080:0:0,scale=1080:1920,setsar=1');
  const zoomed = fitCrop({ x: 0, y: 0, w: 1920, h: 1080 }, 9 / 16, { zoom: 2, focusX: 1 });
  assert.deepEqual(zoomed, { w: 302, h: 540, x: 1618, y: 270 });
  const orig = buildStyledFilter({
    layout: 'center',
    aspectRatio: 'original',
    sourceWidth: 1920,
    sourceHeight: 1080,
    focusX: 0.5,
    zoom: 1,
  });
  assert.equal(orig.graph, 'scale=1920:1080,setsar=1');
});

test('clip edges snap to sentences; a too-long LLM clip ends on the last full sentence', () => {
  const segs = [
    { startSec: 10, endSec: 14, text: 'First sentence here.' },
    { startSec: 14, endSec: 19.5, text: 'Second one about the snake.' },
    { startSec: 19.5, endSec: 31, text: 'Third, very long sentence.' },
  ];
  assert.deepEqual(snapToTranscript(11.2, 18.4, segs), { startSec: 10, endSec: 19.5 });
  // Too far from a boundary: left alone.
  assert.deepEqual(snapToTranscript(16.9, 25, segs), { startSec: 16.9, endSec: 25 });

  const clips = parseClipsFromLlm('[{"title":"x","startSec":10,"endSec":40,"score":90}]', 100, {
    minClipSec: 5,
    maxClipSec: 25,
    segments: segs,
  });
  // 10+25 = 35 would cut mid-sentence; the last full sentence inside the limit ends at 31.
  assert.equal(clips[0].endSec, 31);
  const noSegs = parseClipsFromLlm('[{"title":"x","startSec":10,"endSec":40,"score":90}]', 100, { maxClipSec: 25 });
  assert.equal(noSegs[0].endSec, 35);

  assert.deepEqual(
    searchTranscript(segs, 'SNAKE').map((s) => s.startSec),
    [14]
  );
  assert.equal(parseTimeArg('1:35'), 95);
  assert.equal(parseTimeArg('01:02:03'), 3723);
  assert.equal(parseTimeArg('12.5s'), 12.5);
  assert.ok(Number.isNaN(parseTimeArg('abc')));
});

test('Whisper word timestamps are requested and attached to their segments', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-stt-words-'));
  const audioPath = path.join(dir, 'a.mp3');
  fs.writeFileSync(audioPath, 'x');
  let granularities: string[] = [];
  try {
    const segs = await transcribeAudioWithStt({
      audioPath,
      baseUrl: 'https://api.example.com/v1',
      model: 'whisper-1',
      apiKey: 'k',
      fetchImpl: async (_u, init) => {
        granularities = (init!.body as FormData).getAll('timestamp_granularities[]').map(String);
        return new Response(
          JSON.stringify({
            segments: [
              { start: 0, end: 2, text: 'hello there' },
              { start: 2, end: 4, text: 'bye' },
            ],
            words: [
              { start: 0, end: 0.8, word: 'hello' },
              { start: 0.9, end: 1.8, word: 'there' },
              { start: 2.1, end: 2.6, word: 'bye' },
            ],
          }),
          { status: 200 }
        );
      },
    });
    assert.deepEqual(granularities, ['segment', 'word']);
    assert.deepEqual(segs[0].words?.map((w) => w.text), ['hello', 'there']);
    assert.deepEqual(segs[1].words?.map((w) => w.text), ['bye']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- Chat tools end to end ---------------------------------------------------------------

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
const toolResults = (body: any): string[] =>
  body.messages.filter((m: any) => m.role === 'tool').map((m: any) => String(m.content));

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

function setup(replies: Array<(body: any) => Response>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-clip-style-'));
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const wsHub = new WsHub();
  const bodies: any[] = [];
  const fetchImpl: typeof fetch = async (_u, init) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    return (replies[bodies.length - 1] ?? (() => textReply('ok')))(body);
  };
  const skillsManager = new SkillsManager({ skillsDir: path.join(dir, 'skills'), db, vault, fetchImpl });
  const ffmpegCalls: string[][] = [];
  const runner = new MediaRunner(async (cmd, args) => {
    if (args.includes('-version') || args.includes('--version')) return { stdout: `${cmd} 1.0`, stderr: '' };
    if (cmd.includes('ffprobe')) {
      return {
        stdout: JSON.stringify({ format: { duration: '300' }, streams: [{ codec_type: 'video', width: 1920, height: 1080 }] }),
        stderr: '',
      };
    }
    ffmpegCalls.push(args);
    const outPath = args[args.length - 1];
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, 'out');
    return { stdout: '', stderr: '' };
  });
  const audioBridge = {} as AudioGeneratorBridge;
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
    durationSec: 300,
    width: null,
    height: null,
    aspectRatio: '9:16',
    burnSubtitles: true,
    targetClipCount: 2,
    minClipSec: 5,
    maxClipSec: 60,
    transcriptSource: 'youtube_subs',
    transcriptSegments: [
      { startSec: 10, endSec: 14, text: 'I opened the trunk.' },
      { startSec: 14, endSec: 20, text: 'There is a snake inside!' },
      { startSec: 100, endSec: 104, text: 'Cash in this one.' },
    ],
    clips: [clip('clip-a', 'Snake', 10, 20), clip('clip-b', 'Cash', 100, 104, { status: 'ready', outputFilename: 'clip-b.mp4' })],
    customPrompt: null,
  };
  const signal = db.createSignal({
    agentType: 'video_clip',
    title: 'GTA',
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
    bodies,
    ffmpegCalls,
    signalId: signal.id,
    job: () => db.getSignal(signal.id)!.videoJob!,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('chat styles every clip as a facecam split, then renders it with ASS word captions', async () => {
  const s = setup([
    () => toolCall('preview_frame', { atSec: 12 }),
    () =>
      toolCall('set_clip_style', {
        layout: 'split_facecam',
        facecam: { x: 0.7, y: 0, w: 0.3, h: 0.3 },
        captionStyle: 'word_pop',
        hookTitle: 'He opened the WRONG TRUNK',
        hookHighlight: ['WRONG TRUNK'],
      }, 'call_2'),
    () => toolCall('render_clips', { clipIds: ['1'] }, 'call_3'),
    () => textReply('Clip 1 sudah jadi.'),
  ]);
  try {
    await s.orch.sendFollowUpChat(s.signalId, 'bikin kayak shorts gaming, facecam di kanan atas kolom 8-10 baris 1-3, render clip 1');
    const names = s.bodies[0].tools.map((t: any) => t.function.name);
    for (const n of ['search_transcript', 'edit_clip', 'add_clip', 'remove_clip', 'set_clip_style', 'preview_frame', 'start_video_clip_job']) {
      assert.ok(names.includes(n), n);
    }

    const results = toolResults(s.bodies[3]);
    assert.match(results[0], /Frame at 12\.0s \(source 1920x1080\)/);
    assert.match(results[1], /Style saved for 2 clip\(s\)/);
    assert.match(results[2], /#1 "Snake" \(id clip-a\): ready -> clip-a\.mp4/);

    const job = s.job();
    assert.deepEqual(job.previewFrame, { filename: 'preview-frame.jpg', atSec: 12 });
    assert.equal(job.width, 1920);
    assert.equal(job.clips[0].status, 'ready');
    assert.equal(job.clips[0].style?.layout, 'split_facecam');
    // Restyling a rendered clip drops its stale file.
    assert.equal(job.clips[1].status, 'suggested');
    assert.equal(job.clips[1].outputFilename, null);

    const render = s.ffmpegCalls.at(-1)!;
    const fc = render[render.indexOf('-filter_complex') + 1];
    assert.match(fc, /vstack=inputs=2,subtitles='.*clip-a\.ass':fontsdir='.*assets\/fonts'\[vout\]$/);
    const assFile = path.join(path.dirname(render.at(-1)!), 'clip-a.ass');
    const ass = fs.readFileSync(assFile, 'utf8');
    assert.match(ass, /,Title,,0,0,0,,\{\\pos\(540,740\)\}He opened the \{\\c&H003539E5&\}WRONG TRUNK/);
    assert.match(ass, /,Pop,.*\}TRUNK\.$/m);
    assert.doesNotMatch(ass, /CASH/); // other clip's words stay out

    // The next turn's CLIPPER STATE shows the style and the frame.
    const sys = buildClipperStateBlock({ signal: s.db.getSignal(s.signalId)!, canRender: true });
    assert.match(sys, /style: split_facecam facecam x0\.7 y0 w0\.3 h0\.3, captions word_pop, zoom 1, focusX 0\.5, title "He opened the WRONG TRUNK" \(red: WRONG TRUNK\)/);
    assert.match(sys, /Preview frame: grid frame at 12s/);
  } finally {
    s.cleanup();
  }
});

test('chat finds a moment, edits and adds clips on sentence boundaries, and removes one', async () => {
  const s = setup([
    () => toolCall('search_transcript', { query: 'snake' }),
    () => toolCall('edit_clip', { clipId: '2', startSec: 101, endSec: 103.5, title: 'Uang' }, 'call_2'),
    () => toolCall('add_clip', { startSec: 11, endSec: 19, title: 'Ular' }, 'call_3'),
    () => toolCall('remove_clip', { clipId: '1' }, 'call_4'),
    () => toolCall('edit_clip', { clipId: '9', startSec: 1 }, 'call_5'),
    () => textReply('Beres.'),
  ]);
  try {
    await s.orch.sendFollowUpChat(s.signalId, 'atur ulang klipnya');
    const results = toolResults(s.bodies[5]);
    assert.match(results[0], /\[14\.0s - 20\.0s\] There is a snake inside!/);
    // 101-103.5 snaps back to the sentence 100-104: same timing, so the render is kept.
    assert.match(results[1], /Saved: #2 "Uang" .* 100-104s/);
    assert.doesNotMatch(results[1], /old MP4/);
    assert.match(results[2], /Added #3 "Ular" .* 10-20s/);
    assert.match(results[3], /Removed #1 "Snake"/);
    assert.match(results[4], /Unknown clip "9"/);

    const job = s.job();
    assert.deepEqual(
      job.clips.map((c) => [c.title, c.startSec, c.endSec, c.status]),
      [
        ['Uang', 100, 104, 'ready'],
        ['Ular', 10, 20, 'suggested'],
      ]
    );
  } finally {
    s.cleanup();
  }
});

test('split_facecam without a facecam box fails the render with the way to fix it', async () => {
  const s = setup([]);
  try {
    s.video.setClipStyle(s.signalId, ['clip-a'], { layout: 'split_facecam' });
    await assert.rejects(() => s.video.renderClip(s.signalId, 'clip-a'), /detect_facecam/);
    assert.throws(
      () => s.video.setClipStyle(s.signalId, null, { zoom: 9 }),
      /Invalid style zoom/
    );
    assert.throws(() => s.video.updateClip(s.signalId, 'clip-a', { startSec: 400 }), /past the end/);
  } finally {
    s.cleanup();
  }
});
