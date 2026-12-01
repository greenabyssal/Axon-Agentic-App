import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ClipAudioPlanSchema,
  ClipCutSchema,
  ClipRectSchema,
  type ClipRect,
  ClipStyleSchema,
  type ClipCut,
  type CaptionOptions,
  type ClipPacing,
  type ClipAudioPlan,
  type ClipStyle,
  type MixClipAudioInput,
  type SignalRecord,
  type ToolRunRecord,
  type ToolStepName,
  type ToolStepStatus,
  type TranscriptSegment,
  type VideoClipCandidate,
  type VideoJobInput,
  type VideoJobSnapshot,
} from '@agentapp/shared';
import type { AppDatabase } from '../storage/db.js';
import { redactSecrets, type SecretVault } from '../storage/vault.js';
import type { WsHub } from '../ws/hub.js';
import type { SkillsManager } from '../skills/manager.js';
import { streamCompletion } from '../llm/client.js';
import { adviseOnError, collectCapabilitySnapshot } from '../pipeline/capabilityAdvisor.js';
import { formatMemoriesForPrompt } from '../pipeline/memory.js';
import { AudioGeneratorBridge, resolveGeminiAudioKey } from './audioGenerator.js';
import { MediaRunner } from './runner.js';
import {
  buildCaptionRender,
  type CaptionEmojiCue,
  formatTranscriptForLlm,
  lastSentenceEndWithin,
  parsePlainTranscript,
  parseSubtitles,
  remapSegmentsToCuts,
  segmentsToSrt,
} from './subtitles.js';
import { styledCanvas, type StyledRenderSpec } from './runner.js';
import { captionFontsDir } from './emojiAssets.js';
import { describePlan, needsMultiCutRender, planClipEdit } from './editPlan.js';
import { analyzeReferenceStyle, type ReferenceStyleReport } from './styleAnalyzer.js';
import { detectFacecam, type FacecamGuess } from './facecamDetect.js';
import { transcribeAudioWithStt } from './stt.js';
import { resolveSignalLanguage, uiText } from '../pipeline/replyLanguage.js';

/** Video id of a youtube.com / youtu.be URL (watch, shorts, live, embed), or null. */
function youtubeVideoIdOf(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if (/youtu\.be$/i.test(u.hostname)) return u.pathname.split('/')[1] || null;
    return u.searchParams.get('v') ?? /^\/(?:shorts|live|embed)\/([^/?#]+)/.exec(u.pathname)?.[1] ?? null;
  } catch {
    return null;
  }
}

const VIDEO_EXTS = new Set(['.mp4', '.mov', '.mkv', '.webm', '.m4v', '.avi']);

/**
 * Pulls every complete top-level `{...}` object out of a JSON array, even when the array
 * itself was cut off mid-way (model hit its token limit). Incomplete trailing objects are
 * dropped instead of failing the whole parse.
 */
export function salvageJsonArrayObjects(text: string): unknown[] {
  const startIdx = text.indexOf('[');
  if (startIdx === -1) return [];
  const out: unknown[] = [];
  let depth = 0;
  let objStart = -1;
  let inString = false;
  let escaped = false;
  for (let i = startIdx + 1; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      if (depth === 0) objStart = i;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0 && objStart !== -1) {
        try {
          out.push(JSON.parse(text.slice(objStart, i + 1)));
        } catch {
          // Skip malformed object
        }
        objStart = -1;
      }
    } else if (ch === ']' && depth === 0) {
      break;
    }
  }
  return out;
}

/** Mix options: the UI's MixClipAudioInput plus the user's own audio files (chat tool only). */
export type MixClipAudioOptions = Partial<MixClipAudioInput> & {
  /** Local music file used as BGM instead of Lyria (looped/cut to the clip, faded, ducked). */
  bgmFile?: string;
  /** Start the BGM file at this second, e.g. to skip a song intro. */
  bgmStartSec?: number;
  /** Local sound files placed at seconds relative to the clip start. */
  sfxFiles?: Array<{ file: string; atSec: number; volumeDb?: number }>;
};

export interface ClipParseOptions {
  minClipSec?: number;
  maxClipSec?: number;
  maxClips?: number;
  /** Transcript, so a clip cut to maxClipSec ends on the last full sentence instead of mid-word. */
  segments?: TranscriptSegment[];
}

export function parseClipsFromLlm(
  text: string,
  durationSec: number | null,
  opts: ClipParseOptions = {}
): VideoClipCandidate[] {
  let items: unknown[] = [];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const arrMatch = /\[\s*\{[\s\S]*?\}\s*\]/.exec(text);
  const candidate = fenced?.[1]?.trim() ?? arrMatch?.[0] ?? null;
  if (candidate) {
    try {
      const parsed = JSON.parse(candidate);
      if (Array.isArray(parsed)) items = parsed;
    } catch {
      // Fall through to salvage
    }
  }
  if (items.length === 0) {
    items = salvageJsonArrayObjects(text);
  }

  const hasDuration = Boolean(durationSec && durationSec > 0);
  const maxSec = opts.maxClipSec && opts.maxClipSec > 0 ? opts.maxClipSec : null;
  const minSec = opts.minClipSec && opts.minClipSec > 0 ? opts.minClipSec : null;

  const clips: VideoClipCandidate[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const startSec = Number(obj.startSec ?? obj.start);
    let endSec = Number(obj.endSec ?? obj.end);
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0) continue;
    if (hasDuration && startSec >= durationSec!) continue;

    // Enforce the user's clip length window
    if (maxSec && endSec - startSec > maxSec) {
      const sentenceEnd = opts.segments
        ? lastSentenceEndWithin(opts.segments, startSec + (minSec ?? maxSec / 2), startSec + maxSec)
        : null;
      endSec = sentenceEnd ?? startSec + maxSec;
    }
    if (minSec && endSec - startSec < minSec) endSec = startSec + minSec;
    if (hasDuration) endSec = Math.min(endSec, durationSec!);
    if (endSec <= startSec) continue;
    // Still too short after extending (clip starts near the end of the video)
    if (minSec && endSec - startSec < Math.min(minSec, hasDuration ? durationSec! : minSec) * 0.5) {
      continue;
    }

    const parsedAudio =
      obj.audioPlan && typeof obj.audioPlan === 'object'
        ? ClipAudioPlanSchema.safeParse(obj.audioPlan)
        : null;
    const audioPlan: ClipAudioPlan | null = parsedAudio?.success ? parsedAudio.data : null;

    const scoreRaw = Number(obj.score ?? 80);
    clips.push({
      id: crypto.randomUUID(),
      title: String(obj.title || `Clip ${clips.length + 1}`).slice(0, 100),
      hookReason: String(obj.hookReason || obj.reason || 'Strong segment').slice(0, 300),
      startSec: Number(startSec.toFixed(2)),
      endSec: Number(endSec.toFixed(2)),
      score: Number.isFinite(scoreRaw) ? Math.min(100, Math.max(0, Math.round(scoreRaw))) : 80,
      status: 'suggested',
      outputFilename: null,
      errorMessage: null,
      audioPlan,
      audioMixed: false,
    });
  }

  const sorted = clips.sort((a, b) => b.score - a.score);
  return opts.maxClips && opts.maxClips > 0 ? sorted.slice(0, opts.maxClips) : sorted;
}

export class VideoClipOrchestrator {
  private readonly db: AppDatabase;
  private readonly vault: SecretVault;
  private readonly wsHub: WsHub;
  private readonly skillsManager: SkillsManager;
  private readonly runner: MediaRunner;
  private readonly audioBridge: AudioGeneratorBridge;
  private readonly mediaDir: string;
  private readonly fetchImpl?: typeof fetch;
  private readonly activeAborts = new Map<string, AbortController>();
  private readonly busyClips = new Set<string>();

