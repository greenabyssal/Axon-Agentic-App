import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import type { ClipLayout, ClipPacing, ClipTransition } from '@agentapp/shared';
import type { MediaRunner } from './runner.js';

/**
 * Measures the editing style of a reference video (usually a downloaded Short) without
 * "watching" it: layout (a white title bar splitting facecam and gameplay), how often it cuts,
 * how often the facecam panel changes on its own (a zoom per jump cut), white flashes and
 * motion-blur transitions. The numbers become a pacing recipe Axon can apply to other clips.
 * Afterimage/ghost blends leave no reliable trace in these stats, so they are not reported.
 */

export interface FrameStat {
  t: number;
  scene: number;
  yavg: number;
  blur: number;
}

export interface ReferenceStyleReport {
  durationSec: number;
  analyzedSec: number;
  width: number;
  height: number;
  layout: { kind: 'split_bar'; barTop: number; barBottom: number } | { kind: 'full' };
  /** Hard cuts anywhere in the picture (both panels for split layouts). */
  cutTimes: number[];
  avgShotSec: number;
  /** Changes inside the top / bottom panel (split layouts only). */
  panelCuts: { top: number; bottom: number } | null;
  flashes: number[];
  /** Short bursts of motion blur (whip / zoom-blur transitions). */
  blurs: number[];
  suggested: { layout: ClipLayout; pacing: ClipPacing };
}

const ANALYZE_MAX_SEC = 180;

/** Per-frame scene score, brightness and blur from `metadata=print` lines. */
export function parseFrameStats(log: string): FrameStat[] {
  const out: FrameStat[] = [];
  let cur: FrameStat | null = null;
  for (const line of log.split(/\r?\n/)) {
    const pts = /pts_time:(-?\d+(?:\.\d+)?)/.exec(line);
    if (pts && /frame:\d+/.test(line)) {
      if (cur) out.push(cur);
      cur = { t: Number(pts[1]), scene: 0, yavg: 0, blur: 0 };
      continue;
    }
    if (!cur) continue;
    const sc = /lavfi\.scene_score=(\d+(?:\.\d+)?)/.exec(line);
    if (sc) cur.scene = Number(sc[1]);
    const y = /lavfi\.signalstats\.YAVG=(\d+(?:\.\d+)?)/.exec(line);
    if (y) cur.yavg = Number(y[1]);
    const b = /lavfi\.blur=(\d+(?:\.\d+)?)/.exec(line);
    if (b) cur.blur = Number(b[1]);
  }
  if (cur) out.push(cur);
  return out;
}

const median = (xs: number[]) => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

/** Times of isolated spikes in a score series: above thr and the highest within ±0.15 s. */
export function spikeTimes(series: Array<{ t: number; v: number }>, thr: number): number[] {
  const out: number[] = [];
  series.forEach((p, i) => {
    if (p.v <= thr || p.t < 0.05) return;
    const near = series.filter((q, j) => j !== i && Math.abs(q.t - p.t) <= 0.15);
    if (near.some((q) => q.v > p.v)) return;
    if (out.length === 0 || p.t - out[out.length - 1] > 0.25) out.push(Number(p.t.toFixed(2)));
  });
  return out;
}

/** Hard cuts, white flashes and motion-blur bursts from frame stats. */
export function classifyFrames(frames: FrameStat[]): { cuts: number[]; flashes: number[]; blurs: number[] } {
  const flashes: number[] = [];
  for (let i = 3; i < frames.length; i++) {
    const base = median(frames.slice(Math.max(0, i - 7), i - 1).map((f) => f.yavg));
    if (frames[i].yavg - base > 45 && frames[i].yavg > 150 && (flashes.length === 0 || frames[i].t - flashes[flashes.length - 1] > 0.6)) {
      flashes.push(Number(frames[i].t.toFixed(2)));
    }
  }
  const blurMed = median(frames.map((f) => f.blur).filter((b) => b > 0));
  const blurs: number[] = [];
  if (blurMed > 0) {
    for (let i = 0; i + 1 < frames.length; i++) {
      // Two blurry frames in a row, well above the clip's usual sharpness.
      if (frames[i].blur > blurMed * 1.6 && frames[i + 1].blur > blurMed * 1.6) {
        if (blurs.length === 0 || frames[i].t - blurs[blurs.length - 1] > 1) blurs.push(Number(frames[i].t.toFixed(2)));
      }
    }
  }
  const sceneMed = median(frames.map((f) => f.scene));
  const thr = Math.max(0.12, sceneMed * 8);
  const nearFx = (t: number) => [...flashes, ...blurs].some((x) => Math.abs(x - t) < 0.5);
  const cuts = spikeTimes(frames.map((f) => ({ t: f.t, v: f.scene })), thr).filter((t) => !nearFx(t));
  return { cuts, flashes, blurs };
}

