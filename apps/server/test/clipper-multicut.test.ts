import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClipStyleSchema, type TranscriptSegment, type VideoClipCandidate, type VideoJobSnapshot } from '@agentapp/shared';
import { AppDatabase } from '../src/storage/db.js';
import { SecretVault } from '../src/storage/vault.js';
import { WsHub } from '../src/ws/hub.js';
import { SkillsManager } from '../src/skills/manager.js';
import { MediaRunner, buildFfmpegMultiCutArgs, type StyledRenderSpec } from '../src/media/runner.js';
import type { AudioGeneratorBridge } from '../src/media/audioGenerator.js';
import { VideoClipOrchestrator } from '../src/media/clipOrchestrator.js';
import { AnalysisOrchestrator } from '../src/pipeline/orchestrator.js';
import { buildAssSubtitles, remapSegmentsToCuts } from '../src/media/subtitles.js';
import { isReaction, planClipEdit, splitOnSilences } from '../src/media/editPlan.js';
import { classifyFrames, findWhiteBar, parseFrameStats, suggestPacing } from '../src/media/styleAnalyzer.js';
import { buildClipperStateBlock } from '../src/pipeline/groundTruth.js';

const w = (text: string, startSec: number, endSec: number) => ({ text, startSec, endSec });
// Two sentences with a long pause between them, then a reaction much later.
const SEGMENTS: TranscriptSegment[] = [
  { startSec: 10, endSec: 12, text: 'I opened the trunk.', words: [w('I', 10, 10.2), w('opened', 10.2, 10.6), w('the', 10.6, 10.8), w('trunk.', 10.8, 12)] },
  { startSec: 14, endSec: 16, text: 'Nothing in here.', words: [w('Nothing', 14, 14.5), w('in', 14.5, 14.7), w('here.', 14.7, 16)] },
  { startSec: 50, endSec: 52, text: 'Oh my gosh!', words: [w('Oh', 50, 50.3), w('my', 50.3, 50.5), w('gosh!', 50.5, 52)] },
];

test('pacing cuts pauses, alternates zoom, punches in on reactions and transitions only on jumps', () => {
  const style = ClipStyleSchema.parse({
    pacing: { trimSilences: true, silenceGapSec: 0.4, zoomRhythm: [1.08, 1.22], punchInZoom: 1.32, jumpTransition: 'zoom_ghost' },
  });
  const plan = planClipEdit(
    { startSec: 9.5, endSec: 52.5, cuts: [{ startSec: 9.5, endSec: 16.5, zoom: null, transition: null }, { startSec: 49.8, endSec: 52.5, zoom: null, transition: null }] },
    style,
    SEGMENTS
  );
  assert.deepEqual(
    plan.cuts.map((c) => [c.startSec, c.endSec, c.zoom, c.transition]),
    [
      [9.88, 12.18, 1.08, 'cut'], // pause 12 -> 14 cut out
      [13.88, 16.18, 1.22, 'cut'],
      [49.88, 52.18, 1.32, 'zoom_ghost'], // jump to another moment + reaction punch-in
    ]
  );
  assert.equal(plan.joinsAt.length, 2);
  assert.ok(Math.abs(plan.durationSec - 6.9) < 0.01);

  // Explicit piece settings win; the first piece never gets a transition; no pacing = zoom 1.
  const manual = planClipEdit(
    { startSec: 10, endSec: 52, cuts: [{ startSec: 10, endSec: 12, zoom: 1.5, transition: 'flash' }, { startSec: 50, endSec: 52, zoom: null, transition: 'whip' }] },
    null,
    SEGMENTS
  );
  assert.deepEqual(manual.cuts.map((c) => [c.zoom, c.transition]), [[1.5, 'cut'], [1, 'whip']]);

  // Never the same zoom twice in a row, even when two reactions follow each other.
  const twoReactions = planClipEdit(
    { startSec: 50, endSec: 52, cuts: [{ startSec: 50, endSec: 51, zoom: null, transition: null }, { startSec: 51, endSec: 52, zoom: null, transition: null }] },
    ClipStyleSchema.parse({ pacing: { zoomRhythm: [1.08, 1.22], punchInZoom: 1.32 } }),
    [{ startSec: 50, endSec: 52, text: 'wow! wow!', words: [w('wow!', 50.1, 50.6), w('wow!', 51.1, 51.6)] }]
  );
  assert.notEqual(twoReactions.cuts[0].zoom, twoReactions.cuts[1].zoom);

  assert.equal(isReaction([w('anjir', 0, 1)]), true);
  assert.equal(isReaction([w('what', 0, 1), w('about', 1, 2)]), false);
  assert.deepEqual(splitOnSilences({ startSec: 0, endSec: 5 }, [], 0.4), [{ startSec: 0, endSec: 5 }]);
});

