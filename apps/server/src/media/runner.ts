import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { BinaryStatus, ClipTransition, VideoAspectRatio } from '@agentapp/shared';

const execFileAsync = promisify(execFile);

const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
]);

export function isValidYoutubeUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl.trim());
    return u.protocol === 'https:' && YOUTUBE_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function escapeFfmpegFilterPath(filePath: string): string {
  return filePath
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'");
}

export function buildFfmpegClipArgs(opts: {
  sourceVideoPath: string;
  outPath: string;
  startSec: number;
  endSec: number;
  aspectRatio: VideoAspectRatio;
  srtPath?: string | null;
}): string[] {
  const duration = Math.max(0.5, opts.endSec - opts.startSec);
  const filters: string[] = [];

  if (opts.aspectRatio === '9:16') {
    filters.push(
      'crop=min(iw\\,ih*9/16):min(ih\\,iw*16/9):(iw-min(iw\\,ih*9/16))/2:(ih-min(ih\\,iw*16/9))/2',
      'scale=1080:1920:force_original_aspect_ratio=decrease',
      'pad=1080:1920:(ow-iw)/2:(oh-ih)/2'
    );
  }

  if (opts.srtPath) {
    filters.push(`subtitles='${escapeFfmpegFilterPath(opts.srtPath)}'`);
  }

  const args = [
    '-y',
    '-ss',
    opts.startSec.toFixed(2),
    '-i',
    opts.sourceVideoPath,
    '-t',
    duration.toFixed(2),
  ];

  if (filters.length > 0) {
    args.push('-vf', filters.join(','));
  }

  args.push(
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '23',
    '-c:a',
    'aac',
    '-movflags',
    '+faststart',
    opts.outPath
  );

  return args;
}

// --- Styled render (layouts, zoom, ASS captions) -------------------------------------------

/** 9:16 output canvas and the split-facecam bands (facecam, white title bar, gameplay). */
export const CANVAS_W = 1080;
export const CANVAS_H = 1920;
export const SPLIT_FACE_H = 640;
export const SPLIT_BAR_H = 200;
export const SPLIT_GAME_H = CANVAS_H - SPLIT_FACE_H - SPLIT_BAR_H;

export interface CropBox {
  w: number;
  h: number;
  x: number;
  y: number;
}

const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2);
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/**
 * Largest box of the given aspect (w/h) inside `area`, shrunk by `zoom`, centered on
 * (focusX, focusY) as fractions of the area and kept inside it. Integer, even sizes.
 */
export function fitCrop(
  area: CropBox,
  aspect: number,
  opts: { zoom?: number; focusX?: number; focusY?: number } = {}
): CropBox {
  const zoom = clamp(opts.zoom ?? 1, 1, 3);
  let w = Math.min(area.w, area.h * aspect);
  let h = w / aspect;
  w = even(w / zoom);
  h = even(h / zoom);
  const cx = area.x + area.w * clamp(opts.focusX ?? 0.5, 0, 1);
  const cy = area.y + area.h * clamp(opts.focusY ?? 0.5, 0, 1);
  const x = Math.round(clamp(cx - w / 2, area.x, area.x + area.w - w));
  const y = Math.round(clamp(cy - h / 2, area.y, area.y + area.h - h));
  return { w, h, x, y };
}

export interface StyledRenderSpec {
  layout: 'center' | 'split_facecam';
  aspectRatio: VideoAspectRatio;
  sourceWidth: number;
  sourceHeight: number;
  focusX: number;
  zoom: number;
  /** Facecam rectangle as fractions of the source (split_facecam only). */
  facecam?: { x: number; y: number; w: number; h: number } | null;
}

