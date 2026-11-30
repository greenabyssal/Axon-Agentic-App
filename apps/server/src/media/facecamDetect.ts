import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import type { ClipRect } from '@agentapp/shared';
import type { MediaRunner } from './runner.js';
import { readPgm } from './styleAnalyzer.js';

/**
 * Finds a streamer's facecam overlay without seeing the video: the overlay's frame stays in the
 * same place while the gameplay behind it changes, so its straight edges survive when the edge
 * maps of frames from different moments are combined. The best axis-aligned rectangle built from
 * those persistent edges is the facecam. Works for framed or hard-edged cams; a cam that blends
 * into the picture is not found (the user then drags a box in the clip panel).
 */

export interface FacecamGuess {
  rect: ClipRect;
  /** 0..1: share of the rectangle's outline backed by persistent edges. */
  confidence: number;
}

const W = 320;

/** Per-pixel horizontal (|gy|) and vertical (|gx|) edge strength of a grayscale frame. */
export function edgeMaps(px: Uint8Array, w: number, h: number): { hor: Float32Array; ver: Float32Array } {
  const hor = new Float32Array(w * h);
  const ver = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      ver[i] = Math.abs(px[i + 1] - px[i - 1]);
      hor[i] = Math.abs(px[i + w] - px[i - w]);
    }
  }
  return { hor, ver };
}

/** Gradient a pixel needs to count as an edge in one frame. */
export const EDGE_MIN = 22;

/**
 * Per pixel, the share of frames (0..1) with an edge there. A facecam frame line scores near 1
 * even when a few samples hit an intro or a full-screen moment without the cam; moving gameplay
 * edges score low.
 */
export function persistent(maps: Float32Array[]): Float32Array {
  const n = maps[0].length;
  const out = new Float32Array(n);
  for (const m of maps) for (let i = 0; i < n; i++) if (m[i] >= EDGE_MIN) out[i] += 1;
  for (let i = 0; i < n; i++) out[i] /= maps.length;
  return out;
}

interface Run {
  at: number;
  a: number;
  b: number;
}

/** Straight runs of strong persistent edge: rows of `hor` (horizontal lines) or columns of `ver`. */
function runs(map: Float32Array, w: number, h: number, horizontal: boolean, thr: number, minLen: number): Run[] {
  const out: Run[] = [];
  const lines = horizontal ? h : w;
  const len = horizontal ? w : h;
  for (let l = 1; l < lines - 1; l++) {
    let start = -1;
    let gaps = 0;
    for (let p = 0; p <= len; p++) {
      const v = p < len ? (horizontal ? map[l * w + p] : map[p * w + l]) : 0;
      if (v >= thr) {
        if (start < 0) start = p;
        gaps = 0;
      } else if (start >= 0) {
        gaps++;
        // Allow 2-pixel breaks (compression noise) inside a line.
        if (gaps > 2 || p === len) {
          const end = p - gaps;
          if (end - start + 1 >= minLen) out.push({ at: l, a: start, b: end });
          start = -1;
          gaps = 0;
        }
      }
    }
  }
  return out;
}

/**
 * For each line (row of `hor` or column of `ver`): prefix counts of positions that have a
 * persistent edge within ±2 px of that line, so a segment's support is O(1).
 */
function supportTable(map: Float32Array, w: number, h: number, horizontal: boolean, thr: number): Int32Array[] {
  const lines = horizontal ? h : w;
  const len = horizontal ? w : h;
  const table: Int32Array[] = [];
  for (let l = 0; l < lines; l++) {
    const pre = new Int32Array(len + 1);
    for (let p = 0; p < len; p++) {
      let hit = 0;
      for (let d = -2; d <= 2 && !hit; d++) {
        const q = l + d;
        if (q < 0 || q >= lines) continue;
        if ((horizontal ? map[q * w + p] : map[p * w + q]) >= thr) hit = 1;
      }
      pre[p + 1] = pre[p] + hit;
    }
    table.push(pre);
  }
  return table;
}

/** Positions merged when closer than 3 px, strongest (longest run) first, capped. */
function candidates(positions: Array<{ at: number; weight: number }>, cap: number): number[] {
  const sorted = [...positions].sort((a, b) => b.weight - a.weight);
  const kept: number[] = [];
  for (const p of sorted) {
    if (kept.some((k) => Math.abs(k - p.at) < 3)) continue;
    kept.push(p.at);
    if (kept.length >= cap) break;
  }
  return kept.sort((a, b) => a - b);
}

/**
 * Best facecam rectangle from persistent edge maps (`w`x`h` pixels). A side lying on the frame
 * border needs no edge. Returns fractions of the frame, nudged inside the overlay's frame line.
 */
