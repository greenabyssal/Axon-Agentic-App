import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { BinaryStatus, VideoAspectRatio } from '@agentapp/shared';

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
  title: { centerY: number; boxed: boolean };
} {
  if (spec.layout === 'split_facecam') {
    return {
      width: CANVAS_W,
      height: CANVAS_H,
      captionY: SPLIT_FACE_H + SPLIT_BAR_H + SPLIT_GAME_H * 0.68,
      title: { centerY: SPLIT_FACE_H + SPLIT_BAR_H / 2, boxed: false },
    };
  }
  if (spec.aspectRatio === '9:16') {
    return {
      width: CANVAS_W,
      height: CANVAS_H,
      captionY: CANVAS_H * 0.7,
      title: { centerY: CANVAS_H * 0.13, boxed: true },
    };
  }
  const width = even(spec.sourceWidth);
  const height = even(spec.sourceHeight);
  return {
    width,
    height,
    captionY: height * 0.8,
    title: { centerY: height * 0.12, boxed: true },
  };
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
}): string[] {
  const duration = Math.max(0.5, opts.endSec - opts.startSec);
  const { graph, complex } = buildStyledFilter(opts.spec);
  const subs = opts.assPath ? `subtitles='${escapeFfmpegFilterPath(opts.assPath)}'` : '';
  const args = ['-y', '-ss', opts.startSec.toFixed(2), '-i', opts.sourceVideoPath, '-t', duration.toFixed(2)];
  if (complex) {
    args.push('-filter_complex', `${graph}${subs ? `,${subs}` : ''}[vout]`, '-map', '[vout]', '-map', '0:a?');
  } else {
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