test('captions follow the stitched timeline and never pop across a join', () => {
  const remapped = remapSegmentsToCuts(SEGMENTS, [
    { startSec: 10, endSec: 12 },
    { startSec: 50, endSec: 52 },
  ]);
  assert.deepEqual(remapped.breaks, [2]);
  assert.equal(remapped.durationSec, 4);
  assert.deepEqual(remapped.segments[1].words?.map((x) => [x.text, x.startSec]), [['Oh', 2], ['my', 2.3], ['gosh!', 2.5]]);
  // "trunk." has no time left in a piece that ends right after it starts: still kept here (1.2 s left).
  assert.equal(remapped.segments[0].words?.at(-1)?.text, 'trunk.');
  const ass = buildAssSubtitles({
    segments: remapped.segments,
    clipStartSec: 0,
    clipEndSec: remapped.durationSec,
    captionStyle: 'word_pop',
    layout: { width: 1080, height: 1920, captionY: 1500, title: null },
    breaksAt: remapped.breaks,
  });
  const pops = ass.split('\n').filter((l) => l.includes(',Pop,')).map((l) => l.split('}').at(-1));
  assert.ok(pops.every((p) => !(p?.includes('TRUNK') && p.includes('OH'))), pops.join(' | '));
  assert.deepEqual(pops, ['I OPENED THE', 'TRUNK.', 'OH MY', 'GOSH!']);
});

