import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TranscriptSegment, VideoJobSnapshot } from '@agentapp/shared';
import { AppDatabase } from '../src/storage/db.js';
import { SecretVault } from '../src/storage/vault.js';
import { WsHub } from '../src/ws/hub.js';
import { SkillsManager } from '../src/skills/manager.js';
import { MediaRunner, buildFfmpegMultiCutArgs, buildFfmpegStyledArgs, styledCanvas, type StyledRenderSpec } from '../src/media/runner.js';
import type { AudioGeneratorBridge } from '../src/media/audioGenerator.js';
import { VideoClipOrchestrator } from '../src/media/clipOrchestrator.js';
import { buildCaptionRender } from '../src/media/subtitles.js';
import { CAPTION_FONT_FAMILY, availableEmojis, captionFontsDir, emojiFile, emojiForWord } from '../src/media/emojiAssets.js';
import { buildClipperTools } from '../src/tools/clipperTools.js';

const SPLIT: StyledRenderSpec = {
  layout: 'split_facecam',
  aspectRatio: '9:16',
  sourceWidth: 1920,
  sourceHeight: 1080,
  focusX: 0.5,
  zoom: 1,
  facecam: { x: 0.02, y: 0.03, w: 0.21, h: 0.32 },
};

/** Words 0.4 s apart starting at `start` (source seconds). */
function spoken(text: string, start = 100): TranscriptSegment[] {
  const words = text.split(' ').map((t, i) => ({ startSec: start + i * 0.4, endSec: start + i * 0.4 + 0.3, text: t }));
  return [{ startSec: words[0].startSec, endSec: words.at(-1)!.endSec, text, words }];
}

const dialogues = (ass: string) => ass.split('\n').filter((l) => l.startsWith('Dialogue:') && l.includes(',Color,'));

test('colorful captions: one word each, colors change word to word, reactions pop bigger, on the seam', () => {
  const { ass, emojis } = buildCaptionRender({
    segments: spoken('Apparently you can ride crocodiles, NO way I found it'),
    clipStartSec: 100,
    clipEndSec: 110,
    captionStyle: 'colorful',
    layout: styledCanvas(SPLIT),
  });
  assert.match(ass, new RegExp(`Style: Color,${CAPTION_FONT_FAMILY},`));
  const lines = dialogues(ass);
  assert.equal(lines.length, 10);
  // As spoken, not CAPS; trailing comma dropped.
  assert.match(lines[0], /\}Apparently$/);
  assert.match(lines[4], /\}crocodiles$/);
  const colors = lines.map((l) => /\\1c(&H00[0-9A-F]{6}&)/.exec(l)![1]);
  for (let i = 1; i < colors.length; i++) assert.notEqual(colors[i], colors[i - 1], `same color twice at ${i}`);
  assert.ok(new Set(colors).size >= 3);
  // "NO" is a reaction: red or yellow, ends bigger (122%).
  assert.match(lines[5], /\\1c&H00(303BFF|1FE8FF)&.*\\fscx122\\fscy122\)\}NO$/);
  assert.match(lines[0], /\\fscx100\\fscy100\)\}/);
  // Seam = just under the title bar (840 px in the 1080x1920 split layout).
  assert.match(lines[0], /\\pos\(540,876\)/);
  // Emoji on by default for colorful: the crocodile, below the caption (above is the title bar).
  assert.equal(emojis.length, 1);
  assert.equal(emojis[0].emoji, '🐊');
  assert.ok(emojis[0].y > 876);
  assert.ok(Math.abs(emojis[0].startSec - 1.6) < 0.01);
  assert.ok(fs.existsSync(emojis[0].file));
});

