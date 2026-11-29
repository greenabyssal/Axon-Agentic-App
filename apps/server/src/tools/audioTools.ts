import fs from 'node:fs';
import path from 'node:path';
import { SfxPresetSchema, type SfxPreset } from '@agentapp/shared';
import {
  resolveGeminiAudioKey,
  type AudioGeneratorBridge,
  type LyriaModel,
} from '../media/audioGenerator.js';
import { redactSecrets } from '../storage/vault.js';
import type { ToolContext, ToolHandler, ToolOutcome } from './registry.js';

/**
 * General Chat audio tools: generate a BGM bed (Gemini Lyria) or a procedural SFX straight from
 * chat. These run Axon's own fixed script (scripts/audio-generator.mjs), so no approval card is
 * needed; the output path is always chosen here, never by the model, and the Gemini key only
 * travels through the child process env.
 */

/** Generations (BGM + SFX together) allowed in one chat turn. */
export const MAX_AUDIO_GENERATIONS_PER_TURN = 2;

export type ChatAudioBridge = Pick<AudioGeneratorBridge, 'generateBgm' | 'generateSfx'>;

export interface ChatAudioDeps {
  /** `<mediaDir>/chat-audio`; files land in `<dir>/<signalId>/`. */
  dir: string;
  bridge: ChatAudioBridge;
}

/** One generated file, as listed in the audio_generate step's `files`. */
export interface ChatAudioFileRef {
  kind: 'bgm' | 'sfx';
  fileName: string;
  url: string;
}

/** Players kept in the chat's audio step (older files stay on disk and downloadable). */
const MAX_LISTED_FILES = 20;

export const chatAudioDirFor =(mediaDir: string) => path.join(mediaDir, 'chat-audio');

const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;
export const CHAT_AUDIO_FILE_RE = /^(?:bgm|sfx)-[a-z0-9-]{1,80}\.(?:mp3|wav)$/;

/** Public URL of a generated chat audio file (served by GET /api/chat-audio/:signalId/:file). */
export const chatAudioUrl = (signalId: string, fileName: string) =>
  `/api/chat-audio/${encodeURIComponent(signalId)}/${encodeURIComponent(fileName)}`;

/**
 * Absolute path of a chat audio file, or null when the id/name is not one this app writes or the
 * resolved path (symlinks included) would leave the chat-audio folder.
 */
export function resolveChatAudioFile(dir: string, signalId: string, fileName: string): string | null {
  if (!SAFE_ID.test(signalId) || !CHAT_AUDIO_FILE_RE.test(fileName)) return null;
  const root = path.resolve(dir);
  const filePath = path.resolve(root, signalId, fileName);
  const rel = path.relative(root, filePath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  try {
    const realRoot = fs.realpathSync(root);
    const realFile = fs.realpathSync(filePath);
    const realRel = path.relative(realRoot, realFile);
    if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) return null;
    if (!fs.statSync(realFile).isFile()) return null;
    return realFile;
  } catch {
    return null;
  }
}

const LYRIA_MODELS: LyriaModel[] = ['lyria-3-clip-preview', 'lyria-3.5'];
const SFX_PRESETS = SfxPresetSchema.options;

const clampNum = (v: unknown, min: number, max: number): number | undefined => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  return Math.min(max, Math.max(min, v));
};

function uniqueFile(dir: string, prefix: string, ext: string): string {
  const stamp = Date.now().toString(36);
  for (let i = 0; ; i++) {
    const name = `${prefix}-${stamp}${i ? `-${i}` : ''}.${ext}`;
    if (!fs.existsSync(path.join(dir, name))) return name;
  }
}

/** Error text safe to show the model: no secrets, no server paths, no command line. */
function cleanError(err: unknown, ctx: ToolContext, extraSecrets: Array<string | null>, dir: string): string {
  const e = err as { stderr?: unknown; message?: unknown };
  const stderr = typeof e?.stderr === 'string' ? e.stderr.trim() : '';
  let msg = stderr || (err instanceof Error ? err.message : String(err));
  msg = redactSecrets(msg, [...ctx.vault.getAllKnownSecrets(), ...extraSecrets]);
  msg = msg.split(path.resolve(dir)).join('<chat-audio>');
  return msg.slice(0, 500);
}

const NO_KEY_MESSAGE =
  'BGM not generated: no Gemini API key is set for Lyria. Ask the user to add a Google AI Studio key in Settings → Media & Audio (or add a Google Gemini provider in Settings → LLM Providers). Procedural SFX (generate_sfx) still works without a key.';

