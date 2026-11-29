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
}