/** Output size and where captions/title go, for the ASS file that matches this render. */
export function styledCanvas(spec: StyledRenderSpec): {
  width: number;
  height: number;
  captionY: number;
  middleY: number;
  seamY?: number;
  title: { centerY: number; boxed: boolean };
} {
  if (spec.layout === 'split_facecam') {
    const gameTop = SPLIT_FACE_H + SPLIT_BAR_H;
    return {
      width: CANVAS_W,
      height: CANVAS_H,
      captionY: gameTop + SPLIT_GAME_H * 0.68,
      middleY: gameTop + SPLIT_GAME_H / 2,
      // Just below the title bar's edge, so the word sits on the seam without covering the title.
      seamY: gameTop + 36,
      title: { centerY: SPLIT_FACE_H + SPLIT_BAR_H / 2, boxed: false },
    };
  }
  if (spec.aspectRatio === '9:16') {
    return {
      width: CANVAS_W,
      height: CANVAS_H,
      captionY: CANVAS_H * 0.7,
      middleY: CANVAS_H * 0.5,
      title: { centerY: CANVAS_H * 0.13, boxed: true },
    };
  }
  const width = even(spec.sourceWidth);
  const height = even(spec.sourceHeight);
  return {
    width,
    height,
    captionY: height * 0.8,
    middleY: height * 0.5,
    title: { centerY: height * 0.12, boxed: true },
  };
}

/** One emoji picture popping in over the finished frame (canvas px, centered at x/y). */
export interface EmojiOverlay {
  file: string;
  startSec: number;
  endSec: number;
  x: number;
  y: number;
  size: number;
}

/** The burn-in step for an ASS file, with the bundled caption font available to libass. */
export function subtitlesFilter(assPath: string, fontsDir?: string | null): string {
  const fonts = fontsDir && fs.existsSync(fontsDir) ? `:fontsdir='${escapeFfmpegFilterPath(fontsDir)}'` : '';
  return `subtitles='${escapeFfmpegFilterPath(assPath)}'${fonts}`;
}

/**
 * Emoji overlays on top of a finished stream. Each emoji is its own looped-image input that pops
 * in (small -> big -> normal) and fades out. Returns the extra input args, filter lines, and the
 * output label.
 */
export function buildEmojiOverlays(
  base: string,
  emojis: EmojiOverlay[],
  firstInput: number
): { inputArgs: string[]; lines: string[]; out: string } {
  const inputArgs: string[] = [];
  const lines: string[] = [];
  let cur = base;
  emojis.forEach((e, i) => {
    const n = firstInput + i;
    const len = Math.max(0.3, e.endSec - e.startSec);
    inputArgs.push('-loop', '1', '-framerate', String(MULTI_FPS), '-t', fx(len + 0.05), '-i', e.file);
    const s = Math.max(2, Math.round(e.size));
    const sizes = [Math.round(s * 0.6), Math.round(s * 1.18), s];
    const t0 = e.startSec;
    const t1 = t0 + 0.06;
    const t2 = t0 + 0.13;
    const t3 = t0 + len;
    const windows = [
      [t0, t1],
      [t1, t2],
      [t2, t3],
    ];
    lines.push(
      `[${n}:v]format=rgba,setpts=PTS-STARTPTS+${fx(t0)}/TB,split=3[em${i}a][em${i}b][em${i}c]`,
      `[em${i}a]scale=${sizes[0]}:${sizes[0]}[em${i}as]`,
      `[em${i}b]scale=${sizes[1]}:${sizes[1]}[em${i}bs]`,
      `[em${i}c]scale=${sizes[2]}:${sizes[2]},fade=t=out:st=${fx(Math.max(t2, t3 - 0.15))}:d=0.15:alpha=1[em${i}cs]`
    );
    ['a', 'b', 'c'].forEach((k, j) => {
      const next = `em${i}o${k}`;
      const [a, b] = windows[j];
      lines.push(
        `[${cur}][em${i}${k}s]overlay=x=${Math.round(e.x)}-w/2:y=${Math.round(e.y)}-h/2:eof_action=pass:enable='between(t\\,${fx(a)}\\,${fx(b)})'[${next}]`
      );
      cur = next;
    });
  });
  return { inputArgs, lines, out: cur };
}