test('caption options: word count, palette, position, emoji modes and spacing', () => {
  const base = {
    segments: spoken('the police took my money lol and the cops came back for money'),
    clipStartSec: 100,
    clipEndSec: 110,
    layout: styledCanvas(SPLIT),
  };
  // word_pop stays white CAPS without options, no emoji by default.
  const plain = buildCaptionRender({ ...base, captionStyle: 'word_pop' });
  assert.equal(plain.emojis.length, 0);
  assert.doesNotMatch(plain.ass.split('[Events]')[1], /\\1c/);

  const tuned = buildCaptionRender({
    ...base,
    captionStyle: 'word_pop',
    options: { maxWords: 2, colors: ['#FF0000', '#00FF00'], position: 'middle', emphasizeReactions: false, emojis: 'auto', emojiWords: [] },
  });
  const pops = tuned.ass.split('\n').filter((l) => l.includes(',Pop,'));
  assert.equal(pops.length, 7);
  assert.match(pops[0], /\\pos\(540,1380\)\\1c&H000000FF&/);
  assert.match(pops[1], /\\1c&H0000FF00&/);
  // Auto emoji: at most one per ~2.2 s and not the same one again within 6 s.
  const auto = tuned.emojis.map((e) => `${e.emoji}@${e.startSec}`);
  assert.deepEqual(auto, ['🚓@0', '💰@4.8']); // lol (1.6 s) too soon, cops (3.2 s) = same emoji again
  // Middle position: emoji above the caption.
  assert.ok(tuned.emojis[0].y < 1380);

  const listed = buildCaptionRender({
    ...base,
    captionStyle: 'colorful',
    options: { maxWords: null, colors: [], position: 'auto', emphasizeReactions: true, emojis: 'listed', emojiWords: [{ word: 'money', emoji: '💸' }] },
  });
  assert.deepEqual(listed.emojis.map((e) => e.emoji), ['💸', '💸']);

  const off = buildCaptionRender({
    ...base,
    captionStyle: 'colorful',
    options: { maxWords: null, colors: [], position: 'lower', emphasizeReactions: true, emojis: 'off', emojiWords: [] },
  });
  assert.equal(off.emojis.length, 0);
  assert.match(dialogues(off.ass)[0], /\\pos\(540,1574\)/);
});

test('bundled assets: every listed emoji has its picture, and the caption font is there', () => {
  for (const e of availableEmojis()) assert.ok(fs.existsSync(emojiFile(e)!), `missing picture for ${e}`);
  assert.ok(fs.existsSync(path.join(captionFontsDir(), 'Nunito-Black.ttf')));
  assert.equal(emojiForWord('Crocodiles!', 'auto', []), '🐊');
  assert.equal(emojiForWord('buaya', 'auto', []), '🐊');
  assert.equal(emojiForWord('crocodile', 'listed', []), null);
  assert.equal(emojiForWord('trunk', 'listed', [{ word: 'trunk', emoji: '😱' }]), '😱');
  assert.equal(emojiForWord('the', 'auto', []), null);
});

test('ffmpeg args: emoji are looped picture inputs that pop in over the captioned frame', () => {
  const cue = { file: 'C:/a/1f40a.png', startSec: 1.6, endSec: 2.6, x: 540, y: 1020, size: 170 };
  const args = buildFfmpegStyledArgs({
    sourceVideoPath: 'src.mp4',
    outPath: 'out.mp4',
    startSec: 100,
    endSec: 108,
    spec: SPLIT,
    assPath: 'c.ass',
    fontsDir: captionFontsDir(),
    emojis: [cue],
  });
  const loop = args.indexOf('-loop');
  assert.ok(loop > args.indexOf('src.mp4'));
  assert.deepEqual(args.slice(loop, loop + 8), ['-loop', '1', '-framerate', '30', '-t', '1.050', '-i', 'C:/a/1f40a.png']);
  // The clip length applies to the output, after every input.
  assert.equal(args[args.indexOf('C:/a/1f40a.png') + 1], '-t');
  const fc = args[args.indexOf('-filter_complex') + 1];
  assert.match(fc, /subtitles='c\.ass':fontsdir='.*assets\/fonts'\[vsub\]/);
  assert.match(fc, /\[1:v\]format=rgba,setpts=PTS-STARTPTS\+1\.600\/TB,split=3/);
  assert.match(fc, /scale=102:102.*scale=201:201.*scale=170:170,fade=t=out:st=2\.450:d=0\.15:alpha=1/);
  assert.match(fc, /overlay=x=540-w\/2:y=1020-h\/2:eof_action=pass:enable='between\(t\\,1\.600\\,1\.660\)'/);
  assert.equal(args[args.indexOf('-map') + 1], '[em0oc]');

  const multi = buildFfmpegMultiCutArgs({
    sourceVideoPath: 'src.mp4',
    outPath: 'out.mp4',
    spec: SPLIT,
    pieces: [
      { startSec: 100, endSec: 104, zoom: 1, transition: 'cut' },
      { startSec: 110, endSec: 114, zoom: 1.2, transition: 'cut' },
    ],
    assPath: 'c.ass',
    emojis: [cue],
    hasAudio: false,
  });
  const mfc = multi[multi.indexOf('-filter_complex') + 1];
  assert.match(mfc, /\[2:v\]format=rgba/); // after the two piece inputs
  assert.equal(multi[multi.indexOf('-map') + 1], '[em0oc]');
});