/** Times where one panel changes a lot, from a `select=gt(scene,x),showinfo` log. */
export function parseSceneTimes(log: string): number[] {
  const times = [...log.matchAll(/pts_time:(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
  return times.filter((t, i) => t >= 0.05 && (i === 0 || t - times[i - 1] > 0.25));
}

/** Union of two sorted time lists, merging times closer than 0.25 s. */
export function mergeTimes(a: number[], b: number[]): number[] {
  const all = [...a, ...b].sort((x, y) => x - y);
  return all.filter((t, i) => i === 0 || t - all[i - 1] > 0.25).map((t) => Number(t.toFixed(2)));
}

/**
 * Finds a horizontal white bar (title bar between facecam and gameplay) in grayscale frames.
 * A row is "bar" when it is mostly bright in most frames (title text darkens part of it).
 * Returns fractions of the height.
 */
export function findWhiteBar(frames: Uint8Array[], width: number, height: number): { barTop: number; barBottom: number } | null {
  if (frames.length === 0) return null;
  const isBar = new Array<boolean>(height).fill(false);
  for (let y = 0; y < height; y++) {
    let votes = 0;
    for (const px of frames) {
      let sum = 0;
      let bright = 0;
      for (let x = 0; x < width; x++) {
        const v = px[y * width + x];
        sum += v;
        if (v > 200) bright++;
      }
      if (sum / width > 165 && bright / width >= 0.45) votes++;
    }
    isBar[y] = votes >= Math.ceil(frames.length * 0.8);
  }
  // Close 1-2 row gaps (a line of title text).
  for (let y = 1; y < height - 1; y++) {
    if (!isBar[y] && isBar[y - 1] && (isBar[y + 1] || (y + 2 < height && isBar[y + 2]))) isBar[y] = true;
  }
  let best: { a: number; b: number } | null = null;
  for (let y = 0; y < height; ) {
    if (!isBar[y]) {
      y++;
      continue;
    }
    let e = y;
    while (e + 1 < height && isBar[e + 1]) e++;
    if (!best || e - y > best.b - best.a) best = { a: y, b: e };
    y = e + 1;
  }
  if (!best) return null;
  const barTop = best.a / height;
  const barBottom = (best.b + 1) / height;
  const tall = barBottom - barTop;
  if (tall < 0.04 || tall > 0.3 || barTop < 0.1 || barBottom > 0.75) return null;
  return { barTop: Number(barTop.toFixed(3)), barBottom: Number(barBottom.toFixed(3)) };
}

/** Recipe numbers from the measurements. */
export function suggestPacing(input: {
  analyzedSec: number;
  cuts: number[];
  flashes: number[];
  blurs: number[];
  split: boolean;
  panelCuts: { top: number; bottom: number } | null;
}): { layout: ClipLayout; pacing: ClipPacing } {
  const avgShot = input.analyzedSec / (input.cuts.length + 1);
  // Split layouts: the facecam panel changing about as often as the cuts = a zoom per jump cut.
  const zoomsPerCut = input.split
    ? (input.panelCuts?.top ?? 0) >= Math.max(3, input.cuts.length * 0.5)
    : input.cuts.length >= 3 && avgShot < 4;
  const jumpTransition: ClipTransition =
    input.flashes.length > 0 && input.flashes.length >= input.blurs.length
      ? 'flash'
      : input.blurs.length > 0
        ? 'whip'
        : 'cut';
  return {
    layout: input.split ? 'split_facecam' : 'center',
    pacing: {
      trimSilences: avgShot < 4,
      silenceGapSec: avgShot < 2 ? 0.3 : 0.4,
      zoomRhythm: zoomsPerCut ? (input.split ? [1.08, 1.22] : [1, 1.12]) : [],
      punchInZoom: zoomsPerCut ? (input.split ? 1.32 : 1.2) : null,
      jumpTransition,
    },
  };
}

export function readPgm(filePath: string): { w: number; h: number; px: Uint8Array } {
  const buf = fs.readFileSync(filePath);
  // P5 <w> <h> <max> then raw bytes.
  let pos = 0;
  const tokens: string[] = [];
  const isSpace = (c: number) => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09;
  while (tokens.length < 4 && pos < buf.length) {
    while (pos < buf.length && isSpace(buf[pos])) pos++;
    let tok = '';
    while (pos < buf.length && !isSpace(buf[pos])) tok += String.fromCharCode(buf[pos++]);
    tokens.push(tok);
  }
  pos++;
  if (tokens[0] !== 'P5') throw new Error('not a PGM frame');
  const w = Number(tokens[1]);
  const h = Number(tokens[2]);
  return { w, h, px: new Uint8Array(buf.subarray(pos, pos + w * h)) };
}

export async function analyzeReferenceStyle(
  runner: MediaRunner,
  bins: { ffmpegPath: string; ffprobePath: string },
  filePath: string
): Promise<ReferenceStyleReport> {
  const probe = await runner.probeVideo(bins.ffprobePath, filePath);
  if (!probe.width || !probe.height || !probe.durationSec) throw new Error('Could not read the video size/length with ffprobe.');
  const dur = probe.durationSec;
  const span = Math.min(dur, ANALYZE_MAX_SEC);

  // 1) Layout: a few small grayscale frames, look for a white bar.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `axon-ref-${crypto.randomUUID().slice(0, 8)}-`));
  const W = 54;
  const H = Math.max(32, Math.round((W * probe.height) / probe.width / 2) * 2);
  const grays: Uint8Array[] = [];
  try {
    for (const frac of [0.15, 0.35, 0.5, 0.65, 0.85]) {
      const out = path.join(tmp, `f${Math.round(frac * 100)}.pgm`);
      await runner.ffmpegLog(
        bins.ffmpegPath,
        ['-v', 'error', '-y', '-ss', (span * frac).toFixed(2), '-i', filePath, '-frames:v', '1', '-vf', `scale=${W}:${H},format=gray`, out],
        60_000
      );
      if (fs.existsSync(out)) grays.push(readPgm(out).px);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const bar = findWhiteBar(grays, W, H);

  // 2) Per-frame scene score, brightness and blur over the whole picture.
  const log = await runner.ffmpegLog(bins.ffmpegPath, [
    '-hide_banner', '-t', span.toFixed(2), '-i', filePath,
    '-vf', "scale=270:-2,select='gte(scene\\,0)',signalstats,blurdetect=block_width=32:block_height=32,metadata=print",
    '-an', '-f', 'null', '-',
  ]);
  const frames = classifyFrames(parseFrameStats(log));
  let cuts = frames.cuts;

  // 3) Split layouts: each panel on its own (a facecam jump cut barely moves the full-frame score).
  let panelCuts: ReferenceStyleReport['panelCuts'] = null;
  if (bar) {
    const panel = async (cropExpr: string) =>
      parseSceneTimes(
        await runner.ffmpegLog(bins.ffmpegPath, [
          '-hide_banner', '-t', span.toFixed(2), '-i', filePath,
          '-vf', `${cropExpr},scale=160:-2,select='gt(scene\\,0.15)',showinfo`,
          '-an', '-f', 'null', '-',
        ])
      );
    const top = await panel(`crop=iw:ih*${bar.barTop}:0:0`);
    const bottom = await panel(`crop=iw:ih*${(1 - bar.barBottom).toFixed(3)}:0:ih*${bar.barBottom}`);
    panelCuts = { top: top.length, bottom: bottom.length };
    const nearFx = (t: number) => [...frames.flashes, ...frames.blurs].some((x) => Math.abs(x - t) < 0.5);
    cuts = mergeTimes(cuts, top.filter((t) => !nearFx(t)));
  }

  return {
    durationSec: Number(dur.toFixed(2)),
    analyzedSec: Number(span.toFixed(2)),
    width: probe.width,
    height: probe.height,
    layout: bar ? { kind: 'split_bar', ...bar } : { kind: 'full' },
    cutTimes: cuts,
    avgShotSec: Number((span / (cuts.length + 1)).toFixed(2)),
    panelCuts,
    flashes: frames.flashes,
    blurs: frames.blurs,
    suggested: suggestPacing({
      analyzedSec: span,
      cuts,
      flashes: frames.flashes,
      blurs: frames.blurs,
      split: Boolean(bar),
      panelCuts,
    }),
  };
}