export function findFacecamRect(hor: Float32Array, ver: Float32Array, w: number, h: number): FacecamGuess | null {
  // Maps hold the share of frames with an edge: a line must be in at least 60% of them.
  const thr = 0.6;
  const hRuns = runs(hor, w, h, true, thr, Math.round(w * 0.07));
  const vRuns = runs(ver, w, h, false, thr, Math.round(h * 0.1));
  if (hRuns.length + vRuns.length === 0) return null;
  const big = 1e6;
  const xs = candidates(
    [
      { at: 0, weight: big },
      { at: w - 1, weight: big },
      ...vRuns.map((r) => ({ at: r.at, weight: r.b - r.a })),
      ...hRuns.flatMap((r) => [{ at: r.a, weight: (r.b - r.a) / 2 }, { at: r.b, weight: (r.b - r.a) / 2 }]),
    ],
    50
  );
  const ys = candidates(
    [
      { at: 0, weight: big },
      { at: h - 1, weight: big },
      ...hRuns.map((r) => ({ at: r.at, weight: r.b - r.a })),
      ...vRuns.flatMap((r) => [{ at: r.a, weight: (r.b - r.a) / 2 }, { at: r.b, weight: (r.b - r.a) / 2 }]),
    ],
    50
  );
  const rowSup = supportTable(hor, w, h, true, thr);
  const colSup = supportTable(ver, w, h, false, thr);
  const sideH = (y: number, a: number, b: number) =>
    y <= 1 || y >= h - 2 ? 1 : (rowSup[y][b + 1] - rowSup[y][a]) / (b - a + 1);
  const sideV = (x: number, a: number, b: number) =>
    x <= 1 || x >= w - 2 ? 1 : (colSup[x][b + 1] - colSup[x][a]) / (b - a + 1);

  let best: { x0: number; x1: number; y0: number; y1: number; score: number; conf: number } | null = null;
  for (let i = 0; i < xs.length; i++) {
    for (let j = i + 1; j < xs.length; j++) {
      const x0 = xs[i];
      const x1 = xs[j];
      const rw = x1 - x0;
      if (rw < w * 0.08 || rw > w * 0.7) continue;
      for (let k = 0; k < ys.length; k++) {
        for (let m = k + 1; m < ys.length; m++) {
          const y0 = ys[k];
          const y1 = ys[m];
          const rh = y1 - y0;
          if (rh < h * 0.1 || rh > h * 0.8) continue;
          const area = (rw * rh) / (w * h);
          if (area < 0.02 || area > 0.45) continue;
          const aspect = rw / rh;
          if (aspect < 0.5 || aspect > 3) continue;
          const borders = [y0 <= 1, y1 >= h - 2, x0 <= 1, x1 >= w - 2].filter(Boolean).length;
          if (borders > 2) continue;
          const sides = [sideH(y0, x0, x1), sideH(y1, x0, x1), sideV(x0, y0, y1), sideV(x1, y0, y1)];
          // Every side must be a real line (or the frame border).
          if (Math.min(...sides) < 0.7) continue;
          const conf = sides.reduce((s, v) => s + v, 0) / 4;
          // Prefer well-supported, larger boxes touching a frame edge (where cams usually sit).
          const score = conf * conf * Math.sqrt(area) * (borders > 0 ? 1.15 : 1);
          if (!best || score > best.score) best = { x0, x1, y0, y1, score, conf };
        }
      }
    }
  }
  if (!best) return null;
  // A side snapped to the frame border may really be a thin frame line just inside it.
  const near = (pos: number[], ok: (p: number) => boolean) => pos.find(ok);
  const b = best;
  if (b.x0 <= 1) b.x0 = near(xs.filter((x) => x > 1 && x < w * 0.04), (x) => sideV(x, b.y0, b.y1) >= 0.7) ?? b.x0;
  if (b.y0 <= 1) b.y0 = near(ys.filter((y) => y > 1 && y < h * 0.04), (y) => sideH(y, b.x0, b.x1) >= 0.7) ?? b.y0;
  if (b.x1 >= w - 2) b.x1 = near(xs.filter((x) => x < w - 2 && x > w * 0.96).reverse(), (x) => sideV(x, b.y0, b.y1) >= 0.7) ?? b.x1;
  if (b.y1 >= h - 2) b.y1 = near(ys.filter((y) => y < h - 2 && y > h * 0.96).reverse(), (y) => sideH(y, b.x0, b.x1) >= 0.7) ?? b.y1;
  // Step 2 px inside so the overlay's own frame line is not part of the crop.
  const inset = 2;
  const x0 = best.x0 <= 1 ? 0 : best.x0 + inset;
  const y0 = best.y0 <= 1 ? 0 : best.y0 + inset;
  const x1 = best.x1 >= w - 2 ? w : best.x1 - inset;
  const y1 = best.y1 >= h - 2 ? h : best.y1 - inset;
  const r = (n: number) => Number(n.toFixed(3));
  return {
    rect: { x: r(x0 / w), y: r(y0 / h), w: r((x1 - x0) / w), h: r((y1 - y0) / h) },
    confidence: r(best.conf),
  };
}

/** Samples frames at the given times and looks for the facecam. */
export async function detectFacecam(
  runner: MediaRunner,
  ffmpegPath: string,
  sourceVideoPath: string,
  size: { width: number; height: number },
  atSecs: number[]
): Promise<FacecamGuess | null> {
  const H = Math.max(32, Math.round((W * size.height) / size.width / 2) * 2);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `axon-cam-${crypto.randomUUID().slice(0, 8)}-`));
  const hors: Float32Array[] = [];
  const vers: Float32Array[] = [];
  try {
    for (const [i, t] of atSecs.entries()) {
      const out = path.join(tmp, `f${i}.pgm`);
      await runner.ffmpegLog(
        ffmpegPath,
        ['-v', 'error', '-y', '-ss', Math.max(0, t).toFixed(2), '-i', sourceVideoPath, '-frames:v', '1', '-vf', `scale=${W}:${H},format=gray`, out],
        60_000
      );
      if (!fs.existsSync(out)) continue;
      const { px } = readPgm(out);
      const e = edgeMaps(px, W, H);
      hors.push(e.hor);
      vers.push(e.ver);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  if (hors.length < 3) return null;
  return findFacecamRect(persistent(hors), persistent(vers), W, H);
}
