import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { SfxPreset } from '@agentapp/shared';
import type { AppDatabase } from '../storage/db.js';
import type { SecretVault } from '../storage/vault.js';

const execFileAsync = promisify(execFile);

export type LyriaModel = 'lyria-3-clip-preview' | 'lyria-3.5';

export interface BgmToolInput {
  prompt: string;
  outPath: string;
  model?: LyriaModel;
  durationSec?: number;
  targetLufs?: number;
  ffmpegPath?: string;
}

export interface SfxToolInput {
  preset: SfxPreset;
  outPath: string;
  durationSec?: number;
  freqHz?: number;
  endFreqHz?: number;
  ffmpegPath?: string;
}

export interface MixVideoAudioInput {
  videoPath: string;
  outPath: string;
  bgmPath?: string;
  bgmVolumeDb?: number;
  /** Start the BGM file at this second (skip a song intro). */
  bgmStartSec?: number;
  duckVoice?: boolean;
  sfxEvents?: Array<{ atSec: number; path: string; volumeDb?: number }>;
  ffmpegPath?: string;
  ffprobePath?: string;
}

export function resolveDefaultAudioScriptPath(): string {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(__dirname, '..', '..', '..', '..', 'scripts', 'audio-generator.mjs'),
    path.resolve(process.cwd(), 'scripts', 'audio-generator.mjs'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}

export function resolveGeminiAudioKey(db: AppDatabase, vault: SecretVault): string | null {
  const dedicated = vault.getGeminiAudioKey()?.trim();
  if (dedicated) return dedicated;

  const active = db.getActiveProfile();
  if (active?.providerType === 'google-gemini') {
    const activeKey = vault.getLlmKey(active.id)?.trim();
    if (activeKey) return activeKey;
  }

  for (const prof of db.listProfiles()) {
    if (prof.providerType === 'google-gemini') {
      const k = vault.getLlmKey(prof.id)?.trim();
      if (k) return k;
    }
  }

  const envKey = process.env.GEMINI_API_KEY?.trim();
  return envKey || null;
}

export class AudioGeneratorBridge {
  private readonly scriptPath: string;
  private readonly nodeBin: string;

  constructor(opts: { scriptPath?: string; nodeBin?: string } = {}) {
    this.scriptPath = path.resolve(opts.scriptPath ?? resolveDefaultAudioScriptPath());
    this.nodeBin = opts.nodeBin ?? process.execPath;
  }

  private async runCommand<T>(args: string[], extraEnv?: Record<string, string>): Promise<T> {
    if (!fs.existsSync(this.scriptPath)) {
      throw new Error(`Audio generator script not found at ${this.scriptPath}`);
    }
    const { stdout } = await execFileAsync(this.nodeBin, [this.scriptPath, ...args], {
      timeout: 180_000,
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024,
      env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    });
    return JSON.parse(stdout.trim()) as T;
  }

  async generateBgm(input: BgmToolInput, geminiApiKey?: string): Promise<Record<string, unknown>> {
    const args = ['bgm', '--prompt', input.prompt, '--out', input.outPath];
    if (input.model) args.push('--model', input.model);
    if (input.durationSec !== undefined) args.push('--duration', String(input.durationSec));
    if (input.targetLufs !== undefined) args.push('--lufs', String(input.targetLufs));
    if (input.ffmpegPath) args.push('--ffmpeg', input.ffmpegPath);
    return this.runCommand(args, geminiApiKey ? { GEMINI_API_KEY: geminiApiKey } : undefined);
  }

  async generateSfx(input: SfxToolInput): Promise<Record<string, unknown>> {
    const args = ['sfx', '--preset', input.preset, '--out', input.outPath];
    if (input.durationSec !== undefined) args.push('--duration', String(input.durationSec));
    if (input.freqHz !== undefined) args.push('--freq', String(input.freqHz));
    if (input.endFreqHz !== undefined) args.push('--end-freq', String(input.endFreqHz));
    if (input.ffmpegPath) args.push('--ffmpeg', input.ffmpegPath);
    return this.runCommand(args);
  }

  async mixVideoAudio(input: MixVideoAudioInput): Promise<Record<string, unknown>> {
    const args = ['mix', '--video', input.videoPath, '--out', input.outPath];
    if (input.bgmPath) args.push('--bgm', input.bgmPath);
    if (input.bgmVolumeDb !== undefined) args.push('--bgm-db', String(input.bgmVolumeDb));
    if (input.bgmStartSec && input.bgmStartSec > 0) args.push('--bgm-start', String(input.bgmStartSec));
    if (input.duckVoice === false) args.push('--no-duck');
    if (input.ffmpegPath) args.push('--ffmpeg', input.ffmpegPath);
    if (input.ffprobePath) args.push('--ffprobe', input.ffprobePath);
    if (input.sfxEvents && input.sfxEvents.length > 0) {
      // JSON, not "sec:path,sec:path": user files may have commas in their names.
      args.push('--sfx-json', JSON.stringify(input.sfxEvents));
    }
    return this.runCommand(args);
  }
}