/** The -vf / -filter_complex graph for a styled render (without the subtitles step). */
export function buildStyledFilter(spec: StyledRenderSpec): { graph: string; complex: boolean } {
  const src: CropBox = { x: 0, y: 0, w: spec.sourceWidth, h: spec.sourceHeight };
  const crop = (b: CropBox) => `crop=${b.w}:${b.h}:${b.x}:${b.y}`;

  if (spec.layout === 'split_facecam') {
    const f = spec.facecam;
    if (!f) throw new Error('split_facecam needs the facecam position');
    const faceArea: CropBox = {
      x: Math.round(f.x * spec.sourceWidth),
      y: Math.round(f.y * spec.sourceHeight),
      w: Math.max(16, Math.round(Math.min(f.w, 1 - f.x) * spec.sourceWidth)),
      h: Math.max(16, Math.round(Math.min(f.h, 1 - f.y) * spec.sourceHeight)),
    };
    const face = fitCrop(faceArea, CANVAS_W / SPLIT_FACE_H);
    const game = fitCrop(src, CANVAS_W / SPLIT_GAME_H, { zoom: spec.zoom, focusX: spec.focusX });
    const graph = [
      '[0:v]split=2[fsrc][gsrc]',
      `[fsrc]${crop(face)},scale=${CANVAS_W}:${SPLIT_FACE_H},setsar=1,pad=${CANVAS_W}:${SPLIT_FACE_H + SPLIT_BAR_H}:0:0:white[top]`,
      `[gsrc]${crop(game)},scale=${CANVAS_W}:${SPLIT_GAME_H},setsar=1[bottom]`,
      '[top][bottom]vstack=inputs=2',
    ].join(';');
    return { graph, complex: true };
  }

  if (spec.aspectRatio === '9:16') {
    const box = fitCrop(src, 9 / 16, { zoom: spec.zoom, focusX: spec.focusX });
    return { graph: `${crop(box)},scale=${CANVAS_W}:${CANVAS_H},setsar=1`, complex: false };
  }

  const w = even(spec.sourceWidth);
  const h = even(spec.sourceHeight);
  if (spec.zoom > 1.001) {
    const box = fitCrop(src, spec.sourceWidth / spec.sourceHeight, { zoom: spec.zoom, focusX: spec.focusX });
    return { graph: `${crop(box)},scale=${w}:${h},setsar=1`, complex: false };
  }
  return { graph: `scale=${w}:${h},setsar=1`, complex: false };
}

export function buildFfmpegStyledArgs(opts: {
  sourceVideoPath: string;
  outPath: string;
  startSec: number;
  endSec: number;
  spec: StyledRenderSpec;
  assPath?: string | null;
  fontsDir?: string | null;
  emojis?: EmojiOverlay[];
}): string[] {
  const duration = Math.max(0.5, opts.endSec - opts.startSec);
  const { graph, complex } = buildStyledFilter(opts.spec);
  const subs = opts.assPath ? subtitlesFilter(opts.assPath, opts.fontsDir) : '';
  const emojis = opts.emojis ?? [];
  const args = ['-y', '-ss', opts.startSec.toFixed(2), '-i', opts.sourceVideoPath];
  if (emojis.length > 0) {
    const head = `${complex ? graph : `[0:v]${graph}`}${subs ? `,${subs}` : ''}[vsub]`;
    const ov = buildEmojiOverlays('vsub', emojis, 1);
    args.push(...ov.inputArgs, '-t', duration.toFixed(2));
    args.push('-filter_complex', [head, ...ov.lines].join(';'), '-map', `[${ov.out}]`, '-map', '0:a?');
  } else if (complex) {
    args.push('-t', duration.toFixed(2));
    args.push('-filter_complex', `${graph}${subs ? `,${subs}` : ''}[vout]`, '-map', '[vout]', '-map', '0:a?');
  } else {
    args.push('-t', duration.toFixed(2));
    args.push('-vf', subs ? `${graph},${subs}` : graph);
  }
  args.push(
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '21',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '160k',
    '-movflags',
    '+faststart',
    opts.outPath
  );
  return args;
}

export interface MultiCutPiece {
  startSec: number;
  endSec: number;
  /** Punch-in for this piece: the facecam panel in split_facecam, the whole crop otherwise. */
  zoom: number;
  transition: ClipTransition;
}

const MULTI_FPS = 30;
const fx = (n: number) => n.toFixed(3);

/**
 * Transitions on one panel stream, at the given output times. zoom_ghost = zoom pulse plus an
 * afterimage (old and new frames blended) with a light blur; whip = quick sideways slide with
 * motion blur; flash = white flash. Returns the filter lines and the output label.
 */