test('set_clip_style takes captionOptions field by field and refuses emoji it cannot draw', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-captions-'));
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  try {
    db.migrate();
    const vault = new SecretVault(dir);
    const skillsManager = new SkillsManager({ skillsDir: path.join(dir, 'skills'), db, vault });
    const runner = new MediaRunner(async () => ({ stdout: '', stderr: '' }));
    const video = new VideoClipOrchestrator({ db, vault, wsHub: new WsHub(), skillsManager, runner, audioBridge: {} as AudioGeneratorBridge, mediaDir: path.join(dir, 'media') });
    const job: VideoJobSnapshot = {
      sourceType: 'local_path',
      sourceInput: 'x.mp4',
      sourceVideoPath: 'x.mp4',
      durationSec: 600,
      width: 1920,
      height: 1080,
      aspectRatio: '9:16',
      burnSubtitles: true,
      targetClipCount: 1,
      minClipSec: 5,
      maxClipSec: 60,
      transcriptSource: 'none',
      transcriptSegments: [],
      clips: [{ id: 'c1', title: 'A', hookReason: 'h', startSec: 100, endSec: 130, score: 80, status: 'suggested', outputFilename: null, errorMessage: null, audioPlan: null, audioMixed: false }],
      customPrompt: null,
    };
    const signal = db.createSignal({
      agentType: 'video_clip',
      title: 'GTA',
      sourceType: 'video',
      sourceChannelId: null,
      sourceChannelName: null,
      sourceMessageId: null,
      rawText: 'x.mp4',
      extractedAddress: '',
      chainHint: null,
      status: 'completed',
      videoJob: job,
    });
    const tool = buildClipperTools(video).find((t) => t.spec.name === 'set_clip_style')!;
    const ctx = { signalId: signal.id, db, recordToolStep: () => ({}) } as any;
    const style = () => db.getSignal(signal.id)!.videoJob!.clips[0].style!;

    const first = await tool.run({ captionStyle: 'colorful', captionOptions: { emojiWords: [{ word: 'crocodile', emoji: '🐊' }] } }, ctx);
    assert.ok(!first.isError, first.observation);
    await tool.run({ captionOptions: { position: 'lower', maxWords: 2 } }, ctx);
    assert.equal(style().captionStyle, 'colorful');
    assert.deepEqual(style().captionOptions, {
      maxWords: 2,
      colors: [],
      position: 'lower',
      emphasizeReactions: true,
      emojis: null,
      emojiWords: [{ word: 'crocodile', emoji: '🐊' }],
    });

    const bad = await tool.run({ captionOptions: { emojiWords: [{ word: 'trunk', emoji: '🦄' }] } }, ctx);
    assert.ok(bad.isError);
    assert.match(bad.observation, /not in the bundled set: 🦄.*🐊/);
    assert.equal(style().captionOptions!.emojiWords.length, 1);

    const badColor = await tool.run({ captionOptions: { colors: ['red'] } }, ctx);
    assert.ok(badColor.isError);
    await tool.run({ captionOptions: null }, ctx);
    assert.equal(style().captionOptions, null);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