  constructor(deps: {
    db: AppDatabase;
    vault: SecretVault;
    wsHub: WsHub;
    skillsManager: SkillsManager;
    runner: MediaRunner;
    audioBridge?: AudioGeneratorBridge;
    mediaDir: string;
    fetchImpl?: typeof fetch;
  }) {
    this.db = deps.db;
    this.vault = deps.vault;
    this.wsHub = deps.wsHub;
    this.skillsManager = deps.skillsManager;
    this.runner = deps.runner;
    this.audioBridge = deps.audioBridge ?? new AudioGeneratorBridge();
    this.mediaDir = path.resolve(deps.mediaDir);
    this.fetchImpl = deps.fetchImpl;
    fs.mkdirSync(path.join(this.mediaDir, 'uploads'), { recursive: true });
    fs.mkdirSync(path.join(this.mediaDir, 'jobs'), { recursive: true });
    fs.mkdirSync(path.join(this.mediaDir, 'clips'), { recursive: true });
  }

  abortJob(signalId: string): boolean {
    const ctrl = this.activeAborts.get(signalId);
    if (!ctrl) return false;
    ctrl.abort();
    return true;
  }

  getMediaDir(): string {
    return this.mediaDir;
  }

  /** Measures the editing style of a reference video (layout, cut rhythm, flashes, blur transitions). */
  async analyzeReference(filePath: string): Promise<ReferenceStyleReport> {
    if (!fs.existsSync(filePath)) throw new Error(`File not found: ${filePath}`);
    const cfg = this.db.getMediaSettings();
    return analyzeReferenceStyle(this.runner, { ffmpegPath: cfg.ffmpegPath, ffprobePath: cfg.ffprobePath }, filePath);
  }

  /**
   * Downloads a YouTube video (e.g. a reference Short) into media/downloads/<videoId>, reusing an
   * earlier download, and measures it. Scene cuts are only measured for videos up to 3 minutes.
   */
  async downloadReference(url: string): Promise<{
    filePath: string;
    title: string;
    durationSec: number | null;
    width: number | null;
    height: number | null;
    sizeBytes: number;
    subtitleFile: string | null;
    sceneCuts: number[] | null;
  }> {
    const id = (youtubeVideoIdOf(url) ?? crypto.randomUUID().slice(0, 8)).replace(/[^\w-]/g, '_');
    const workDir = path.join(this.mediaDir, 'downloads', id);
    fs.mkdirSync(workDir, { recursive: true });
    const cfg = this.db.getMediaSettings();
    const info = await this.runner.fetchYoutubeInfoAndSubs(cfg.ytDlpPath, url, workDir);
    const existing = fs.readdirSync(workDir).find((f) => /^source\.(mp4|mkv|webm|mov)$/i.test(f));
    const filePath = existing
      ? path.join(workDir, existing)
      : await this.runner.downloadYoutubeVideo(cfg.ytDlpPath, url, workDir);
    const probe = await this.runner.probeVideo(cfg.ffprobePath, filePath);
    const durationSec = probe.durationSec ?? info.durationSec;
    const sceneCuts =
      durationSec !== null && durationSec <= 180
        ? await this.runner.detectSceneCuts(cfg.ffmpegPath, filePath).catch(() => [])
        : null;
    return {
      filePath,
      title: info.title,
      durationSec,
      width: probe.width,
      height: probe.height,
      sizeBytes: fs.statSync(filePath).size,
      subtitleFile: info.subtitleFile,
      sceneCuts,
    };
  }

  /** Folder that holds the rendered MP4s of one job. */
  getClipsDir(signalId: string): string {
    return path.join(this.mediaDir, 'clips', signalId);
  }

  /** True while a render or audio mix is running for this clip (UI button or chat tool). */
  isClipBusy(signalId: string, clipId: string): boolean {
    return this.busyClips.has(`${signalId}:${clipId}`);
  }

  private acquireClip(signalId: string, clipId: string): () => void {
    const key = `${signalId}:${clipId}`;
    if (this.busyClips.has(key)) {
      throw new Error('This clip is already rendering or mixing. Wait for it to finish, then try again.');
    }
    this.busyClips.add(key);
    return () => this.busyClips.delete(key);
  }

  /**
   * Re-reads the job from the DB before writing, so a long render never overwrites clip edits
   * (or other renders) that landed while it was running. Clips removed meanwhile stay removed.
   */
  private patchClip(
    signalId: string,
    clipId: string | null,
    patch: Partial<VideoClipCandidate>,
    jobPatch: Partial<VideoJobSnapshot> = {}
  ): SignalRecord | null {
    const current = this.db.getSignal(signalId);
    if (!current?.videoJob) return null;
    const clips = clipId
      ? current.videoJob.clips.map((c) => (c.id === clipId ? { ...c, ...patch } : c))
      : current.videoJob.clips;
    const updated = this.db.updateSignal(signalId, {
      videoJob: { ...current.videoJob, ...jobPatch, clips },
    });
    if (updated) this.wsHub.broadcast({ type: 'signal:updated', payload: { signal: updated } });
    return updated;
  }

  private recordToolStep(input: {
    signalId: string;
    stepName: ToolStepName;
    status: ToolStepStatus;
    inputObj?: unknown;
    outputObj?: unknown;
    errorMessage?: string | null;
    durationMs?: number | null;
  }): ToolRunRecord {
    const toolRun = this.db.upsertToolRun({
      signalId: input.signalId,
      stepName: input.stepName,
      status: input.status,
      inputJson: input.inputObj !== undefined ? JSON.stringify(input.inputObj) : null,
      outputJson: input.outputObj !== undefined ? JSON.stringify(input.outputObj) : null,
      errorMessage: input.errorMessage ?? null,
      durationMs: input.durationMs ?? null,
    });
    this.wsHub.broadcast({ type: 'tool:step', payload: { toolRun } });
    return toolRun;
  }