export function buildPanelTransitions(
  input: string,
  tag: string,
  size: { w: number; h: number },
  joins: Array<{ at: number; kind: ClipTransition }>,
  totalSec: number
): { lines: string[]; out: string } {
  const lines: string[] = [];
  let cur = input;
  const ghosts = joins.filter((j) => j.kind === 'zoom_ghost').map((j) => j.at);
  const whips = joins.filter((j) => j.kind === 'whip').map((j) => j.at);
  const flashes = joins.filter((j) => j.kind === 'flash').map((j) => j.at);
  const windows = (ts: number[], before: number, after: number) =>
    ts.map((t) => `between(t\\,${fx(Math.max(0, t - before))}\\,${fx(t + after)})`).join('+');

  if (ghosts.length > 0 || whips.length > 0) {
    const zTerms = [
      ...ghosts.map((t) => `0.8*exp(-pow((it-${fx(t + 0.05)})/0.17\\,2))`),
      ...whips.map((t) => `0.18*exp(-pow((it-${fx(t)})/0.14\\,2))`),
    ];
    const xShift = whips.length
      ? `*(1+clip(${whips.map((t) => `tanh((it-${fx(t)})/0.05)*exp(-pow((it-${fx(t)})/0.16\\,2))`).join('+')}\\,-1\\,1))`
      : '';
    lines.push(
      `[${cur}]zoompan=z='1+${zTerms.join('+')}':x='(iw-iw/zoom)/2${xShift}':y='(ih-ih/zoom)/2':d=1:s=${size.w}x${size.h}:fps=${MULTI_FPS},setsar=1[${tag}zp]`
    );
    cur = `${tag}zp`;
  }
  if (ghosts.length > 0) {
    lines.push(
      `[${cur}]split=2[${tag}gm][${tag}ge]`,
      `[${tag}ge]tmix=frames=7:weights='3 1 0 0 0 1 3',gblur=sigma=1.5[${tag}gx]`,
      `[${tag}gm][${tag}gx]overlay=enable='${windows(ghosts, 0.15, 0.4)}'[${tag}gh]`
    );
    cur = `${tag}gh`;
  }
  if (whips.length > 0) {
    lines.push(`[${cur}]dblur=angle=0:radius=40:enable='${windows(whips, 0.1, 0.12)}'[${tag}wb]`);
    cur = `${tag}wb`;
  }
  flashes.forEach((t, k) => {
    lines.push(
      `color=c=white:s=${size.w}x${size.h}:r=${MULTI_FPS}:d=${fx(totalSec + 1)},format=rgba,fade=t=in:st=${fx(Math.max(0, t - 0.05))}:d=0.05:alpha=1,fade=t=out:st=${fx(t)}:d=0.22:alpha=1[${tag}fc${k}]`,
      `[${cur}][${tag}fc${k}]overlay=eof_action=pass:shortest=0[${tag}fl${k}]`
    );
    cur = `${tag}fl${k}`;
  });
  return { lines, out: cur };
}

/**
 * One styled clip made of several source pieces (jump cuts): each piece gets its own punch-in,
 * pieces are joined with the chosen transitions, the title bar stays sharp, and captions (ASS,
 * already on the output timeline) are burned on top.
 */