test('multi-piece render: one input per piece, per-piece facecam zoom, all three transitions', () => {
  const spec: StyledRenderSpec = {
    layout: 'split_facecam',
    aspectRatio: '9:16',
    sourceWidth: 1920,
    sourceHeight: 1080,
    focusX: 0.5,
    zoom: 1.1,
    facecam: { x: 0, y: 0, w: 0.25, h: 0.35 },
  };
  const args = buildFfmpegMultiCutArgs({
    sourceVideoPath: 'src.mp4',
    outPath: 'out.mp4',
    spec,
    pieces: [
      { startSec: 10, endSec: 12, zoom: 1, transition: 'cut' },
      { startSec: 50, endSec: 52, zoom: 1.3, transition: 'zoom_ghost' },
      { startSec: 60, endSec: 61, zoom: 1, transition: 'flash' },
      { startSec: 70, endSec: 71, zoom: 1.2, transition: 'whip' },
    ],
    assPath: 'c.ass',
    hasAudio: true,
  });
  assert.equal(args.filter((a) => a === '-i').length, 4);
  assert.deepEqual(args.slice(1, 7), ['-ss', '10.000', '-t', '2.000', '-i', 'src.mp4']);
  const fc = args[args.indexOf('-filter_complex') + 1];
  // Facecam crop shrinks with the piece zoom; gameplay crop stays the same.
  const faceCrops = [...fc.matchAll(/\[fs\d\](crop=[^,]+)/g)].map((m) => m[1]);
  assert.equal(new Set(faceCrops).size, 3);
  assert.equal(new Set([...fc.matchAll(/\[gs\d\](crop=[^,]+)/g)].map((m) => m[1])).size, 1);
  assert.match(fc, /concat=n=4:v=1:a=0\[fcat\]/);
  assert.match(fc, /concat=n=4:v=0:a=1\[aout\]/);
  // zoom_ghost at 2 s, flash at 4 s, whip at 5 s on both panels.
  assert.match(fc, /\[fcat\]zoompan=z='1\+0\.8\*exp\(-pow\(\(it-2\.050\)/);
  assert.match(fc, /tmix=frames=7/);
  assert.match(fc, /overlay=enable='between\(t\\,1\.850\\,2\.400\)'/);
  assert.match(fc, /color=c=white:s=1080x640:.*fade=t=out:st=4\.000/);
  assert.match(fc, /dblur=angle=0:radius=40:enable='between\(t\\,4\.900\\,5\.120\)'/);
  assert.match(fc, /vstack=inputs=2,subtitles='c\.ass'\[vout\]$/);
  assert.deepEqual(args.slice(args.indexOf('-map'), args.indexOf('-map') + 4), ['-map', '[vout]', '-map', '[aout]']);

  // Center layout without audio: one panel, no audio graph.
  const center = buildFfmpegMultiCutArgs({
    sourceVideoPath: 'src.mp4',
    outPath: 'out.mp4',
    spec: { ...spec, layout: 'center', facecam: null },
    pieces: [
      { startSec: 1, endSec: 2, zoom: 1, transition: 'cut' },
      { startSec: 3, endSec: 4, zoom: 1.2, transition: 'cut' },
    ],
    hasAudio: false,
  });
  const cfc = center[center.indexOf('-filter_complex') + 1];
  assert.match(cfc, /scale=1080:1920/);
  assert.match(cfc, /\[mcat\]null\[vout\]$/);
  assert.ok(!center.includes('[aout]'));
});

test('reference analysis finds the title bar, cuts, flashes and blur, and suggests a recipe', () => {
  // 20x40 frames: dark, with a white band at rows 14-17 (35%-45%) holding a dark title line.
  const W = 20;
  const H = 40;
  const frame = new Uint8Array(W * H).fill(40);
  for (let y = 14; y < 18; y++) for (let x = 0; x < W; x++) frame[y * W + x] = y === 16 && x % 2 === 0 ? 30 : 250;
  assert.deepEqual(findWhiteBar([frame, frame, frame], W, H), { barTop: 0.35, barBottom: 0.45 });
  assert.equal(findWhiteBar([new Uint8Array(W * H).fill(40)], W, H), null);

  const log = Array.from({ length: 90 }, (_, i) => {
    const t = (i / 30).toFixed(3);
    const scene = i === 15 ? 0.45 : i === 60 ? 0.3 : 0.01;
    const yavg = i === 36 ? 240 : 80;
    const blur = i === 80 || i === 81 ? 12 : 4;
    return `[Parsed_metadata_4 @ 0] frame:${i} pts:${i} pts_time:${t}\n[Parsed_metadata_4 @ 0] lavfi.scene_score=${scene}\n[Parsed_metadata_4 @ 0] lavfi.signalstats.YAVG=${yavg}\n[Parsed_metadata_4 @ 0] lavfi.blur=${blur}`;
  }).join('\n');
  const stats = parseFrameStats(log);
  assert.equal(stats.length, 90);
  const c = classifyFrames(stats);
  assert.deepEqual(c.cuts, [0.5, 2]);
  assert.deepEqual(c.flashes, [1.2]);
  assert.deepEqual(c.blurs, [2.67]);

  const s = suggestPacing({ analyzedSec: 14, cuts: [1, 2, 3, 4, 5, 6, 7, 8, 9], flashes: [], blurs: [], split: true, panelCuts: { top: 9, bottom: 9 } });
  assert.equal(s.layout, 'split_facecam');
  assert.deepEqual(s.pacing, { trimSilences: true, silenceGapSec: 0.3, zoomRhythm: [1.08, 1.22], punchInZoom: 1.32, jumpTransition: 'cut' });
  assert.equal(suggestPacing({ analyzedSec: 60, cuts: [10], flashes: [5], blurs: [], split: false, panelCuts: null }).pacing.jumpTransition, 'flash');
});

// --- End to end through chat --------------------------------------------------------------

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
const toolResults = (body: any): string[] => body.messages.filter((m: any) => m.role === 'tool').map((m: any) => String(m.content));

function clip(id: string, title: string, startSec: number, endSec: number): VideoClipCandidate {
  return { id, title, hookReason: 'hook', startSec, endSec, score: 90, status: 'suggested', outputFilename: null, errorMessage: null, audioPlan: null, audioMixed: false };
}

function setup(replies: Array<(body: any) => Response>, opts: { preSkills?: (dir: string) => void } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-multicut-'));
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
  const skillsDir = path.join(dir, 'skills');
  opts.preSkills?.(skillsDir);
  const skillsManager = new SkillsManager({ skillsDir, db, vault, fetchImpl });
  skillsManager.seedDefaults();
  const ffmpegCalls: string[][] = [];
  const runner = new MediaRunner(async (cmd, args) => {
    if (args.includes('-version') || args.includes('--version')) return { stdout: `${cmd} 1.0`, stderr: '' };
    if (cmd.includes('ffprobe')) {
      return {
        stdout: JSON.stringify({ format: { duration: '300' }, streams: [{ codec_type: 'video', width: 1920, height: 1080 }, { codec_type: 'audio' }] }),
        stderr: '',
      };
    }
    ffmpegCalls.push(args);
    const outPath = args[args.length - 1];
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, 'out');
    return { stdout: '', stderr: '' };
  });
  const mediaDir = path.join(dir, 'media');
  const video = new VideoClipOrchestrator({ db, vault, wsHub, skillsManager, runner, audioBridge: {} as AudioGeneratorBridge, mediaDir, fetchImpl });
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
    targetClipCount: 1,
    minClipSec: 5,
    maxClipSec: 60,
    transcriptSource: 'youtube_subs',
    transcriptSegments: SEGMENTS,
    clips: [clip('clip-a', 'Trunk', 10, 16)],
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
    dir,
    db,
    orch,
    video,
    skillsManager,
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

test('chat stitches two moments, sets a pacing recipe and renders one edited clip', async () => {
  const s = setup([
    () => toolCall('use_skill', { slug: 'short-form-editor' }),
    () => toolCall('edit_clip', { clipId: '1', cuts: [{ startSec: 9.5, endSec: 16.5 }, { startSec: 49.8, endSec: 52.5 }] }, 'call_2'),
    () =>
      toolCall('set_clip_style', {
        layout: 'split_facecam',
        facecam: { x: 0, y: 0, w: 0.25, h: 0.35 },
        captionStyle: 'word_pop',
        pacing: { trimSilences: true, zoomRhythm: [1.08, 1.22], punchInZoom: 1.32, jumpTransition: 'zoom_ghost' },
      }, 'call_3'),
    () => toolCall('set_clip_style', { pacing: { silenceGapSec: 0.5 } }, 'call_4'),
    () => toolCall('render_clips', { clipIds: ['1'] }, 'call_5'),
    () => textReply('Jadi.'),
  ]);
  try {
    await s.orch.sendFollowUpChat(s.signalId, 'bikin kayak shorts gaming, gabung momen bagasi sama oh my gosh, render');
    const names = s.bodies[0].tools.map((t: any) => t.function.name);
    for (const n of ['use_skill', 'analyze_reference_style', 'save_edit_recipe', 'edit_clip', 'set_clip_style']) assert.ok(names.includes(n), n);
    assert.match(JSON.stringify(s.bodies[0].messages[0]), /use_skill \{\\"slug\\":\\"short-form-editor\\"\}/);

    const results = toolResults(s.bodies[5]);
    assert.match(results[0], /<skill slug="short-form-editor" name="Short-form Editor">/);
    assert.match(results[0], /gaming-facecam/);
    assert.match(results[1], /Saved: #1 "Trunk" .* 2 pieces \(9\.5-16\.5, 49\.8-52\.5; 10s\)/);
    assert.match(results[4], /ready -> clip-a\.mp4/);

    const job = s.job();
    assert.equal(job.clips[0].startSec, 9.5);
    assert.equal(job.clips[0].endSec, 52.5);
    // The second pacing call only changed the gap: the rest of the recipe stayed.
    assert.deepEqual(job.clips[0].style?.pacing, { trimSilences: true, silenceGapSec: 0.5, zoomRhythm: [1.08, 1.22], punchInZoom: 1.32, jumpTransition: 'zoom_ghost' });

    const render = s.ffmpegCalls.at(-1)!;
    assert.equal(render.filter((a) => a === '-i').length, 3); // pause cut out -> 3 pieces
    const fc = render[render.indexOf('-filter_complex') + 1];
    assert.match(fc, /concat=n=3:v=1:a=0\[fcat\]/);
    assert.match(fc, /tmix=frames=7/);
    const ass = fs.readFileSync(path.join(path.dirname(render.at(-1)!), 'clip-a.ass'), 'utf8');
    assert.match(ass, /,Pop,.*\}OH MY$/m);

    const sys = buildClipperStateBlock({ signal: s.db.getSignal(s.signalId)!, canRender: true });
    assert.match(sys, /pieces: 9\.5-16\.5, 49\.8-52\.5/);
    assert.match(sys, /edit: 3 pieces, 6\.9s, zoom 1\.08\/1\.22\/1\.32, 1 zoom_ghost \(pacing: trimSilences on >0\.5s/);
  } finally {
    s.cleanup();
  }
});

test('reference analysis only opens files the user gave, and recipes are saved into the skill', async () => {
  const s = setup([
    () => toolCall('analyze_reference_style', { path: 'C:/secret/other.mp4' }),
    () =>
      toolCall('save_edit_recipe', {
        name: 'GTA reaction short',
        whenToUse: 'streamer reacting to gameplay',
        layout: 'split_facecam',
        captionStyle: 'word_pop',
        pacing: { trimSilences: true, zoomRhythm: [1.08, 1.22], punchInZoom: 1.32, jumpTransition: 'zoom_ghost' },
        notes: 'Red words in the title.',
      }, 'call_2'),
    () => toolCall('use_skill', { slug: 'short-form-editor' }, 'call_3'),
    () => textReply('Disimpan.'),
  ]);
  try {
    await s.orch.sendFollowUpChat(s.signalId, 'simpan gaya ini jadi preset');
    const results = toolResults(s.bodies[3]);
    assert.match(results[0], /did not come from the user/);
    assert.match(results[1], /Saved recipe "GTA reaction short" as short-form-editor\/recipes\/gta-reaction-short\.md/);
    assert.match(results[2], /recipes\/gta-reaction-short\.md/);
    const saved = fs.readFileSync(path.join(s.skillsManager.getSkillsDir(), 'short-form-editor', 'recipes', 'gta-reaction-short.md'), 'utf8');
    assert.match(saved, /"jumpTransition": "zoom_ghost"/);
    assert.match(saved, /Use for: streamer reacting to gameplay/);
  } finally {
    s.cleanup();
  }
});

test('the editor skill reaches existing installs once and stays deleted when removed', () => {
  const legacy = (dir: string) => {
    fs.mkdirSync(path.join(dir, 'my-skill'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'my-skill', 'SKILL.md'), '---\nname: Mine\ndescription: x\n---\nbody\n');
  };
  const s = setup([], { preSkills: legacy });
  try {
    const slugs = s.skillsManager.listSkills().map((k) => k.slug);
    assert.deepEqual(slugs, ['my-skill', 'short-form-editor']); // old starters are not re-added
    s.skillsManager.deleteSkill('short-form-editor');
    s.skillsManager.seedDefaults();
    assert.deepEqual(s.skillsManager.listSkills().map((k) => k.slug), ['my-skill']);
  } finally {
    s.cleanup();
  }
});