  private resolveLocalSource(input: VideoJobInput): string {
    if (input.sourceType === 'upload') {
      const uploadsDir = path.join(this.mediaDir, 'uploads');
      const resolved = path.resolve(uploadsDir, path.basename(input.sourceInput));
      if (!fs.existsSync(resolved)) {
        throw new Error('Uploaded video file not found');
      }
      if (!VIDEO_EXTS.has(path.extname(resolved).toLowerCase())) {
        throw new Error('Unsupported uploaded video format');
      }
      return resolved;
    }

    const resolved = path.resolve(input.sourceInput);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Local video file not found: ${resolved}`);
    }
    if (!VIDEO_EXTS.has(path.extname(resolved).toLowerCase())) {
      throw new Error(
        `Unsupported video file extension. Supported: ${[...VIDEO_EXTS].join(', ')}`
      );
    }
    return resolved;
  }

  async startVideoJob(
    input: VideoJobInput,
    opts: {
      /** General Chat session that asked for this job (shown there as a linked card). */
      sourceChatId?: string;
      /** Called once the job's own session exists, before the long pipeline runs. */
      onCreated?: (signal: SignalRecord) => void;
    } = {}
  ): Promise<SignalRecord> {
    const profile = this.db.getActiveProfile();
    if (!profile) {
      throw new Error('Configure and activate an LLM profile in Settings first');
    }

    let sourceVideoPath: string | null = null;
    if (input.sourceType !== 'youtube') {
      sourceVideoPath = this.resolveLocalSource(input);
    } else {
      // Validate URL early before creating signal
      const u = new URL(input.sourceInput);
      if (u.protocol !== 'https:' || !/(?:^|\.)(youtube\.com|youtu\.be)$/i.test(u.hostname)) {
        throw new Error('Only HTTPS youtube.com / youtu.be URLs are supported');
      }
    }

    const initialTitle =
      input.title ||
      (input.sourceType === 'youtube'
        ? 'YouTube Clip Job'
        : path.basename(input.sourceInput));

    const initialJob: VideoJobSnapshot = {
      sourceType: input.sourceType,
      sourceInput: input.sourceInput,
      sourceVideoPath,
      durationSec: null,
      width: null,
      height: null,
      aspectRatio: input.aspectRatio,
      burnSubtitles: input.burnSubtitles,
      targetClipCount: input.targetClipCount,
      minClipSec: input.minClipSec,
      maxClipSec: input.maxClipSec,
      transcriptSource: 'none',
      transcriptSegments: [],
      clips: [],
      customPrompt: input.customPrompt?.trim() || null,
      sourceChatId: opts.sourceChatId ?? null,
    };

    let signal = this.db.createSignal({
      agentType: 'video_clip',
      title: initialTitle,
      sourceType: 'video',
      sourceChannelId: null,
      sourceChannelName: input.sourceType === 'youtube' ? 'YouTube' : 'Local Video',
      sourceMessageId: null,
      rawText: input.sourceInput,
      extractedAddress: `video:${crypto.randomUUID().slice(0, 8)}`,
      chainHint: input.aspectRatio,
      status: 'analyzing',
      verdict: 'NEUTRAL',
      videoJob: initialJob,
    });
    this.wsHub.broadcast({ type: 'signal:created', payload: { signal } });
    opts.onCreated?.(signal);

    const mediaCfg = this.db.getMediaSettings();
    const jobWorkDir = path.join(this.mediaDir, 'jobs', signal.id);
    fs.mkdirSync(jobWorkDir, { recursive: true });

    let currentJob = initialJob;
    let subtitleFile: string | null = null;
    // The user's language: the job brief or the General Chat this job was started from.
    const jobLang = resolveSignalLanguage(this.db, signal.id);

    try {
      // 1. Ingest / Probe
      const ingestStep: ToolStepName =
        input.sourceType === 'youtube' ? 'yt_ingest' : 'local_probe';
      const t0 = Date.now();
      this.recordToolStep({
        signalId: signal.id,
        stepName: ingestStep,
        status: 'running',
        inputObj: { sourceType: input.sourceType, source: path.basename(input.sourceInput) },
      });

      if (input.sourceType === 'youtube') {
        const ytInfo = await this.runner.fetchYoutubeInfoAndSubs(
          mediaCfg.ytDlpPath,
          input.sourceInput,
          jobWorkDir
        );
        subtitleFile = ytInfo.subtitleFile;
        currentJob = {
          ...currentJob,
          durationSec: ytInfo.durationSec,
        };
        signal = this.db.updateSignal(signal.id, {
          title: input.title || ytInfo.title,
          videoJob: currentJob,
        })!;
        this.recordToolStep({
          signalId: signal.id,
          stepName: ingestStep,
          status: 'success',
          inputObj: { url: input.sourceInput },
          outputObj: {
            title: ytInfo.title,
            durationSec: ytInfo.durationSec,
            hasSubtitles: Boolean(subtitleFile),
          },
          durationMs: Date.now() - t0,
        });
      } else {
        const probe = await this.runner.probeVideo(mediaCfg.ffprobePath, sourceVideoPath!);
        currentJob = {
          ...currentJob,
          durationSec: probe.durationSec,
          width: probe.width,
          height: probe.height,
        };
        signal = this.db.updateSignal(signal.id, { videoJob: currentJob })!;
        this.recordToolStep({
          signalId: signal.id,
          stepName: ingestStep,
          status: 'success',
          inputObj: { file: path.basename(sourceVideoPath!) },
          outputObj: probe,
          durationMs: Date.now() - t0,
        });
      }
      this.wsHub.broadcast({ type: 'signal:updated', payload: { signal } });

      // 2. Transcript extraction
      let segments: TranscriptSegment[] = [];
      let transcriptSource: VideoJobSnapshot['transcriptSource'] = 'none';

      if (input.manualTranscript?.trim()) {
        const t1 = Date.now();
        segments = parsePlainTranscript(
          input.manualTranscript,
          currentJob.durationSec ?? 120
        );
        transcriptSource = 'manual_transcript';
        this.recordToolStep({
          signalId: signal.id,
          stepName: 'subtitle_extract',
          status: 'success',
          outputObj: { source: 'manual_transcript', segments: segments.length },
          durationMs: Date.now() - t1,
        });
      } else if (subtitleFile && fs.existsSync(subtitleFile)) {
        const t1 = Date.now();
        segments = parseSubtitles(fs.readFileSync(subtitleFile, 'utf8'));
        transcriptSource = 'youtube_subs';
        this.recordToolStep({
          signalId: signal.id,
          stepName: 'subtitle_extract',
          status: 'success',
          outputObj: { source: 'youtube_subs', segments: segments.length },
          durationMs: Date.now() - t1,
        });
      } else {
        const sttKey = this.vault.getSttKey() ?? '';
        if (!mediaCfg.sttBaseUrl) {
          throw new Error(
            'No subtitles found. Configure a Whisper/STT endpoint in Settings -> Media & STT or paste a transcript.'
          );
        }
        const t1 = Date.now();
        this.recordToolStep({
          signalId: signal.id,
          stepName: 'audio_transcribe',
          status: 'running',
          inputObj: { model: mediaCfg.sttModel },
        });
        if (input.sourceType === 'youtube' && !currentJob.sourceVideoPath) {
          const downloaded = await this.runner.downloadYoutubeVideo(
            mediaCfg.ytDlpPath,
            input.sourceInput,
            jobWorkDir
          );
          const probe = await this.runner.probeVideo(mediaCfg.ffprobePath, downloaded);
          currentJob = {
            ...currentJob,
            sourceVideoPath: downloaded,
            durationSec: probe.durationSec ?? currentJob.durationSec,
            width: probe.width,
            height: probe.height,
          };
        }
        const audioPath = path.join(jobWorkDir, 'audio.mp3');
        await this.runner.extractAudio(
          mediaCfg.ffmpegPath,
          currentJob.sourceVideoPath!,
          audioPath
        );
        segments = await transcribeAudioWithStt({
          audioPath,
          baseUrl: mediaCfg.sttBaseUrl,
          model: mediaCfg.sttModel,
          apiKey: sttKey,
          fetchImpl: this.fetchImpl,
        });
        transcriptSource = 'whisper_stt';
        this.recordToolStep({
          signalId: signal.id,
          stepName: 'audio_transcribe',
          status: 'success',
          inputObj: { model: mediaCfg.sttModel },
          outputObj: { segments: segments.length },
          durationMs: Date.now() - t1,
        });
      }

      if (segments.length === 0) {
        throw new Error('Transcript is empty; cannot detect clip timestamps.');
      }

      currentJob = {
        ...currentJob,
        transcriptSource,
        transcriptSegments: segments,
      };
      signal = this.db.updateSignal(signal.id, { videoJob: currentJob })!;
      this.wsHub.broadcast({ type: 'signal:updated', payload: { signal } });

      // 3. LLM Clip Detection
      const t2 = Date.now();
      this.recordToolStep({
        signalId: signal.id,
        stepName: 'llm_clip_detect',
        status: 'running',
        inputObj: {
          profile: profile.name,
          model: profile.model,
          targetClipCount: input.targetClipCount,
        },
      });

      const assistantMsg = this.db.createChatMessage({
        signalId: signal.id,
        role: 'assistant',
        content: '',
        modelUsed: profile.model,
      });
      this.wsHub.broadcast({ type: 'chat:start', payload: { message: assistantMsg } });

      const controller = new AbortController();
      this.activeAborts.set(signal.id, controller);
      let streamedText = '';

      const memBlock = formatMemoriesForPrompt(this.db.listMemories(15));
      const systemPrompt = this.skillsManager.buildSystemPrompt(
        `${profile.systemPrompt}${memBlock}\n\nYou are also acting as a short-form video editor selecting viral clip timestamps.${
          jobLang
            ? ` Write hookReason and the per-clip notes in ${jobLang.name} (the user's language), whatever language the transcript is in.`
            : ''
        }`,
        { excludeSlugs: new Set(['memecoin-momentum', 'rug-risk-checklist']) }
      );
      const hasAudioSkill = this.skillsManager
        .listSkills()
        .some((s) => s.slug === 'bgm-sfx-generator' && s.enabled);
      const wantsAudioHints =
        hasAudioSkill || /\b(bgm|sfx|sound|music|musik|efek)\b/i.test(currentJob.customPrompt ?? '');
      const audioSchemaLine = wantsAudioHints
        ? `,
    "audioPlan": {
      "bgm": { "model": "lyria-3-clip-preview", "prompt": "Instrumental mood/BPM prompt with no vocals", "targetLufs": -18 },
      "sfx": [{ "preset": "whoosh", "atSec": 0.0, "durationSec": 0.45 }]
    }`
        : '';

      const customGuidance = currentJob.customPrompt
        ? `\nCustom creative brief from user:\n${currentJob.customPrompt}\n`
        : '';
      const userPrompt = `Select the top ${input.targetClipCount} short-form clip segments (each between ${input.minClipSec}s and ${input.maxClipSec}s) from this transcript.
Video title: ${signal.title ?? initialTitle}
Duration: ${currentJob.durationSec ?? 'unknown'} seconds
Aspect ratio target: ${currentJob.aspectRatio}
${customGuidance}
Return a fenced \`\`\`json\`\`\` array FIRST with exact schema:
[
  {
    "title": "Punchy hook title under 60 chars",
    "startSec": 12.5,
    "endSec": 48.0,
    "score": 92,
    "hookReason": "Why this moment grabs attention (max 15 words)"${audioSchemaLine}
  }
]

Rules: every clip MUST be ${input.minClipSec}-${input.maxClipSec}s long and start/end on sentence boundaries. Close the JSON array before writing anything else.
After the JSON block, add one short line per clip (max 15 words) on why it works. No other prose.

Timestamped transcript:
${formatTranscriptForLlm(segments)}`;

      const apiKey = this.vault.getLlmKey(profile.id) ?? '';
      const clipParseOpts: ClipParseOptions = {
        minClipSec: input.minClipSec,
        maxClipSec: input.maxClipSec,
        maxClips: input.targetClipCount,
        segments,
      };
      const streamToUi = (chunk: string) => {
        streamedText += chunk;
        this.wsHub.broadcast({
          type: 'chat:chunk',
          payload: { signalId: signal.id, messageId: assistantMsg.id, chunk },
        });
      };
      try {
        let attempt = await streamCompletion({
          profile,
          apiKey,
          systemPrompt,
          messages: [{ role: 'user', content: userPrompt }],
          signal: controller.signal,
          onChunk: streamToUi,
          fetchImpl: this.fetchImpl,
        });
        let fullText = attempt.fullText;
        let clips = parseClipsFromLlm(fullText, currentJob.durationSec, clipParseOpts);
        let retried = false;

        // Output cut off or unparseable: retry once, JSON only, with more output room
        if (clips.length === 0 && !controller.signal.aborted) {
          retried = true;
          const firstTruncated = attempt.truncated;
          const retryMaxTokens = Math.min(32768, Math.max(profile.maxTokens, 4096));
          streamToUi(uiText('clipRetrying', jobLang));
          attempt = await streamCompletion({
            profile: { ...profile, maxTokens: retryMaxTokens },
            apiKey,
            systemPrompt,
            messages: [
              {
                role: 'user',
                content: `${userPrompt}\n\nIMPORTANT: Reply with ONLY the fenced json array. No summary, no other text.`,
              },
            ],
            signal: controller.signal,
            onChunk: streamToUi,
            fetchImpl: this.fetchImpl,
          });
          fullText = attempt.fullText;
          clips = parseClipsFromLlm(fullText, currentJob.durationSec, clipParseOpts);
          if (clips.length === 0) {
            this.db.updateChatMessageContent(assistantMsg.id, streamedText);
            this.wsHub.broadcast({
              type: 'chat:done',
              payload: { signalId: signal.id, messageId: assistantMsg.id, content: streamedText },
            });
            const truncated = firstTruncated || attempt.truncated;
            throw new Error(
              truncated
                ? uiText('clipOutOfTokens', jobLang, {
                    model: profile.model,
                    maxTokens: profile.maxTokens,
                    retryMaxTokens,
                    suggested: Math.min(32768, retryMaxTokens * 2),
                  })
                : uiText('clipInvalidJson', jobLang, { model: profile.model })
            );
          }
        }

        currentJob = { ...currentJob, clips };
        this.db.updateChatMessageContent(assistantMsg.id, fullText);
        this.recordToolStep({
          signalId: signal.id,
          stepName: 'llm_clip_detect',
          status: 'success',
          outputObj: { clipsFound: clips.length, retried, finishReason: attempt.finishReason },
          durationMs: Date.now() - t2,
        });

        signal = this.db.updateSignal(signal.id, {
          status: 'completed',
          verdict: clips.length > 0 ? 'BULLISH' : 'NEUTRAL',
          videoJob: currentJob,
        })!;
        this.wsHub.broadcast({
          type: 'chat:done',
          payload: { signalId: signal.id, messageId: assistantMsg.id, content: fullText },
        });
        this.wsHub.broadcast({ type: 'signal:updated', payload: { signal } });
        return signal;
      } catch (err) {
        if (controller.signal.aborted) {
          const partial = streamedText.trim()
            ? `${streamedText}\n\n_[Stopped by user]_`
            : '_[Stopped by user]_';
          const clips = parseClipsFromLlm(streamedText, currentJob.durationSec, clipParseOpts);
          currentJob = { ...currentJob, clips };
          this.db.updateChatMessageContent(assistantMsg.id, partial);
          this.recordToolStep({
            signalId: signal.id,
            stepName: 'llm_clip_detect',
            status: 'skipped',
            outputObj: { reason: 'Stopped by user', clipsFound: clips.length },
            durationMs: Date.now() - t2,
          });
          signal = this.db.updateSignal(signal.id, {
            status: clips.length > 0 ? 'completed' : 'pending',
            videoJob: currentJob,
          })!;
          this.wsHub.broadcast({
            type: 'chat:done',
            payload: { signalId: signal.id, messageId: assistantMsg.id, content: partial },
          });
          this.wsHub.broadcast({ type: 'signal:updated', payload: { signal } });
          return signal;
        }
        throw err;
      } finally {
        if (this.activeAborts.get(signal.id) === controller) {
          this.activeAborts.delete(signal.id);
        }
      }
    } catch (err) {
      const rawSafe = redactSecrets(
        err instanceof Error ? err.message : String(err),
        this.vault.getAllKnownSecrets()
      );
      const cap = await collectCapabilitySnapshot({
        db: this.db,
        vault: this.vault,
        skillsManager: this.skillsManager,
        runner: this.runner,
      }).catch(() => undefined);
      const advised = adviseOnError(rawSafe, cap, jobLang);

      this.recordToolStep({
        signalId: signal.id,
        stepName: 'llm_clip_detect',
        status: 'error',
        errorMessage: advised,
      });

      const adviceMsg = this.db.createChatMessage({
        signalId: signal.id,
        role: 'assistant',
        content: uiText('clipJobStopped', jobLang, { advice: advised }),
        modelUsed: profile.model,
      });
      this.wsHub.broadcast({ type: 'chat:start', payload: { message: adviceMsg } });
      this.wsHub.broadcast({
        type: 'chat:done',
        payload: { signalId: signal.id, messageId: adviceMsg.id, content: adviceMsg.content },
      });

      signal = this.db.updateSignal(signal.id, {
        status: 'error',
        filterReason: advised,
      })!;
      this.wsHub.broadcast({ type: 'signal:updated', payload: { signal } });
      return signal;
    }
  }

  /**
   * Downloads a YouTube source on first use, and probes the source size when a styled render
   * needs it. Returns the job fields that changed, or null.
   */
  private async ensureSource(
    job: VideoJobSnapshot,
    workDir: string,
    opts: { needSize?: boolean } = {}
  ): Promise<Partial<VideoJobSnapshot> | null> {
    const mediaCfg = this.db.getMediaSettings();
    let patch: Partial<VideoJobSnapshot> | null = null;
    let sourcePath = job.sourceVideoPath;
    if (!sourcePath) {
      if (job.sourceType !== 'youtube') {
        throw new Error('Source video file is missing');
      }
      sourcePath = await this.runner.downloadYoutubeVideo(mediaCfg.ytDlpPath, job.sourceInput, workDir);
      const probe = await this.runner.probeVideo(mediaCfg.ffprobePath, sourcePath);
      patch = {
        sourceVideoPath: sourcePath,
        durationSec: probe.durationSec ?? job.durationSec,
        width: probe.width,
        height: probe.height,
      };
    } else if (opts.needSize && (!job.width || !job.height)) {
      const probe = await this.runner.probeVideo(mediaCfg.ffprobePath, sourcePath);
      patch = { width: probe.width, height: probe.height };
    }
    const width = patch?.width ?? job.width;
    const height = patch?.height ?? job.height;
    if (opts.needSize && (!width || !height)) {
      throw new Error('Could not read the source video size with ffprobe.');
    }
    return patch;
  }

  private requireJob(signalId: string): SignalRecord & { videoJob: VideoJobSnapshot } {
    const signal = this.db.getSignal(signalId);
    if (!signal || signal.agentType !== 'video_clip' || !signal.videoJob) {
      throw new Error('Video clip job not found');
    }
    return signal as SignalRecord & { videoJob: VideoJobSnapshot };
  }

  /** Re-reads the job, swaps in the new clip list and broadcasts it. */
  private writeClips(signalId: string, clips: VideoClipCandidate[]): SignalRecord {
    const current = this.requireJob(signalId);
    const updated = this.db.updateSignal(signalId, { videoJob: { ...current.videoJob, clips } });
    if (!updated) throw new Error('Video clip job not found');
    this.wsHub.broadcast({ type: 'signal:updated', payload: { signal: updated } });
    return updated;
  }

  private assertNotBusy(signalId: string, clip: VideoClipCandidate) {
    if (this.isClipBusy(signalId, clip.id)) {
      throw new Error(`Clip "${clip.title}" is rendering or mixing right now. Wait for it to finish, then try again.`);
    }
  }

  /** A changed clip no longer matches its MP4: back to "suggested" so the next render redoes it. */
  private static stale(c: VideoClipCandidate): VideoClipCandidate {
    return { ...c, status: 'suggested', outputFilename: null, audioMixed: false, errorMessage: null };
  }

  private checkRange(job: VideoJobSnapshot, startSec: number, endSec: number): { startSec: number; endSec: number } {
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0) {
      throw new Error('startSec/endSec must be numbers >= 0');
    }
    const dur = job.durationSec && job.durationSec > 0 ? job.durationSec : null;
    if (dur !== null && startSec >= dur) {
      throw new Error(`startSec ${startSec}s is past the end of the video (${Math.round(dur)}s).`);
    }
    const end = dur !== null ? Math.min(endSec, dur) : endSec;
    if (end - startSec < 1) throw new Error('A clip must be at least 1 second long (endSec > startSec).');
    if (end - startSec > 600) throw new Error('A clip can be at most 600 seconds long.');
    return { startSec: Number(startSec.toFixed(2)), endSec: Number(end.toFixed(2)) };
  }

  /** Validates the pieces of a multi-piece clip; returns them rounded plus the overall span. */
  private checkCuts(
    job: VideoJobSnapshot,
    cuts: Array<Partial<ClipCut> & { startSec: number; endSec: number }>
  ): { cuts: ClipCut[]; startSec: number; endSec: number } {
    if (cuts.length === 0) throw new Error('cuts needs at least one {startSec, endSec}.');
    if (cuts.length > 40) throw new Error('A clip can have at most 40 pieces.');
    const dur = job.durationSec && job.durationSec > 0 ? job.durationSec : null;
    const out = cuts.map((c, i) => {
      const parsed = ClipCutSchema.safeParse(c);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new Error(`Piece ${i + 1}: invalid ${issue.path.join('.') || 'value'}: ${issue.message}`);
      }
      const p = parsed.data;
      const end = dur !== null ? Math.min(p.endSec, dur) : p.endSec;
      if (dur !== null && p.startSec >= dur) throw new Error(`Piece ${i + 1} starts past the end of the video (${Math.round(dur)}s).`);
      if (end - p.startSec < 0.3) throw new Error(`Piece ${i + 1} must be at least 0.3s long (endSec > startSec).`);
      return { ...p, startSec: Number(p.startSec.toFixed(2)), endSec: Number(end.toFixed(2)) };
    });
    const total = out.reduce((s, c) => s + (c.endSec - c.startSec), 0);
    if (total > 600) throw new Error(`The pieces add up to ${Math.round(total)}s; a clip can be at most 600 seconds long.`);
    return {
      cuts: out,
      startSec: Math.min(...out.map((c) => c.startSec)),
      endSec: Math.max(...out.map((c) => c.endSec)),
    };
  }

  /**
   * Changes a clip's timing and/or title. `cuts` makes it a multi-piece clip (null = back to one
   * range); a plain start/end change also drops the pieces. A timing change drops the old render.
   */
  updateClip(
    signalId: string,
    clipId: string,
    patch: {
      startSec?: number;
      endSec?: number;
      title?: string;
      cuts?: Array<Partial<ClipCut> & { startSec: number; endSec: number }> | null;
    }
  ): { signal: SignalRecord; clip: VideoClipCandidate } {
    const { videoJob: job } = this.requireJob(signalId);
    const clip = job.clips.find((c) => c.id === clipId);
    if (!clip) throw new Error('Clip candidate not found');
    this.assertNotBusy(signalId, clip);
    let range: { startSec: number; endSec: number };
    let cuts: ClipCut[] | null;
    if (patch.cuts && patch.cuts.length > 0) {
      const checked = this.checkCuts(job, patch.cuts);
      range = { startSec: checked.startSec, endSec: checked.endSec };
      cuts = checked.cuts.length > 1 || checked.cuts.some((c) => c.zoom !== null || c.transition !== null) ? checked.cuts : null;
    } else {
      const rangeTouched = patch.startSec !== undefined || patch.endSec !== undefined || patch.cuts === null;
      range = this.checkRange(job, patch.startSec ?? clip.startSec, patch.endSec ?? clip.endSec);
      cuts = rangeTouched ? null : (clip.cuts ?? null);
    }
    const timingChanged =
      range.startSec !== clip.startSec ||
      range.endSec !== clip.endSec ||
      JSON.stringify(cuts ?? null) !== JSON.stringify(clip.cuts ?? null);
    let next: VideoClipCandidate = {
      ...clip,
      ...range,
      cuts,
      title: patch.title?.trim() ? patch.title.trim().slice(0, 100) : clip.title,
    };
    if (timingChanged) next = VideoClipOrchestrator.stale(next);
    const signal = this.writeClips(
      signalId,
      job.clips.map((c) => (c.id === clipId ? next : c))
    );
    return { signal, clip: next };
  }

  /** Adds a clip by hand. It copies the style of the first styled clip, so a set look carries over. */
  addClip(
    signalId: string,
    input: {
      startSec: number;
      endSec: number;
      title?: string;
      hookReason?: string;
      cuts?: Array<Partial<ClipCut> & { startSec: number; endSec: number }> | null;
    }
  ): { signal: SignalRecord; clip: VideoClipCandidate } {
    const { videoJob: job } = this.requireJob(signalId);
    if (job.clips.length >= 20) throw new Error('This job already has 20 clips; remove one first.');
    let range: { startSec: number; endSec: number };
    let cuts: ClipCut[] | null = null;
    if (input.cuts && input.cuts.length > 0) {
      const checked = this.checkCuts(job, input.cuts);
      range = { startSec: checked.startSec, endSec: checked.endSec };
      cuts = checked.cuts;
    } else {
      range = this.checkRange(job, input.startSec, input.endSec);
    }
    const template = job.clips.find((c) => c.style)?.style ?? null;
    const clip: VideoClipCandidate = {
      id: crypto.randomUUID(),
      title: (input.title?.trim() || `Clip ${job.clips.length + 1}`).slice(0, 100),
      hookReason: (input.hookReason?.trim() || 'Added from chat').slice(0, 300),
      ...range,
      score: 75,
      status: 'suggested',
      outputFilename: null,
      errorMessage: null,
      audioPlan: null,
      audioMixed: false,
      style: template ? { ...template, hookTitle: null, hookHighlight: [] } : null,
      cuts,
    };
    const signal = this.writeClips(signalId, [...job.clips, clip]);
    return { signal, clip };
  }

  /** Removes a clip from the list. Its rendered files stay on disk. */
  removeClip(signalId: string, clipId: string): SignalRecord {
    const { videoJob: job } = this.requireJob(signalId);
    const clip = job.clips.find((c) => c.id === clipId);
    if (!clip) throw new Error('Clip candidate not found');
    this.assertNotBusy(signalId, clip);
    return this.writeClips(
      signalId,
      job.clips.filter((c) => c.id !== clipId)
    );
  }

  /**
   * Merges a style patch into the given clips (all clips when clipIds is null). Clips whose look
   * changed are marked for re-render.
   */
  setClipStyle(
    signalId: string,
    clipIds: string[] | null,
    patch: Partial<Omit<ClipStyle, 'pacing' | 'captionOptions'>> & {
      pacing?: Partial<ClipPacing> | null;
      captionOptions?: Partial<CaptionOptions> | null;
    }
  ): { signal: SignalRecord; changed: VideoClipCandidate[] } {
    const { videoJob: job } = this.requireJob(signalId);
    const targets = clipIds ? job.clips.filter((c) => clipIds.includes(c.id)) : job.clips;
    if (targets.length === 0) throw new Error('No clips to style.');
    for (const t of targets) this.assertNotBusy(signalId, t);
    const changed: VideoClipCandidate[] = [];
    const clips = job.clips.map((c) => {
      if (!targets.includes(c)) return c;
      // pacing and captionOptions merge field by field, so "turn on trimSilences" keeps the zoom rhythm already set.
      const merged: Record<string, unknown> = { ...(c.style ?? {}), ...patch };
      if (patch.pacing) merged.pacing = { ...(c.style?.pacing ?? {}), ...patch.pacing };
      if (patch.captionOptions) merged.captionOptions = { ...(c.style?.captionOptions ?? {}), ...patch.captionOptions };
      const parsed = ClipStyleSchema.safeParse(merged);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new Error(`Invalid style ${issue.path.join('.') || 'value'}: ${issue.message}`);
      }
      if (JSON.stringify(parsed.data) === JSON.stringify(c.style ?? null)) return c;
      const next = VideoClipOrchestrator.stale({ ...c, style: parsed.data });
      changed.push(next);
      return next;
    });
    const signal = changed.length > 0 ? this.writeClips(signalId, clips) : this.requireJob(signalId);
    return { signal, changed };
  }

  /** Grabs one source frame with a 10x10 grid and shows it in the clip panel. */
  async extractPreviewFrame(signalId: string, atSec: number): Promise<{ signal: SignalRecord; filePath: string; atSec: number }> {
    const initial = this.requireJob(signalId);
    const jobWorkDir = path.join(this.mediaDir, 'jobs', signalId);
    let job = initial.videoJob;
    const sourcePatch = await this.ensureSource(job, jobWorkDir, { needSize: true });
    if (sourcePatch) job = { ...job, ...sourcePatch };
    const dur = job.durationSec && job.durationSec > 0 ? job.durationSec : null;
    const at = Math.max(0, dur !== null ? Math.min(atSec, Math.max(0, dur - 0.5)) : atSec);
    const filename = `preview-frame.jpg`;
    const filePath = path.join(this.getClipsDir(signalId), filename);
    await this.runner.extractFrameGrid(this.db.getMediaSettings().ffmpegPath, {
      sourceVideoPath: job.sourceVideoPath!,
      atSec: at,
      outPath: filePath,
    });
    const signal =
      this.patchClip(signalId, null, {}, { ...(sourcePatch ?? {}), previewFrame: { filename, atSec: Number(at.toFixed(2)) } }) ??
      initial;
    return { signal, filePath, atSec: at };
  }

  /**
   * Sets the facecam box for every clip (and the facecam split layout), e.g. from a box the user
   * dragged on the preview frame. No model in between, so nothing gets misread.
   */
  setFacecam(signalId: string, rect: ClipRect): { signal: SignalRecord; changed: VideoClipCandidate[] } {
    const parsed = ClipRectSchema.safeParse(rect);
    if (!parsed.success) throw new Error(`Invalid facecam box: ${parsed.error.issues[0]?.message ?? 'bad value'}`);
    const r = parsed.data;
    if (r.x + r.w > 1.001 || r.y + r.h > 1.001) throw new Error('The facecam box must stay inside the frame.');
    const { videoJob: job } = this.requireJob(signalId);
    if (job.clips.length === 0) throw new Error('This job has no clips yet; wait for the clip list first.');
    return this.setClipStyle(signalId, null, { layout: 'split_facecam', facecam: r });
  }

  /**
   * Finds the facecam automatically (persistent overlay frame across moments of the video), saves
   * it on every clip and shows a preview frame with the box so the user can check or redraw it.
   */
  async detectFacecamForJob(
    signalId: string
  ): Promise<{ signal: SignalRecord; guess: FacecamGuess | null; saved: boolean }> {
    const initial = this.requireJob(signalId);
    const jobWorkDir = path.join(this.mediaDir, 'jobs', signalId);
    let job = initial.videoJob;
    const sourcePatch = await this.ensureSource(job, jobWorkDir, { needSize: true });
    if (sourcePatch) {
      job = { ...job, ...sourcePatch };
      this.patchClip(signalId, null, {}, sourcePatch);
    }
    const dur = job.durationSec && job.durationSec > 0 ? job.durationSec : null;
    // Sample inside the clips (the moments that will be cut) when there are any, else the whole video.
    const ranges = job.clips.length > 0 ? job.clips.map((c) => [c.startSec, c.endSec] as const) : [[0, dur ?? 60] as const];
    const total = ranges.reduce((s, [a, b]) => s + Math.max(0, b - a), 0);
    const times: number[] = [];
    for (let i = 0; i < 12; i++) {
      let t = (total * (i + 0.5)) / 12;
      for (const [a, b] of ranges) {
        if (t <= b - a) {
          times.push(a + t);
          break;
        }
        t -= b - a;
      }
    }
    const cfg = this.db.getMediaSettings();
    const guess = await detectFacecam(this.runner, cfg.ffmpegPath, job.sourceVideoPath!, { width: job.width!, height: job.height! }, times);
    let saved = false;
    if (guess && job.clips.length > 0) {
      try {
        this.setFacecam(signalId, guess.rect);
        saved = true;
      } catch {
        saved = false; // a clip is rendering right now; the guess is still returned
      }
    }
    // A frame from inside the first clip, so the box can be checked against the picture.
    const { signal } = await this.extractPreviewFrame(signalId, times[0] ?? 0);
    return { signal, guess, saved };
  }

  getJob(signalId: string): VideoJobSnapshot {
    return this.requireJob(signalId).videoJob;
  }

  getPreviewFramePath(signalId: string): string {
    const { videoJob: job } = this.requireJob(signalId);
    if (!job.previewFrame) throw new Error('No preview frame yet');
    const filePath = path.resolve(this.getClipsDir(signalId), path.basename(job.previewFrame.filename));
    if (!fs.existsSync(filePath)) throw new Error('Preview frame missing on disk');
    return filePath;
  }

  async renderClip(signalId: string, clipId: string): Promise<SignalRecord> {
    const existing = this.db.getSignal(signalId);
    if (!existing || existing.agentType !== 'video_clip' || !existing.videoJob) {
      throw new Error('Video clip job not found');
    }
    if (!existing.videoJob.clips.some((c) => c.id === clipId)) {
      throw new Error('Clip candidate not found');
    }
    const release = this.acquireClip(signalId, clipId);
    try {
      return await this.renderClipLocked(existing, clipId);
    } finally {
      release();
    }
  }

  private async renderClipLocked(initial: SignalRecord, clipId: string): Promise<SignalRecord> {
    const signalId = initial.id;
    let signal = initial;
    let job = initial.videoJob!;
    const clipIdx = job.clips.findIndex((c) => c.id === clipId);

    const mediaCfg = this.db.getMediaSettings();
    const jobWorkDir = path.join(this.mediaDir, 'jobs', signal.id);
    const clipsOutDir = path.join(this.mediaDir, 'clips', signal.id);
    fs.mkdirSync(clipsOutDir, { recursive: true });

    const setClipState = (patch: Partial<VideoClipCandidate>, jobPatch?: Partial<VideoJobSnapshot>) => {
      signal = this.patchClip(signalId, clipId, patch, jobPatch) ?? signal;
    };

    setClipState({ status: 'rendering', errorMessage: null });

    const started = Date.now();
    this.recordToolStep({
      signalId,
      stepName: 'ffmpeg_render',
      status: 'running',
      inputObj: { clip: job.clips[clipIdx].title, aspectRatio: job.aspectRatio },
    });

    try {
      const clip = job.clips[clipIdx];
      // A multi-piece clip without a look of its own still needs the styled (filter graph) path.
      const style = clip.style ?? (clip.cuts && clip.cuts.length > 1 ? ClipStyleSchema.parse({}) : null);
      const sourcePatch = await this.ensureSource(job, jobWorkDir, { needSize: Boolean(style) });
      if (sourcePatch) {
        job = { ...job, ...sourcePatch };
        setClipState({}, sourcePatch);
      }

      if (style) {
        const outputFilename = `${clip.id}.mp4`;
        const outPath = path.join(clipsOutDir, outputFilename);
        fs.rmSync(path.join(clipsOutDir, `${clip.id}.raw.mp4`), { force: true });
        if (style.layout === 'split_facecam' && !style.facecam) {
          throw new Error(
            'Layout split_facecam needs the facecam position. Run detect_facecam, or drag a box around the facecam on the preview frame in the clip panel.'
          );
        }
        const spec: StyledRenderSpec = {
          layout: style.layout,
          aspectRatio: job.aspectRatio,
          sourceWidth: job.width!,
          sourceHeight: job.height!,
          focusX: style.focusX,
          zoom: style.zoom,
          facecam: style.facecam,
        };
        const captionStyle = style.captionStyle ?? (job.burnSubtitles ? 'sentence' : 'off');
        const hookTitle = style.hookTitle?.trim() || null;
        const plan = planClipEdit(clip, style, job.transcriptSegments);
        if (needsMultiCutRender(plan)) {
          let assPath: string | null = null;
          let emojis: CaptionEmojiCue[] = [];
          if (hookTitle || (captionStyle !== 'off' && job.transcriptSegments.length > 0)) {
            const remapped = remapSegmentsToCuts(job.transcriptSegments, plan.cuts);
            assPath = path.join(clipsOutDir, `${clip.id}.ass`);
            const captions = buildCaptionRender({
              segments: remapped.segments,
              clipStartSec: 0,
              clipEndSec: remapped.durationSec,
              captionStyle,
              layout: styledCanvas(spec),
              hookTitle,
              hookHighlight: style.hookHighlight,
              breaksAt: remapped.breaks,
              options: style.captionOptions,
            });
            fs.writeFileSync(assPath, captions.ass, 'utf8');
            emojis = captions.emojis;
          }
          const probe = await this.runner.probeVideo(mediaCfg.ffprobePath, job.sourceVideoPath!);
          await this.runner.renderMultiCutClip(mediaCfg.ffmpegPath, {
            sourceVideoPath: job.sourceVideoPath!,
            outPath,
            spec,
            pieces: plan.cuts,
            assPath,
            fontsDir: captionFontsDir(),
            emojis,
            hasAudio: probe.hasAudio,
          });
          setClipState({ status: 'ready', outputFilename, errorMessage: null, audioMixed: false });
          this.recordToolStep({
            signalId,
            stepName: 'ffmpeg_render',
            status: 'success',
            inputObj: { clip: clip.title },
            outputObj: { outputFilename, layout: style.layout, captionStyle, emojis: emojis.map((e) => e.emoji).join('') || undefined, edit: describePlan(plan) },
            durationMs: Date.now() - started,
          });
          return signal;
        }
        let assPath: string | null = null;
        let emojis: CaptionEmojiCue[] = [];
        if (hookTitle || (captionStyle !== 'off' && job.transcriptSegments.length > 0)) {
          assPath = path.join(clipsOutDir, `${clip.id}.ass`);
          const captions = buildCaptionRender({
            segments: job.transcriptSegments,
            clipStartSec: clip.startSec,
            clipEndSec: clip.endSec,
            captionStyle,
            layout: styledCanvas(spec),
            hookTitle,
            hookHighlight: style.hookHighlight,
            options: style.captionOptions,
          });
          fs.writeFileSync(assPath, captions.ass, 'utf8');
          emojis = captions.emojis;
        }
        await this.runner.renderStyledClip(mediaCfg.ffmpegPath, {
          sourceVideoPath: job.sourceVideoPath!,
          outPath,
          startSec: clip.startSec,
          endSec: clip.endSec,
          spec,
          assPath,
          fontsDir: captionFontsDir(),
          emojis,
        });
        setClipState({ status: 'ready', outputFilename, errorMessage: null, audioMixed: false });
        this.recordToolStep({
          signalId,
          stepName: 'ffmpeg_render',
          status: 'success',
          inputObj: { clip: clip.title },
          outputObj: { outputFilename, layout: style.layout, captionStyle, emojis: emojis.map((e) => e.emoji).join('') || undefined, zoom: style.zoom },
          durationMs: Date.now() - started,
        });
        return signal;
      }

      let srtPath: string | null = null;
      if (job.burnSubtitles && job.transcriptSegments.length > 0) {
        const srtContent = segmentsToSrt(job.transcriptSegments, clip.startSec, clip.endSec);
        if (srtContent.trim()) {
          srtPath = path.join(clipsOutDir, `${clip.id}.srt`);
          fs.writeFileSync(srtPath, srtContent, 'utf8');
        }
      }

      const sourceVideoPath = job.sourceVideoPath;
      if (!sourceVideoPath) {
        throw new Error('Source video file is unavailable');
      }

      const outputFilename = `${clip.id}.mp4`;
      const outPath = path.join(clipsOutDir, outputFilename);
      const rawBackupPath = path.join(clipsOutDir, `${clip.id}.raw.mp4`);
      fs.rmSync(rawBackupPath, { force: true });
      await this.runner.renderClip(mediaCfg.ffmpegPath, {
        sourceVideoPath,
        outPath,
        startSec: clip.startSec,
        endSec: clip.endSec,
        aspectRatio: job.aspectRatio,
        srtPath,
      });

      setClipState({ status: 'ready', outputFilename, errorMessage: null, audioMixed: false });
      this.recordToolStep({
        signalId,
        stepName: 'ffmpeg_render',
        status: 'success',
        inputObj: { clip: clip.title },
        outputObj: { outputFilename, aspectRatio: job.aspectRatio },
        durationMs: Date.now() - started,
      });
      return signal;
    } catch (err) {
      const rawMsg = redactSecrets(
        err instanceof Error ? err.message : String(err),
        this.vault.getAllKnownSecrets()
      );
      const msg = adviseOnError(rawMsg, undefined, resolveSignalLanguage(this.db, signalId));
      setClipState({ status: 'error', errorMessage: msg });
      this.recordToolStep({
        signalId,
        stepName: 'ffmpeg_render',
        status: 'error',
        errorMessage: msg,
        durationMs: Date.now() - started,
      });
      throw new Error(msg);
    }
  }

  async renderAllClips(signalId: string): Promise<SignalRecord> {
    const signal = this.db.getSignal(signalId);
    if (!signal || !signal.videoJob) {
      throw new Error('Video clip job not found');
    }
    let latest = signal;
    for (const clip of signal.videoJob.clips) {
      if (clip.status !== 'ready' && !this.isClipBusy(signalId, clip.id)) {
        latest = await this.renderClip(signalId, clip.id);
      }
    }
    return this.db.getSignal(signalId) ?? latest;
  }

  async mixClipAudio(
    signalId: string,
    clipId: string,
    opts: MixClipAudioOptions = {}
  ): Promise<SignalRecord> {
    const existing = this.db.getSignal(signalId);
    if (!existing || existing.agentType !== 'video_clip' || !existing.videoJob) {
      throw new Error('Video clip job not found');
    }
    if (!existing.videoJob.clips.some((c) => c.id === clipId)) {
      throw new Error('Clip candidate not found');
    }
    const release = this.acquireClip(signalId, clipId);
    try {
      return await this.mixClipAudioLocked(existing, clipId, opts);
    } finally {
      release();
    }
  }

  private async mixClipAudioLocked(
    initial: SignalRecord,
    clipId: string,
    opts: MixClipAudioOptions
  ): Promise<SignalRecord> {
    const signalId = initial.id;
    let signal = initial;
    const job = initial.videoJob!;
    const clipIdx = job.clips.findIndex((c) => c.id === clipId);
    const clip = job.clips[clipIdx];
    if (clip.status !== 'ready' || !clip.outputFilename) {
      throw new Error('Render the MP4 clip first before mixing BGM/SFX.');
    }

    const mediaCfg = this.db.getMediaSettings();
    const clipsOutDir = path.resolve(this.mediaDir, 'clips', signalId);
    const clipMp4Path = path.resolve(clipsOutDir, path.basename(clip.outputFilename));
    if (!fs.existsSync(clipMp4Path)) {
      throw new Error('Rendered clip file missing on disk');
    }

    const rawBackupPath = path.join(clipsOutDir, `${clip.id}.raw.mp4`);
    if (!fs.existsSync(rawBackupPath)) {
      fs.copyFileSync(clipMp4Path, rawBackupPath);
    }

    const clipLen = clip.endSec - clip.startSec;
    const bgmFile = opts.bgmFile ? path.resolve(opts.bgmFile) : null;
    if (bgmFile && !fs.existsSync(bgmFile)) throw new Error(`BGM file not found: ${bgmFile}`);
    const sfxFiles = (opts.sfxFiles ?? []).map((s) => ({ ...s, file: path.resolve(s.file) }));
    for (const s of sfxFiles) {
      if (!fs.existsSync(s.file)) throw new Error(`SFX file not found: ${s.file}`);
      if (!(s.atSec >= 0 && s.atSec < clipLen)) {
        throw new Error(`SFX time ${s.atSec}s is outside the clip (0-${clipLen.toFixed(1)}s, relative to the clip start).`);
      }
    }

    // A local BGM file replaces Lyria; no Gemini call is made.
    const includeBgm = bgmFile ? false : (opts.includeBgm ?? true);
    const includeSfx = opts.includeSfx ?? true;
    const bgmPrompt = opts.bgmPrompt?.trim() || clip.audioPlan?.bgm?.prompt || '';
    const bgmModel = opts.bgmModel ?? clip.audioPlan?.bgm?.model ?? 'lyria-3-clip-preview';
    const bgmVolumeDb = opts.bgmVolumeDb ?? -8;
    const duckVoice = opts.duckVoice ?? true;

    const plannedSfx =
      includeSfx && clip.audioPlan?.sfx && clip.audioPlan.sfx.length > 0
        ? clip.audioPlan.sfx
        : includeSfx && !bgmFile && sfxFiles.length === 0 && (!includeBgm || !bgmPrompt)
          ? [{ preset: 'whoosh' as const, atSec: 0, durationSec: 0.45 }]
          : [];

    const started = Date.now();
    this.recordToolStep({
      signalId,
      stepName: 'audio_mix',
      status: 'running',
      inputObj: {
        clip: clip.title,
        includeBgm: Boolean(bgmFile || (includeBgm && bgmPrompt)),
        bgmFile: bgmFile ? path.basename(bgmFile) : undefined,
        sfxCount: plannedSfx.length + sfxFiles.length,
      },
    });

    const setClipState = (patch: Partial<VideoClipCandidate>) => {
      signal = this.patchClip(signalId, clipId, patch) ?? signal;
    };

    try {
      let bgmPath: string | undefined = bgmFile ?? undefined;
      if (!bgmPath && includeBgm && bgmPrompt) {
        const geminiKey = resolveGeminiAudioKey(this.db, this.vault);
        if (!geminiKey) {
          throw new Error(
            'Gemini API key is not configured for Lyria BGM generation.'
          );
        }
        bgmPath = path.join(clipsOutDir, `${clip.id}-bgm.mp3`);
        await this.audioBridge.generateBgm(
          {
            prompt: bgmPrompt,
            model: bgmModel,
            outPath: bgmPath,
            targetLufs: clip.audioPlan?.bgm?.targetLufs ?? -18,
            ffmpegPath: mediaCfg.ffmpegPath,
          },
          geminiKey
        );
      }

      const sfxEvents: Array<{ atSec: number; path: string; volumeDb?: number }> = sfxFiles.map((s) => ({
        atSec: s.atSec,
        path: s.file,
        volumeDb: s.volumeDb,
      }));
      for (let i = 0; i < plannedSfx.length; i++) {
        const cue = plannedSfx[i];
        const sfxPath = path.join(clipsOutDir, `${clip.id}-sfx-${i}-${cue.preset}.wav`);
        await this.audioBridge.generateSfx({
          preset: cue.preset,
          outPath: sfxPath,
          durationSec: cue.durationSec,
          ffmpegPath: mediaCfg.ffmpegPath,
        });
        sfxEvents.push({ atSec: cue.atSec, path: sfxPath });
      }

      if (!bgmPath && sfxEvents.length === 0) {
        throw new Error(
          'No BGM prompt or SFX cues configured for this clip. Ask chat to plan BGM/SFX or enter a custom BGM prompt.'
        );
      }

      const mixedTempPath = path.join(clipsOutDir, `${clip.id}.mixed.mp4`);
      await this.audioBridge.mixVideoAudio({
        videoPath: rawBackupPath,
        outPath: mixedTempPath,
        bgmPath,
        bgmVolumeDb,
        bgmStartSec: bgmFile ? opts.bgmStartSec : undefined,
        duckVoice,
        sfxEvents,
        ffmpegPath: mediaCfg.ffmpegPath,
        ffprobePath: mediaCfg.ffprobePath,
      });

      fs.renameSync(mixedTempPath, clipMp4Path);

      const nextAudioPlan =
        opts.bgmPrompt?.trim()
          ? {
              bgm: {
                model: bgmModel,
                prompt: opts.bgmPrompt.trim(),
                targetLufs: clip.audioPlan?.bgm?.targetLufs ?? -18,
              },
              sfx: plannedSfx,
            }
          : clip.audioPlan;

      setClipState({ audioMixed: true, errorMessage: null, audioPlan: nextAudioPlan });
      this.recordToolStep({
        signalId,
        stepName: 'audio_mix',
        status: 'success',
        inputObj: { clip: clip.title },
        outputObj: {
          hasBgm: Boolean(bgmPath),
          sfxCount: sfxEvents.length,
          duckVoice,
        },
        durationMs: Date.now() - started,
      });
      return signal;
    } catch (err) {
      const rawMsg = redactSecrets(
        err instanceof Error ? err.message : String(err),
        this.vault.getAllKnownSecrets()
      );
      const advised = adviseOnError(rawMsg, undefined, resolveSignalLanguage(this.db, signalId));
      setClipState({ errorMessage: advised });
      this.recordToolStep({
        signalId,
        stepName: 'audio_mix',
        status: 'error',
        errorMessage: advised,
        durationMs: Date.now() - started,
      });
      throw new Error(advised);
    }
  }

  getClipFilePath(signalId: string, clipId: string): { filePath: string; title: string } {
    const signal = this.db.getSignal(signalId);
    if (!signal || !signal.videoJob) throw new Error('Video job not found');
    const clip = signal.videoJob.clips.find((c) => c.id === clipId);
    if (!clip || !clip.outputFilename) throw new Error('Rendered clip not found');
    const clipsOutDir = path.resolve(this.mediaDir, 'clips', signalId);
    const filePath = path.resolve(clipsOutDir, path.basename(clip.outputFilename));
    if (!fs.existsSync(filePath)) throw new Error('Clip file missing on disk');
    return { filePath, title: clip.title };
  }
}