export function buildFfmpegMultiCutArgs(opts: {
  sourceVideoPath: string;
  outPath: string;
  spec: StyledRenderSpec;
  pieces: MultiCutPiece[];
  assPath?: string | null;
  fontsDir?: string | null;
  emojis?: EmojiOverlay[];
  hasAudio: boolean;
}): string[] {
  const { spec, pieces } = opts;
  if (pieces.length === 0) throw new Error('A clip needs at least one piece');
  const src: CropBox = { x: 0, y: 0, w: spec.sourceWidth, h: spec.sourceHeight };
  const crop = (b: CropBox) => `crop=${b.w}:${b.h}:${b.x}:${b.y}`;
  const args = ['-y'];
  for (const p of pieces) {
    args.push('-ss', fx(p.startSec), '-t', fx(Math.max(0.1, p.endSec - p.startSec)), '-i', opts.sourceVideoPath);
  }
  const total = pieces.reduce((s, p) => s + Math.max(0.1, p.endSec - p.startSec), 0);
  const joins: Array<{ at: number; kind: ClipTransition }> = [];
  let t = 0;
  pieces.forEach((p, i) => {
    if (i > 0 && p.transition !== 'cut') joins.push({ at: t, kind: p.transition });
    t += Math.max(0.1, p.endSec - p.startSec);
  });

  type Panel = { name: string; w: number; h: number; box: (p: MultiCutPiece) => CropBox };
  let panels: Panel[];
  if (spec.layout === 'split_facecam') {
    const f = spec.facecam;
    if (!f) throw new Error('split_facecam needs the facecam position');
    const faceArea: CropBox = {
      x: Math.round(f.x * spec.sourceWidth),
      y: Math.round(f.y * spec.sourceHeight),
      w: Math.max(16, Math.round(Math.min(f.w, 1 - f.x) * spec.sourceWidth)),
      h: Math.max(16, Math.round(Math.min(f.h, 1 - f.y) * spec.sourceHeight)),
    };
    const game = fitCrop(src, CANVAS_W / SPLIT_GAME_H, { zoom: spec.zoom, focusX: spec.focusX });
    panels = [
      { name: 'f', w: CANVAS_W, h: SPLIT_FACE_H, box: (p) => fitCrop(faceArea, CANVAS_W / SPLIT_FACE_H, { zoom: p.zoom, focusY: 0.45 }) },
      { name: 'g', w: CANVAS_W, h: SPLIT_GAME_H, box: () => game },
    ];
  } else {
    const vertical = spec.aspectRatio === '9:16';
    const w = vertical ? CANVAS_W : even(spec.sourceWidth);
    const h = vertical ? CANVAS_H : even(spec.sourceHeight);
    panels = [
      {
        name: 'm',
        w,
        h,
        box: (p) => fitCrop(src, w / h, { zoom: Math.min(3, spec.zoom * p.zoom), focusX: spec.focusX }),
      },
    ];
  }

  const lines: string[] = [];
  pieces.forEach((p, i) => {
    const labels = panels.map((pn) => `[${pn.name}s${i}]`).join('');
    lines.push(`[${i}:v]fps=${MULTI_FPS},setpts=PTS-STARTPTS${panels.length > 1 ? `,split=${panels.length}` : ''}${labels}`);
    for (const pn of panels) {
      lines.push(`[${pn.name}s${i}]${crop(pn.box(p))},scale=${pn.w}:${pn.h}:flags=lanczos,setsar=1[${pn.name}${i}]`);
    }
    if (opts.hasAudio) {
      const len = Math.max(0.1, p.endSec - p.startSec);
      lines.push(
        `[${i}:a]aresample=48000,asetpts=PTS-STARTPTS,afade=t=in:d=0.015,afade=t=out:st=${fx(Math.max(0, len - 0.02))}:d=0.02[a${i}]`
      );
    }
  });
  const panelOut: string[] = [];
  for (const pn of panels) {
    lines.push(`${pieces.map((_, i) => `[${pn.name}${i}]`).join('')}concat=n=${pieces.length}:v=1:a=0[${pn.name}cat]`);
    const fxOut = buildPanelTransitions(`${pn.name}cat`, `${pn.name}x`, pn, joins, total);
    lines.push(...fxOut.lines);
    panelOut.push(fxOut.out);
  }
  if (opts.hasAudio) {
    lines.push(`${pieces.map((_, i) => `[a${i}]`).join('')}concat=n=${pieces.length}:v=0:a=1[aout]`);
  }
  const subs = opts.assPath ? `,${subtitlesFilter(opts.assPath, opts.fontsDir)}` : '';
  const emojis = opts.emojis ?? [];
  const base = emojis.length > 0 ? 'vsub' : 'vout';
  if (spec.layout === 'split_facecam') {
    lines.push(
      `[${panelOut[0]}]pad=${CANVAS_W}:${SPLIT_FACE_H + SPLIT_BAR_H}:0:0:white[top]`,
      `[top][${panelOut[1]}]vstack=inputs=2${subs}[${base}]`
    );
  } else {
    lines.push(`[${panelOut[0]}]null${subs}[${base}]`);
  }
  let vout = base;
  if (emojis.length > 0) {
    const ov = buildEmojiOverlays('vsub', emojis, pieces.length);
    args.push(...ov.inputArgs);
    lines.push(...ov.lines);
    vout = ov.out;
  }
  args.push('-filter_complex', lines.join(';'), '-map', `[${vout}]`);
  if (opts.hasAudio) args.push('-map', '[aout]', '-c:a', 'aac', '-b:a', '160k');
  args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', opts.outPath);
  return args;
}

