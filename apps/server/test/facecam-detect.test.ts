import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { VideoJobSnapshot } from '@agentapp/shared';
import { AppDatabase } from '../src/storage/db.js';
import { SecretVault } from '../src/storage/vault.js';
import { WsHub } from '../src/ws/hub.js';
import { SkillsManager } from '../src/skills/manager.js';
import { MediaRunner } from '../src/media/runner.js';
import type { AudioGeneratorBridge } from '../src/media/audioGenerator.js';
import { VideoClipOrchestrator } from '../src/media/clipOrchestrator.js';
import { edgeMaps, findFacecamRect, persistent } from '../src/media/facecamDetect.js';
import { buildClipperTools } from '../src/tools/clipperTools.js';

const W = 320;
const H = 180;

/** Random "gameplay" with, optionally, a static framed cam at x 8-72, y 6-66 (blue-ish frame). */
function frame(seed: number, withCam: boolean): Uint8Array {
  let s = seed * 9301 + 49297;
  const rnd = () => ((s = (s * 9301 + 49297) % 233280) / 233280);
  const px = new Uint8Array(W * H);
  // Blocky moving content: the block grid shifts every frame, so its edges never stay put.
  const offX = Math.floor(rnd() * 17);
  const offY = Math.floor(rnd() * 17);
  const vals = Array.from({ length: 400 }, () => Math.floor(rnd() * 255));
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const bx = Math.floor((x + offX) / 17);
      const by = Math.floor((y + offY) / 17);
      px[y * W + x] = vals[(by * 21 + bx) % vals.length];
    }
  }
  if (withCam) {
    for (let y = 6; y <= 66; y++) {
      for (let x = 8; x <= 72; x++) {
        const border = y <= 8 || y >= 64 || x <= 10 || x >= 70;
        px[y * W + x] = border ? 140 : px[y * W + x];
      }
    }
  }
  return px;
}

function detect(frames: Uint8Array[]) {
  const maps = frames.map((f) => edgeMaps(f, W, H));
  return findFacecamRect(persistent(maps.map((m) => m.hor)), persistent(maps.map((m) => m.ver)), W, H);
}

test('facecam detection finds a static framed overlay and ignores moving gameplay', () => {
  // Two of ten samples hit a moment without the cam (intro / full-screen): still found.
  const frames = Array.from({ length: 10 }, (_, i) => frame(i + 1, i !== 3 && i !== 7));
  const guess = detect(frames);
  assert.ok(guess, 'cam should be found');
  const r = guess!.rect;
  // Inside the 2-3 px frame line, around x 8-72 / y 6-66 of 320x180.
  assert.ok(Math.abs(r.x - 13 / W) < 0.02 && Math.abs(r.y - 11 / H) < 0.03, JSON.stringify(r));
  assert.ok(Math.abs(r.x + r.w - 68 / W) < 0.02 && Math.abs(r.y + r.h - 62 / H) < 0.03, JSON.stringify(r));
  assert.ok(guess!.confidence > 0.8);

  assert.equal(detect(Array.from({ length: 10 }, (_, i) => frame(i + 1, false))), null);
});

function writePgm(file: string, px: Uint8Array) {
  fs.writeFileSync(file, Buffer.concat([Buffer.from(`P5\n${W} ${H}\n255\n`), Buffer.from(px)]));
}

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-facecam-'));
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const wsHub = new WsHub();
  const skillsManager = new SkillsManager({ skillsDir: path.join(dir, 'skills'), db, vault });
  let n = 0;
  const runner = new MediaRunner(async (cmd, args) => {
    if (cmd.includes('ffprobe')) {
      return { stdout: JSON.stringify({ format: { duration: '600' }, streams: [{ codec_type: 'video', width: 1920, height: 1080 }] }), stderr: '' };
    }
    const out = args[args.length - 1];
    fs.mkdirSync(path.dirname(out), { recursive: true });
    if (out.endsWith('.pgm')) writePgm(out, frame(++n, true));
    else fs.writeFileSync(out, 'jpg');
    return { stdout: '', stderr: '' };
  });
  const video = new VideoClipOrchestrator({ db, vault, wsHub, skillsManager, runner, audioBridge: {} as AudioGeneratorBridge, mediaDir: path.join(dir, 'media') });
  const src = path.join(dir, 'source.mp4');
  fs.writeFileSync(src, 'v');
  const job: VideoJobSnapshot = {
    sourceType: 'local_path',
    sourceInput: src,
    sourceVideoPath: src,
    durationSec: 600,
    width: null,
    height: null,
    aspectRatio: '9:16',
    burnSubtitles: true,
    targetClipCount: 1,
    minClipSec: 5,
    maxClipSec: 60,
    transcriptSource: 'none',
    transcriptSegments: [],
    clips: [
      { id: 'c1', title: 'A', hookReason: 'h', startSec: 100, endSec: 130, score: 80, status: 'ready', outputFilename: 'c1.mp4', errorMessage: null, audioPlan: null, audioMixed: false },
      { id: 'c2', title: 'B', hookReason: 'h', startSec: 300, endSec: 320, score: 80, status: 'suggested', outputFilename: null, errorMessage: null, audioPlan: null, audioMixed: false },
    ],
    customPrompt: null,
  };
  const signal = db.createSignal({
    agentType: 'video_clip',
    title: 'GTA',
    sourceType: 'video',
    sourceChannelId: null,
    sourceChannelName: null,
    sourceMessageId: null,
    rawText: src,
    extractedAddress: '',
    chainHint: null,
    status: 'completed',
    videoJob: job,
  });
  return {
    db,
    video,
    signalId: signal.id,
    job: () => db.getSignal(signal.id)!.videoJob!,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('detect_facecam saves the box on every clip and shows a frame; a dragged box replaces it', async () => {
  const s = setup();
  try {
    const tool = buildClipperTools(s.video).find((t) => t.spec.name === 'detect_facecam')!;
    const ctx = { signalId: s.signalId, db: s.db, recordToolStep: () => ({}) } as any;
    const out = await tool.run({}, ctx);
    assert.match(out.observation, /Facecam found at x0\.0\d+ y0\.0\d+ .*saved on every clip with layout split_facecam/);
    const job = s.job();
    assert.ok(job.clips.every((c) => c.style?.layout === 'split_facecam' && c.style.facecam));
    assert.equal(job.clips[0].status, 'suggested'); // the old render no longer matches
    assert.ok(job.previewFrame && job.previewFrame.atSec >= 100 && job.previewFrame.atSec <= 130);

    s.video.setFacecam(s.signalId, { x: 0.01, y: 0.02, w: 0.22, h: 0.34 });
    assert.deepEqual(s.job().clips.map((c) => c.style?.facecam), [
      { x: 0.01, y: 0.02, w: 0.22, h: 0.34 },
      { x: 0.01, y: 0.02, w: 0.22, h: 0.34 },
    ]);
    assert.throws(() => s.video.setFacecam(s.signalId, { x: 0.9, y: 0, w: 0.3, h: 0.3 }), /inside the frame/);
    assert.throws(() => s.video.setFacecam(s.signalId, { x: 0, y: 0, w: 0, h: 0.3 }), /Invalid facecam box/);
  } finally {
    s.cleanup();
  }
});