export function buildChatAudioTools(deps: ChatAudioDeps): ToolHandler[] {
  // Built once per chat turn, so this counter is the per-turn budget.
  let used = 0;

  const limitHit = (): ToolOutcome | null =>
    used >= MAX_AUDIO_GENERATIONS_PER_TURN
      ? {
          observation: `Not generated: at most ${MAX_AUDIO_GENERATIONS_PER_TURN} audio generations per message. Tell the user what was made and ask them to send another message for more.`,
          isError: true,
        }
      : null;

  const outDirFor = (signalId: string): string | null => {
    if (!SAFE_ID.test(signalId)) return null;
    const out = path.join(path.resolve(deps.dir), signalId);
    fs.mkdirSync(out, { recursive: true });
    return out;
  };

  /**
   * Tool runs are one row per (session, step), so each new generation overwrites the step. Earlier
   * files of this chat are carried along in `files` so their players stay in the chat.
   */
  function previousFiles(ctx: ToolContext, outDir: string): ChatAudioFileRef[] {
    const prev = ctx.db.listToolRuns(ctx.signalId).find((r) => r.stepName === 'audio_generate');
    if (!prev?.outputJson) return [];
    try {
      const parsed = JSON.parse(prev.outputJson) as { files?: unknown };
      if (!Array.isArray(parsed.files)) return [];
      return parsed.files
        .filter(
          (f): f is ChatAudioFileRef =>
            !!f &&
            typeof f === 'object' &&
            ((f as ChatAudioFileRef).kind === 'bgm' || (f as ChatAudioFileRef).kind === 'sfx') &&
            typeof (f as ChatAudioFileRef).fileName === 'string' &&
            CHAT_AUDIO_FILE_RE.test((f as ChatAudioFileRef).fileName) &&
            fs.existsSync(path.join(outDir, (f as ChatAudioFileRef).fileName))
        )
        .map((f) => ({ kind: f.kind, fileName: f.fileName, url: chatAudioUrl(ctx.signalId, f.fileName) }));
    } catch {
      return [];
    }
  }

  async function produce(
    ctx: ToolContext,
    kind: 'bgm' | 'sfx',
    inputObj: Record<string, unknown>,
    fileName: string,
    outDir: string,
    run: (outPath: string) => Promise<Record<string, unknown>>,
    extraSecrets: Array<string | null>
  ): Promise<ToolOutcome> {
    used++;
    const started = Date.now();
    const earlier = previousFiles(ctx, outDir);
    const keep = earlier.length ? { files: earlier } : undefined;
    ctx.recordToolStep({
      signalId: ctx.signalId,
      stepName: 'audio_generate',
      status: 'running',
      inputObj,
      outputObj: keep,
    });
    const outPath = path.join(outDir, fileName);
    try {
      const result = await run(outPath);
      if (!fs.existsSync(outPath)) throw new Error('the generator finished without writing an audio file');
      const bytes = fs.statSync(outPath).size;
      const durationSec = typeof result.durationSec === 'number' ? result.durationSec : inputObj.durationSec;
      const url = chatAudioUrl(ctx.signalId, fileName);
      const outputObj = {
        kind,
        fileName,
        url,
        bytes,
        ...(kind === 'bgm' ? { model: result.model ?? inputObj.model } : { preset: inputObj.preset }),
        ...(durationSec !== undefined ? { durationSec } : {}),
        files: [...earlier, { kind, fileName, url }].slice(-MAX_LISTED_FILES),
      };
      ctx.recordToolStep({
        signalId: ctx.signalId,
        stepName: 'audio_generate',
        status: 'success',
        inputObj,
        outputObj,
        durationMs: Date.now() - started,
      });
      const label = kind === 'bgm' ? 'BGM' : `SFX "${String(inputObj.preset)}"`;
      return {
        observation: `${label} generated: ${fileName} (${Math.max(1, Math.round(bytes / 1024))} KB${
          durationSec !== undefined ? `, ~${durationSec}s` : ''
        }). The chat already shows an audio player and a Download button for it under the "Generate Audio" step. Tell the user it is ready in one or two short sentences; do not paste paths or a Lyria prompt to copy into Clipper.`,
      };
    } catch (err) {
      fs.rmSync(outPath, { force: true });
      const msg = cleanError(err, ctx, extraSecrets, deps.dir);
      ctx.recordToolStep({
        signalId: ctx.signalId,
        stepName: 'audio_generate',
        status: 'error',
        inputObj,
        outputObj: keep,
        errorMessage: msg,
        durationMs: Date.now() - started,
      });
      return { observation: `${kind === 'bgm' ? 'BGM' : 'SFX'} generation failed: ${msg}`, isError: true };
    }
  }

  const generateBgm: ToolHandler = {
    spec: {
      name: 'generate_bgm',
      description:
        "Generate background music (BGM) right now with Google Lyria using the user's own Gemini key (uses their quota). Saves an MP3 in Axon's media folder and shows an audio player + download button in this chat. Use it whenever the user asks for music/BGM/a beat/a backsound (e.g. \"generate bgm lofi\").",
      inputSchema: {
        type: 'object',
        properties: {
          prompt: {
            type: 'string',
            description: 'English music prompt: genre, mood, tempo/BPM, instruments, "instrumental, no vocals" unless the user wants vocals',
          },
          durationSec: { type: 'number', description: 'Optional trim length in seconds (5-180)' },
          model: {
            type: 'string',
            enum: LYRIA_MODELS,
            description: 'lyria-3-clip-preview (default, ~30s loop/bed) or lyria-3.5 (full song)',
          },
          targetLufs: { type: 'number', description: 'Loudness target, -30 to -6 (default -18 for a music bed)' },
        },
        required: ['prompt'],
      },
    },
    textExample:
      '{"toolCall":{"name":"generate_bgm","prompt":"chill lofi hip hop, 80 BPM, warm Rhodes, vinyl crackle, soft drums, instrumental, no vocals","durationSec":30}}',
    async run(args, ctx) {
      const prompt = String(args.prompt ?? '').trim().slice(0, 1000);
      if (!prompt) return { observation: 'Not generated: prompt is empty.', isError: true };
      const limited = limitHit();
      if (limited) return limited;
      if (ctx.abortSignal.aborted) return { observation: 'Stopped before generating.', isError: true };

      const key = resolveGeminiAudioKey(ctx.db, ctx.vault);
      if (!key) return { observation: NO_KEY_MESSAGE, isError: true };

      const outDir = outDirFor(ctx.signalId);
      if (!outDir) return { observation: 'Not generated: this chat has no valid id.', isError: true };

      const model = LYRIA_MODELS.includes(args.model as LyriaModel)
        ? (args.model as LyriaModel)
        : 'lyria-3-clip-preview';
      const durationSec = clampNum(args.durationSec, 5, 180);
      const targetLufs = clampNum(args.targetLufs, -30, -6) ?? -18;
      const inputObj = { prompt, model, targetLufs, ...(durationSec !== undefined ? { durationSec } : {}) };
      const ffmpegPath = ctx.db.getMediaSettings().ffmpegPath;
      return produce(
        ctx,
        'bgm',
        inputObj,
        uniqueFile(outDir, 'bgm', 'mp3'),
        outDir,
        (outPath) => deps.bridge.generateBgm({ prompt, model, outPath, durationSec, targetLufs, ffmpegPath }, key),
        [key]
      );
    },
  };

  const generateSfx: ToolHandler = {
    spec: {
      name: 'generate_sfx',
      description:
        'Generate a sound effect right now with Axon\'s free local synthesizer (no API key). Saves a WAV in Axon\'s media folder and shows an audio player + download button in this chat.',
      inputSchema: {
        type: 'object',
        properties: {
          preset: { type: 'string', enum: SFX_PRESETS, description: 'Sound type' },
          durationSec: { type: 'number', description: 'Optional length in seconds (0.05-10)' },
        },
        required: ['preset'],
      },
    },
    textExample: '{"toolCall":{"name":"generate_sfx","preset":"whoosh","durationSec":0.8}}',
    async run(args, ctx) {
      const preset = String(args.preset ?? '') as SfxPreset;
      if (!SFX_PRESETS.includes(preset)) {
        return { observation: `Not generated: preset must be one of ${SFX_PRESETS.join(', ')}.`, isError: true };
      }
      const limited = limitHit();
      if (limited) return limited;
      if (ctx.abortSignal.aborted) return { observation: 'Stopped before generating.', isError: true };

      const outDir = outDirFor(ctx.signalId);
      if (!outDir) return { observation: 'Not generated: this chat has no valid id.', isError: true };

      const durationSec = clampNum(args.durationSec, 0.05, 10);
      const inputObj = { preset, ...(durationSec !== undefined ? { durationSec } : {}) };
      const ffmpegPath = ctx.db.getMediaSettings().ffmpegPath;
      return produce(
        ctx,
        'sfx',
        inputObj,
        uniqueFile(outDir, `sfx-${preset}`, 'wav'),
        outDir,
        (outPath) => deps.bridge.generateSfx({ preset, outPath, durationSec, ffmpegPath }),
        []
      );
    },
  };

  return [generateBgm, generateSfx];
}