/** One source frame with a 10x10 grid, so the user (or a vision model) can point at regions. */
export function buildFrameGridArgs(opts: { sourceVideoPath: string; atSec: number; outPath: string }): string[] {
  return [
    '-y',
    '-ss',
    Math.max(0, opts.atSec).toFixed(2),
    '-i',
    opts.sourceVideoPath,
    '-frames:v',
    '1',
    '-vf',
    'scale=960:-2,drawgrid=w=iw/10:h=ih/10:t=2:c=yellow@0.7',
    '-q:v',
    '3',
    opts.outPath,
  ];
}

export type ExecFileFn = (
  file: string,
  args: string[],
  options?: { timeout?: number; windowsHide?: boolean; maxBuffer?: number }
) => Promise<{ stdout: string; stderr: string }>;

export interface ProbeResult {
  durationSec: number | null;
  width: number | null;
  height: number | null;
  hasAudio: boolean;
}

export class MediaRunner {
  private readonly execFn: ExecFileFn;

  constructor(execFn?: ExecFileFn) {
    this.execFn =
      execFn ??
      ((file, args, opts) =>
        execFileAsync(file, args, {
          timeout: opts?.timeout ?? 120_000,
          windowsHide: true,
          maxBuffer: opts?.maxBuffer ?? 20 * 1024 * 1024,
        }));
  }

  async checkBinary(cmd: string, args: string[] = ['-version']): Promise<BinaryStatus> {
    try {
      const { stdout } = await this.execFn(cmd, args, { timeout: 5000, windowsHide: true });
      const firstLine = stdout.split(/\r?\n/).find((l) => l.trim())?.trim() ?? null;
      return { available: true, path: cmd, version: firstLine };
    } catch {
      return { available: false, path: cmd, version: null };
    }
  }

  async probeVideo(ffprobePath: string, filePath: string): Promise<ProbeResult> {
    const { stdout } = await this.execFn(
      ffprobePath,
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      { timeout: 30_000, windowsHide: true }
    );
    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string };
      streams?: Array<{ codec_type?: string; width?: number; height?: number }>;
    };
    const videoStream = parsed.streams?.find((s) => s.codec_type === 'video');
    const hasAudio = Boolean(parsed.streams?.some((s) => s.codec_type === 'audio'));
    const rawDur = Number(parsed.format?.duration);
    return {
      durationSec: Number.isFinite(rawDur) ? rawDur : null,
      width: videoStream?.width ?? null,
      height: videoStream?.height ?? null,
      hasAudio,
    };
  }

  async extractAudio(
    ffmpegPath: string,
    videoPath: string,
    outAudioPath: string
  ): Promise<void> {
    fs.mkdirSync(path.dirname(outAudioPath), { recursive: true });
    await this.execFn(
      ffmpegPath,
      ['-y', '-i', videoPath, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', outAudioPath],
      { timeout: 180_000, windowsHide: true }
    );
  }

  async fetchYoutubeInfoAndSubs(
    ytDlpPath: string,
    url: string,
    workDir: string
  ): Promise<{ title: string; durationSec: number | null; subtitleFile: string | null }> {
    if (!isValidYoutubeUrl(url)) {
      throw new Error('Only HTTPS youtube.com / youtu.be URLs are supported');
    }
    fs.mkdirSync(workDir, { recursive: true });

    let stdout = '';
    try {
      const res = await this.execFn(
        ytDlpPath,
        [
          '--no-playlist',
          '--skip-download',
          '--write-subs',
          '--write-auto-subs',
          '--sub-langs',
          'en,id,en-US',
          '--sub-format',
          'vtt/srt',
          '--dump-single-json',
          '-o',
          path.join(workDir, 'source.%(ext)s'),
          url,
        ],
        { timeout: 90_000, windowsHide: true }
      );
      stdout = res.stdout;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/ENOENT/i.test(msg)) {
        throw new Error(
          `yt-dlp binary not found ("${ytDlpPath}"). Install yt-dlp (e.g. winget install yt-dlp) or use local video / manual transcript.`
        );
      }
      if (/Sign in to confirm|not a bot|captcha/i.test(msg)) {
        throw new Error(
          'YouTube blocked automated download with an anti-bot verification gate. Download the video locally or paste the transcript manually.'
        );
      }
      throw new Error(`yt-dlp failed: ${msg.slice(0, 300)}`);
    }

    let title = 'YouTube Video';
    let durationSec: number | null = null;
    try {
      const info = JSON.parse(stdout) as { title?: string; duration?: number };
      if (info.title) title = info.title;
      if (typeof info.duration === 'number') durationSec = info.duration;
    } catch {
      // Non-JSON stdout fallback
    }

    const files = fs.readdirSync(workDir);
    const subFile =
      files.find((f) => /\.(vtt|srt)$/i.test(f)) ?? null;

    return {
      title,
      durationSec,
      subtitleFile: subFile ? path.join(workDir, subFile) : null,
    };
  }

  async downloadYoutubeVideo(
    ytDlpPath: string,
    url: string,
    workDir: string
  ): Promise<string> {
    if (!isValidYoutubeUrl(url)) {
      throw new Error('Only HTTPS youtube.com / youtu.be URLs are supported');
    }
    fs.mkdirSync(workDir, { recursive: true });
    try {
      await this.execFn(
        ytDlpPath,
        [
          '--no-playlist',
          '-f',
          'bv*[height<=1080][ext=mp4]+ba[ext=m4a]/b[height<=1080][ext=mp4]/b',
          '--merge-output-format',
          'mp4',
          '-o',
          path.join(workDir, 'source.%(ext)s'),
          url,
        ],
        { timeout: 300_000, windowsHide: true }
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/Sign in to confirm|not a bot|captcha/i.test(msg)) {
        throw new Error(
          'YouTube requested anti-bot verification during video download. Please download locally and import the file instead.'
        );
      }
      throw new Error(`yt-dlp download failed: ${msg.slice(0, 300)}`);
    }

    const files = fs.readdirSync(workDir);
    const videoFile = files.find((f) => /^source\.(mp4|mkv|webm|mov)$/i.test(f));
    if (!videoFile) {
      throw new Error('yt-dlp finished but no source video file was found');
    }
    return path.join(workDir, videoFile);
  }

  async renderClip(
    ffmpegPath: string,
    opts: {
      sourceVideoPath: string;
      outPath: string;
      startSec: number;
      endSec: number;
      aspectRatio: VideoAspectRatio;
      srtPath?: string | null;
    }
  ): Promise<void> {
    fs.mkdirSync(path.dirname(opts.outPath), { recursive: true });
    const args = buildFfmpegClipArgs(opts);
    await this.execFn(ffmpegPath, args, { timeout: 240_000, windowsHide: true });
  }

  async renderStyledClip(
    ffmpegPath: string,
    opts: Parameters<typeof buildFfmpegStyledArgs>[0]
  ): Promise<void> {
    fs.mkdirSync(path.dirname(opts.outPath), { recursive: true });
    const args = buildFfmpegStyledArgs(opts);
    await this.execFn(ffmpegPath, args, { timeout: 420_000, windowsHide: true });
  }

  /** Runs ffmpeg and returns its log (stderr), for analysis passes that print per-frame stats. */
  async ffmpegLog(ffmpegPath: string, args: string[], timeoutMs = 300_000): Promise<string> {
    const { stderr } = await this.execFn(ffmpegPath, args, {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 256 * 1024 * 1024,
    });
    return String(stderr ?? '');
  }

  async renderMultiCutClip(
    ffmpegPath: string,
    opts: Parameters<typeof buildFfmpegMultiCutArgs>[0]
  ): Promise<void> {
    fs.mkdirSync(path.dirname(opts.outPath), { recursive: true });
    const args = buildFfmpegMultiCutArgs(opts);
    await this.execFn(ffmpegPath, args, { timeout: 900_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  }

  /** Seconds where the picture changes a lot (cuts), from ffmpeg's scene score. */
  async detectSceneCuts(ffmpegPath: string, filePath: string, threshold = 0.3): Promise<number[]> {
    const { stderr } = await this.execFn(
      ffmpegPath,
      ['-hide_banner', '-i', filePath, '-vf', `select='gt(scene,${threshold})',showinfo`, '-an', '-f', 'null', '-'],
      { timeout: 180_000, windowsHide: true }
    );
    return [...String(stderr ?? '').matchAll(/pts_time:(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
  }

  async extractFrameGrid(
    ffmpegPath: string,
    opts: { sourceVideoPath: string; atSec: number; outPath: string }
  ): Promise<void> {
    fs.mkdirSync(path.dirname(opts.outPath), { recursive: true });
    await this.execFn(ffmpegPath, buildFrameGridArgs(opts), { timeout: 60_000, windowsHide: true });
  }
}
