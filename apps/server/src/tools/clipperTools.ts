import type { CaptionOptions, ClipPacing, ClipStyle, ClipTransition, SignalRecord, VideoClipCandidate, VideoJobSnapshot } from '@agentapp/shared';
import type { VideoClipOrchestrator } from '../media/clipOrchestrator.js';
import path from 'node:path';
import { searchTranscript, snapToTranscript } from '../media/subtitles.js';
import { availableEmojis, isKnownEmoji } from '../media/emojiAssets.js';
import { AUDIO_FILE_EXTS, isUserProvidedFile, type LocalVideoProvenance } from './localVideoTools.js';
import type { ToolContext, ToolHandler, ToolOutcome } from './registry.js';
import type { JsonSchema } from '../llm/toolTypes.js';

/**
 * Clipper-mode chat tools. They only write local files inside the job's media folder, so they
 * run without an approval card. Every call is pinned to a job this session owns: its own Clipper job,
 * the model cannot pick another job, and clip ids are checked against that job.
 */

/** Clipper jobs this session may act on: its own job, plus jobs started from it (newest first). */
export function jobsReachableFrom(ctx: ToolContext): SignalRecord[] {
  const own = ctx.db.getSignal(ctx.signalId);
  const linked = ctx.db
    .listSignals(200)
    .filter((s) => s.agentType === 'video_clip' && s.videoJob?.sourceChatId === ctx.signalId);
  return [...(own?.agentType === 'video_clip' && own.videoJob ? [own] : []), ...linked];
}

/**
 * The job a call acts on: args.jobId when it is reachable from this session, else this session's
 * own job, else the newest job started from this session. Never any other job.
 */
function resolveJob(
  ctx: ToolContext,
  args: Record<string, unknown>
): { job: VideoJobSnapshot; jobId: string } | { error: string } {
  const reachable = jobsReachableFrom(ctx);
  const wanted = typeof args.jobId === 'string' ? args.jobId.trim() : '';
  const pick = wanted ? reachable.find((s) => s.id === wanted) : reachable[0];
  if (!pick?.videoJob) {
    return {
      error: wanted
        ? `Unknown jobId "${wanted}". Jobs you can use here: ${reachable.map((s) => `${s.id} ("${s.title ?? ''}")`).join(', ') || 'none'}.`
        : 'No Clipper job here yet. Start one with start_video_clip_job.',
    };
  }
  return { job: pick.videoJob, jobId: pick.id };
}

const JOB_ID_PROP = {
  type: 'string',
  description:
    'Clipper job (session id) to act on: this session\'s own job by default, or a job started from this session (listed in the state block).',
} as const;

/** Accepts a clip id, or its 1-based number as shown in CLIPPER STATE ("2", "#2", "clip 2"). */
export function resolveClipRef(clips: VideoClipCandidate[], ref: string): VideoClipCandidate | null {
  const trimmed = ref.trim();
  const byId = clips.find((c) => c.id === trimmed);
  if (byId) return byId;
  const num = /^(?:clip\s*)?#?(\d{1,2})$/i.exec(trimmed);
  if (num) {
    const idx = Number(num[1]) - 1;
    return clips[idx] ?? null;
  }
  return null;
}

/** Seconds from 95, "95.5", "1:35" or "01:02:03". NaN when unreadable. */
export function parseTimeArg(raw: string): number {
  const t = raw.trim().replace(/s$/i, '');
  if (/^\d+(\.\d+)?$/.test(t)) return Number(t);
  const parts = t.split(':');
  if (parts.length < 2 || parts.length > 3 || parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) return NaN;
  return parts.map(Number).reduce((acc, n) => acc * 60 + n, 0);
}

function clipLabel(clips: VideoClipCandidate[], clip: VideoClipCandidate): string {
  return `#${clips.findIndex((c) => c.id === clip.id) + 1} "${clip.title}" (id ${clip.id})`;
}

function validClipList(clips: VideoClipCandidate[]): string {
  return clips.map((c, i) => `#${i + 1} ${c.id}`).join(', ') || '(no clips yet)';
}

function ffmpegMissing(ctx: ToolContext): ToolOutcome | null {
  const bins = ctx.capability?.binaries;
  if (bins && (!bins.ffmpeg || !bins.ffprobe)) {
    return {
      observation:
        'Not started: ffmpeg/ffprobe is not available on this machine. Fix: `winget install Gyan.FFmpeg`, then check the Ready status in Settings -> Media & STT, and ask again.',
      isError: true,
    };
  }
  return null;
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

const TRANSITIONS: ClipTransition[] = ['cut', 'zoom_ghost', 'flash', 'whip'];

export function buildClipperTools(
  video: VideoClipOrchestrator,
  /** Files found by find_local_audio / find_local_videos in this session may be mixed. */
  provenance?: LocalVideoProvenance
): ToolHandler[] {
  const renderClipsTool: ToolHandler = {
    spec: {
      name: 'render_clips',
      description:
        'Render clips of THIS Clipper job to MP4 with ffmpeg (same as the "Render Clip MP4" / "Render All" buttons). Omit clipIds to render every clip that is not ready yet. Listed clips are rendered even if already ready (re-render). Returns the real result per clip.',
      inputSchema: {
        type: 'object',
        properties: {
          jobId: JOB_ID_PROP,
          clipIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Clip ids or numbers from CLIPPER STATE, e.g. ["1","3"]. Omit for all unrendered clips.',
          },
        },
      },
    },
    textExample: '{"toolCall":{"name":"render_clips","clipIds":["1"]}}',
    async run(args, ctx) {
      const target = resolveJob(ctx, args);
      if ('error' in target) return { observation: target.error, isError: true };
      const { job, jobId } = target;
      if (job.clips.length === 0) {
        return { observation: 'The job has no clips yet, so there is nothing to render.', isError: true };
      }
      const missing = ffmpegMissing(ctx);
      if (missing) return missing;

      const refs = Array.isArray(args.clipIds) ? args.clipIds.map((r) => String(r)) : [];
      let targets: VideoClipCandidate[];
      if (refs.length > 0) {
        targets = [];
        for (const ref of refs) {
          const clip = resolveClipRef(job.clips, ref);
          if (!clip) {
            return {
              observation: `Unknown clip "${ref}". Valid clips: ${validClipList(job.clips)}. Nothing was rendered.`,
              isError: true,
            };
          }
          if (!targets.includes(clip)) targets.push(clip);
        }
      } else {
        targets = job.clips.filter((c) => c.status !== 'ready');
        if (targets.length === 0) {
          return {
            observation: `All ${job.clips.length} clips are already rendered (status ready). Nothing new was rendered; pass clipIds to re-render specific clips.`,
          };
        }
      }

      const lines: string[] = [];
      let failures = 0;
      for (const target of targets) {
        if (ctx.abortSignal.aborted) {
          lines.push(`${clipLabel(job.clips, target)}: skipped (user pressed Stop).`);
          continue;
        }
        if (video.isClipBusy(jobId, target.id)) {
          lines.push(`${clipLabel(job.clips, target)}: already rendering/mixing right now, skipped.`);
          continue;
        }
        try {
          const after = await video.renderClip(jobId, target.id);
          const done = after.videoJob?.clips.find((c) => c.id === target.id);
          lines.push(
            `${clipLabel(job.clips, target)}: ready -> ${done?.outputFilename ?? `${target.id}.mp4`}`
          );
        } catch (err) {
          failures++;
          lines.push(`${clipLabel(job.clips, target)}: ERROR ${errText(err)}`);
        }
      }

      return {
        observation: `render_clips result (files in ${video.getClipsDir(jobId)}; the clip panel already shows the new status):\n${lines.join('\n')}`,
        isError: failures > 0 && failures === targets.length,
      };
    },
  };

  const mixClipAudioTool: ToolHandler = {
    spec: {
      name: 'mix_clip_audio',
      description:
        'Mix audio into one RENDERED clip of this Clipper job (same as the "Mix BGM + SFX" / "Add SFX (Free)" buttons). Sources: the user\'s own files (bgmFile = a music file, looped/cut to the clip with fades and voice ducking; sfxFiles = sound files at seconds from the clip start; find them with find_local_audio or use a path the user sent/attached), built-in SFX presets (includeSfx), or AI BGM (includeBgm: Google Lyria on the user\'s Gemini quota, only when they asked for generated music). Each mix starts again from the clean render, so pass everything the clip should have.',
      inputSchema: {
        type: 'object',
        properties: {
          jobId: JOB_ID_PROP,
          clipId: { type: 'string', description: 'Clip id or number from CLIPPER STATE, e.g. "2"' },
          includeSfx: { type: 'boolean', description: 'Add the planned SFX cues (default true)' },
          includeBgm: { type: 'boolean', description: 'Generate AI BGM with Lyria (default false)' },
          bgmPrompt: { type: 'string', description: 'Optional BGM prompt; defaults to the clip audio plan' },
          bgmFile: { type: 'string', description: 'Path of a local music file to use as BGM (replaces Lyria)' },
          bgmStartSec: { type: 'number', description: 'Start the music file at this second (skip an intro)' },
          bgmVolumeDb: { type: 'number', description: 'Music level RELATIVE to the clip audio, default -8 (quieter: -14, louder: -4, max 0 = as loud as the voice)' },
          sfxFiles: {
            type: 'array',
            description: 'Local sound effects: [{file, atSec, volumeDb?}], atSec relative to the clip start',
            items: {
              type: 'object',
              properties: {
                file: { type: 'string' },
                atSec: { type: 'number' },
                volumeDb: { type: 'number' },
              },
              required: ['file', 'atSec'],
            },
          },
        },
        required: ['clipId'],
      },
    },
    textExample: '{"toolCall":{"name":"mix_clip_audio","clipId":"1","includeSfx":true,"includeBgm":false}}',
    async run(args, ctx) {
      const target = resolveJob(ctx, args);
      if ('error' in target) return { observation: target.error, isError: true };
      const { job, jobId } = target;
      const clip = resolveClipRef(job.clips, String(args.clipId ?? ''));
      if (!clip) {
        return {
          observation: `Unknown clip "${String(args.clipId)}". Valid clips: ${validClipList(job.clips)}.`,
          isError: true,
        };
      }
      if (clip.status !== 'ready' || !clip.outputFilename) {
        return {
          observation: `${clipLabel(job.clips, clip)} is not rendered yet (status ${clip.status}). Call render_clips for it first, then mix.`,
          isError: true,
        };
      }
      const missing = ffmpegMissing(ctx);
      if (missing) return missing;

      const bgmFile = typeof args.bgmFile === 'string' && args.bgmFile.trim() ? args.bgmFile.trim() : undefined;
      const sfxFiles = Array.isArray(args.sfxFiles)
        ? (args.sfxFiles as Array<Record<string, unknown>>).map((s) => ({
            file: String(s.file ?? '').trim(),
            atSec: Number(s.atSec),
            volumeDb: s.volumeDb === undefined ? undefined : Number(s.volumeDb),
          }))
        : [];
      // Own files: only ones the user named/attached, a find tool returned, or Axon made.
      for (const f of [...(bgmFile ? [bgmFile] : []), ...sfxFiles.map((s) => s.file)]) {
        if (!AUDIO_FILE_EXTS.has(path.extname(f).toLowerCase())) {
          return { observation: `"${f}" is not an audio file (${[...AUDIO_FILE_EXTS].join(', ')}). Nothing was mixed.`, isError: true };
        }
        if (!isUserProvidedFile(ctx, f, provenance, video.getMediaDir())) {
          return {
            observation: `Not mixed: "${f}" was not sent by the user or found in this session. Call find_local_audio first, or ask the user for the file. Nothing was mixed.`,
            isError: true,
          };
        }
      }
      // With the user's own files, presets are only added when asked for explicitly.
      const ownFiles = Boolean(bgmFile) || sfxFiles.length > 0;
      const includeSfx = ownFiles ? args.includeSfx === true : args.includeSfx !== false;
      const includeBgm = !bgmFile && args.includeBgm === true;
      const bgmPrompt = typeof args.bgmPrompt === 'string' ? args.bgmPrompt : undefined;
      const bgmVolumeDb =
        args.bgmVolumeDb === undefined ? undefined : Math.max(-40, Math.min(0, Number(args.bgmVolumeDb)));
      try {
        await video.mixClipAudio(jobId, clip.id, {
          includeSfx,
          includeBgm,
          bgmPrompt,
          bgmFile,
          bgmStartSec: args.bgmStartSec === undefined ? undefined : Math.max(0, Number(args.bgmStartSec)),
          bgmVolumeDb,
          sfxFiles,
        });
        const parts = [
          bgmFile ? `BGM from ${path.basename(bgmFile)}` : `AI BGM ${includeBgm ? 'on' : 'off'}`,
          sfxFiles.length ? `${sfxFiles.length} own SFX` : '',
          `preset SFX ${includeSfx ? 'on' : 'off'}`,
        ].filter(Boolean);
        return {
          observation: `${clipLabel(job.clips, clip)}: audio mixed (${parts.join(', ')}). File updated in place: ${clip.outputFilename}.`,
        };
      } catch (err) {
        return { observation: `${clipLabel(job.clips, clip)}: mix failed: ${errText(err)}`, isError: true };
      }
    },
  };

  const numArg = (v: unknown): number | undefined => {
    if (v === undefined || v === null || v === '') return undefined;
    const n = typeof v === 'number' ? v : parseTimeArg(String(v));
    return Number.isFinite(n) ? n : undefined;
  };
  const describeClip = (clips: VideoClipCandidate[], c: VideoClipCandidate) =>
    c.cuts && c.cuts.length > 1
      ? `${clipLabel(clips, c)} ${c.cuts.length} pieces (${c.cuts.map((p) => `${p.startSec}-${p.endSec}`).join(', ')}; ${Math.round(c.cuts.reduce((s, p) => s + p.endSec - p.startSec, 0))}s), status ${c.status}`
      : `${clipLabel(clips, c)} ${c.startSec}-${c.endSec}s (${Math.round(c.endSec - c.startSec)}s), status ${c.status}`;

  /** cuts arg -> pieces; undefined when absent, null for an empty list (= back to one range). */
  const cutsArg = (v: unknown): Array<{ startSec: number; endSec: number; zoom: number | null; transition: ClipTransition | null }> | null | undefined => {
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || v.length === 0) return null;
    return v.map((raw, i) => {
      const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
      const startSec = numArg(o.startSec);
      const endSec = numArg(o.endSec);
      if (startSec === undefined || endSec === undefined) throw new Error(`cuts[${i}] needs numeric startSec and endSec`);
      const transition = typeof o.transition === 'string' && TRANSITIONS.includes(o.transition as ClipTransition) ? (o.transition as ClipTransition) : null;
      return { startSec, endSec, zoom: numArg(o.zoom) ?? null, transition };
    });
  };
  const CUTS_PROP = {
    type: 'array',
    description:
      'Several SOURCE ranges played back to back as ONE clip (jump cuts / montage), in play order. Each: {startSec, endSec, zoom? (1-3 punch-in for that piece), transition? ("cut" | "zoom_ghost" | "flash" | "whip", into that piece)}. Take times from search_transcript. Empty array = back to one range.',
    items: {
      type: 'object',
      properties: {
        startSec: { type: 'number' },
        endSec: { type: 'number' },
        zoom: { type: 'number' },
        transition: { type: 'string', enum: TRANSITIONS },
      },
      required: ['startSec', 'endSec'],
    },
  } satisfies JsonSchema;

  const searchTranscriptTool: ToolHandler = {
    spec: {
      name: 'search_transcript',
      description:
        'Find moments in THIS job\'s transcript by words ("cari bagian dia bahas ular"). Returns matching lines with their exact start/end seconds, so you can add or move clips to real timestamps. Never guess timestamps without it.',
      inputSchema: {
        type: 'object',
        properties: {
          jobId: JOB_ID_PROP,
          query: { type: 'string', description: 'Words to look for' },
          limit: { type: 'integer', description: 'Max lines (default 10, max 25)' },
        },
        required: ['query'],
      },
    },
    textExample: '{"toolCall":{"name":"search_transcript","query":"snake trunk"}}',
    async run(args, ctx) {
      const target = resolveJob(ctx, args);
      if ('error' in target) return { observation: target.error, isError: true };
      const { job, jobId } = target;
      if (job.transcriptSegments.length === 0) {
        return { observation: 'This job has no transcript, so there is nothing to search.', isError: true };
      }
      const limit = Math.min(25, Math.max(1, Number(args.limit) || 10));
      const hits = searchTranscript(job.transcriptSegments, String(args.query ?? ''), limit);
      if (hits.length === 0) {
        return { observation: `No transcript line matches "${String(args.query)}". Try other words (the transcript is in the video's language).` };
      }
      return {
        observation: `Transcript matches for "${String(args.query)}":\n${hits
          .map((h) => `[${h.startSec.toFixed(1)}s - ${h.endSec.toFixed(1)}s] ${h.text}`)
          .join('\n')}`,
      };
    },
  };

  const editClipTool: ToolHandler = {
    spec: {
      name: 'edit_clip',
      description:
        'Change the start/end time or title of one clip of THIS job ("majuin awal clip 2 tiga detik", "potong clip 1 jadi 20 detik"), or make it a multi-piece clip with `cuts` (several source moments stitched as one Short, each with its own zoom/transition). The edit is saved immediately; a rendered clip goes back to "suggested" and must be rendered again. start/end edges snap to full sentences unless snapToSentences is false (cuts are used exactly as given).',
      inputSchema: {
        type: 'object',
        properties: {
          jobId: JOB_ID_PROP,
          clipId: { type: 'string', description: 'Clip id or number from CLIPPER STATE, e.g. "2"' },
          startSec: { type: 'number', description: 'New start, seconds in the SOURCE video' },
          endSec: { type: 'number', description: 'New end, seconds in the SOURCE video' },
          cuts: CUTS_PROP,
          title: { type: 'string', description: 'New clip title' },
          snapToSentences: { type: 'boolean', description: 'Default true' },
        },
        required: ['clipId'],
      },
    },
    textExample: '{"toolCall":{"name":"edit_clip","clipId":"2","startSec":63.5,"endSec":88}}',
    async run(args, ctx) {
      const target = resolveJob(ctx, args);
      if ('error' in target) return { observation: target.error, isError: true };
      const { job, jobId } = target;
      const clip = resolveClipRef(job.clips, String(args.clipId ?? ''));
      if (!clip) {
        return { observation: `Unknown clip "${String(args.clipId)}". Valid clips: ${validClipList(job.clips)}.`, isError: true };
      }
      let cuts: ReturnType<typeof cutsArg>;
      try {
        cuts = cutsArg(args.cuts);
      } catch (err) {
        return { observation: `edit_clip failed: ${errText(err)}`, isError: true };
      }
      if (cuts !== undefined) {
        try {
          const { signal, clip: next } = video.updateClip(jobId, clip.id, {
            cuts,
            title: typeof args.title === 'string' ? args.title : undefined,
          });
          const clips = signal.videoJob?.clips ?? job.clips;
          return {
            observation: `Saved: ${describeClip(clips, next)}. Call render_clips when the user wants the video.`,
          };
        } catch (err) {
          return { observation: `edit_clip failed: ${errText(err)}`, isError: true };
        }
      }
      let startSec = numArg(args.startSec) ?? clip.startSec;
      let endSec = numArg(args.endSec) ?? clip.endSec;
      const timingAsked = numArg(args.startSec) !== undefined || numArg(args.endSec) !== undefined;
      if (timingAsked && args.snapToSentences !== false) {
        ({ startSec, endSec } = snapToTranscript(startSec, endSec, job.transcriptSegments));
      }
      try {
        const { signal, clip: next } = video.updateClip(jobId, clip.id, {
          startSec,
          endSec,
          title: typeof args.title === 'string' ? args.title : undefined,
        });
        const clips = signal.videoJob?.clips ?? job.clips;
        return {
          observation: `Saved: ${describeClip(clips, next)}.${next.status === 'suggested' && clip.status === 'ready' ? ' The old MP4 no longer matches; call render_clips for it when the user wants the file.' : ''}`,
        };
      } catch (err) {
        return { observation: `edit_clip failed: ${errText(err)}`, isError: true };
      }
    },
  };

  const addClipTool: ToolHandler = {
    spec: {
      name: 'add_clip',
      description:
        'Add a new clip to THIS job from a source time range, or from several ranges with `cuts` (a montage of moments, like a reaction Short). Find times with search_transcript first. It takes the style of the first styled clip. Saved immediately as "suggested".',
      inputSchema: {
        type: 'object',
        properties: {
          jobId: JOB_ID_PROP,
          startSec: { type: 'number', description: 'Start, seconds in the SOURCE video (not needed with cuts)' },
          endSec: { type: 'number', description: 'End, seconds in the SOURCE video (not needed with cuts)' },
          cuts: CUTS_PROP,
          title: { type: 'string', description: 'Short punchy title' },
          hookReason: { type: 'string', description: 'Why this moment works (one line)' },
          snapToSentences: { type: 'boolean', description: 'Default true' },
        },
      },
    },
    textExample: '{"toolCall":{"name":"add_clip","startSec":120,"endSec":145,"title":"Ular di bagasi"}}',
    async run(args, ctx) {
      const target = resolveJob(ctx, args);
      if ('error' in target) return { observation: target.error, isError: true };
      const { job, jobId } = target;
      let cuts: ReturnType<typeof cutsArg>;
      try {
        cuts = cutsArg(args.cuts);
      } catch (err) {
        return { observation: `add_clip failed: ${errText(err)}`, isError: true };
      }
      let startSec = numArg(args.startSec) ?? cuts?.[0]?.startSec;
      let endSec = numArg(args.endSec) ?? cuts?.[0]?.endSec;
      if (startSec === undefined || endSec === undefined) {
        return { observation: 'add_clip needs numeric startSec and endSec, or a cuts list.', isError: true };
      }
      if (!cuts && args.snapToSentences !== false) {
        ({ startSec, endSec } = snapToTranscript(startSec, endSec, job.transcriptSegments));
      }
      try {
        const { signal, clip } = video.addClip(jobId, {
          startSec,
          endSec,
          cuts: cuts ?? null,
          title: typeof args.title === 'string' ? args.title : undefined,
          hookReason: typeof args.hookReason === 'string' ? args.hookReason : undefined,
        });
        return { observation: `Added ${describeClip(signal.videoJob?.clips ?? [clip], clip)}.` };
      } catch (err) {
        return { observation: `add_clip failed: ${errText(err)}`, isError: true };
      }
    },
  };

  const removeClipTool: ToolHandler = {
    spec: {
      name: 'remove_clip',
      description: 'Remove one clip from THIS job\'s list (its rendered file stays on disk). Only when the user asked to drop it.',
      inputSchema: {
        type: 'object',
        properties: {
          jobId: JOB_ID_PROP, clipId: { type: 'string', description: 'Clip id or number from CLIPPER STATE' } },
        required: ['clipId'],
      },
    },
    textExample: '{"toolCall":{"name":"remove_clip","clipId":"3"}}',
    async run(args, ctx) {
      const target = resolveJob(ctx, args);
      if ('error' in target) return { observation: target.error, isError: true };
      const { job, jobId } = target;
      const clip = resolveClipRef(job.clips, String(args.clipId ?? ''));
      if (!clip) {
        return { observation: `Unknown clip "${String(args.clipId)}". Valid clips: ${validClipList(job.clips)}.`, isError: true };
      }
      try {
        const signal = video.removeClip(jobId, clip.id);
        return {
          observation: `Removed ${clipLabel(job.clips, clip)}. ${signal.videoJob?.clips.length ?? 0} clips left; numbers of later clips shift down by one.`,
        };
      } catch (err) {
        return { observation: `remove_clip failed: ${errText(err)}`, isError: true };
      }
    },
  };

  const setClipStyleTool: ToolHandler = {
    spec: {
      name: 'set_clip_style',
      description:
        'Set the editing look of clips in THIS job: layout ("center" crop, or "split_facecam" = streamer facecam on top + title bar + gameplay below, like gaming Shorts), caption style ("colorful" = one word at a time in a heavy rounded font, colors changing word to word, pop-in, emoji popping on keywords: the gaming/reaction Shorts look; "word_pop" = 1-3 big white words; "sentence"; "off") and captionOptions (colors, position, word count, emoji), title text with highlighted words, crop focus and zoom. Omit clipIds to style every clip. Only the fields you pass change. Styled clips go back to "suggested"; call render_clips afterwards when the user wants the files. split_facecam needs facecam: call detect_facecam first (preview_frame + the user dragging a box in the clip panel if it finds nothing).',
      inputSchema: {
        type: 'object',
        properties: {
          jobId: JOB_ID_PROP,
          clipIds: { type: 'array', items: { type: 'string' }, description: 'Clip ids or numbers; omit for all clips' },
          layout: { type: 'string', enum: ['center', 'split_facecam'] },
          facecam: {
            type: 'object',
            description: 'Facecam box in the SOURCE frame as fractions 0..1 (x,y = top-left corner). From the preview_frame 10x10 grid: column c (1-10) starts at x=(c-1)/10.',
            properties: {
              x: { type: 'number' },
              y: { type: 'number' },
              w: { type: 'number' },
              h: { type: 'number' },
            },
            required: ['x', 'y', 'w', 'h'],
          },
          captionStyle: { type: 'string', enum: ['colorful', 'word_pop', 'sentence', 'off'] },
          captionOptions: {
            type: 'object',
            description: 'Caption fine-tuning. Only the fields you pass change; null resets to the style defaults.',
            properties: {
              maxWords: { type: 'number', description: 'Words shown at once, 1-3 (colorful default 1, word_pop 3)' },
              colors: { type: 'array', items: { type: 'string' }, description: 'Word colors #RRGGBB used in turn; [] = white/yellow/cyan/green' },
              position: { type: 'string', enum: ['auto', 'seam', 'middle', 'lower'], description: 'seam = right under the title bar on top of the gameplay (split_facecam); middle; lower third' },
              emphasizeReactions: { type: 'boolean', description: 'Reaction words ("no", "what", "oh my god") bigger and red/yellow (default true)' },
              emojis: { type: 'string', enum: ['off', 'auto', 'listed'], description: 'auto = emoji pop on keywords (crocodile 🐊, money 💰, lol 😂...) plus emojiWords; listed = only emojiWords; default auto for colorful, off otherwise' },
              emojiWords: {
                type: 'array',
                description: 'Extra spoken word -> emoji pairs, e.g. [{"word":"trunk","emoji":"😱"}]. Only emoji from the bundled set work.',
                items: { type: 'object', properties: { word: { type: 'string' }, emoji: { type: 'string' } }, required: ['word', 'emoji'] },
              },
            },
          },
          hookTitle: { type: 'string', description: 'Title shown the whole clip, e.g. "Foltyn opened the WRONG TRUNK in GTA 6". Empty string removes it.' },
          hookHighlight: { type: 'array', items: { type: 'string' }, description: 'Words/phrases of hookTitle drawn in red, e.g. ["WRONG TRUNK"]' },
          focusX: { type: 'number', description: 'Horizontal crop center 0..1 (0 left, 0.5 middle, 1 right)' },
          zoom: { type: 'number', description: '1 = none, up to 3 = punch-in' },
          pacing: {
            type: 'object',
            description:
              'Automatic editing rhythm (take the values from a Short-form Editor recipe). Only the fields you pass change; null turns pacing off.',
            properties: {
              trimSilences: { type: 'boolean', description: 'Cut out pauses between words (jump cuts)' },
              silenceGapSec: { type: 'number', description: 'Pause length that gets cut, 0.2-3 (default 0.4)' },
              zoomRhythm: { type: 'array', items: { type: 'number' }, description: 'Zoom levels cycled per piece, e.g. [1.08, 1.22]; [] = off' },
              punchInZoom: { type: 'number', description: 'Extra zoom on reaction pieces ("oh my gosh!"), e.g. 1.32; omit/0 = off' },
              jumpTransition: { type: 'string', enum: TRANSITIONS, description: 'Transition where the clip jumps to another moment' },
            },
          },
        },
      },
    },
    textExample:
      '{"toolCall":{"name":"set_clip_style","layout":"split_facecam","captionStyle":"colorful","captionOptions":{"emojis":"auto","emojiWords":[{"word":"trunk","emoji":"😱"}]},"hookTitle":"Foltyn opened the WRONG TRUNK","hookHighlight":["WRONG TRUNK"]}}',
    async run(args, ctx) {
      const target = resolveJob(ctx, args);
      if ('error' in target) return { observation: target.error, isError: true };
      const { job, jobId } = target;
      if (job.clips.length === 0) return { observation: 'The job has no clips yet.', isError: true };
      let ids: string[] | null = null;
      if (Array.isArray(args.clipIds) && args.clipIds.length > 0) {
        ids = [];
        for (const ref of args.clipIds.map(String)) {
          const c = resolveClipRef(job.clips, ref);
          if (!c) {
            return { observation: `Unknown clip "${ref}". Valid clips: ${validClipList(job.clips)}. Nothing was changed.`, isError: true };
          }
          ids.push(c.id);
        }
      }
      const patch: Parameters<VideoClipOrchestrator['setClipStyle']>[2] = {};
      if (args.pacing === null) patch.pacing = null;
      else if (args.pacing && typeof args.pacing === 'object') {
        const p = args.pacing as Record<string, unknown>;
        const pacing: Partial<ClipPacing> = {};
        if (typeof p.trimSilences === 'boolean') pacing.trimSilences = p.trimSilences;
        if (p.silenceGapSec !== undefined) pacing.silenceGapSec = Number(p.silenceGapSec);
        if (Array.isArray(p.zoomRhythm)) pacing.zoomRhythm = p.zoomRhythm.map(Number);
        if (p.punchInZoom !== undefined) pacing.punchInZoom = p.punchInZoom === null || Number(p.punchInZoom) < 1 ? null : Number(p.punchInZoom);
        if (typeof p.jumpTransition === 'string') pacing.jumpTransition = p.jumpTransition as ClipTransition;
        patch.pacing = pacing;
      }
      if (typeof args.layout === 'string') patch.layout = args.layout as ClipStyle['layout'];
      if (args.facecam && typeof args.facecam === 'object') {
        const f = args.facecam as Record<string, unknown>;
        patch.facecam = { x: Number(f.x), y: Number(f.y), w: Number(f.w), h: Number(f.h) };
      }
      if (typeof args.captionStyle === 'string') patch.captionStyle = args.captionStyle as ClipStyle['captionStyle'];
      if (args.captionOptions === null) patch.captionOptions = null;
      else if (args.captionOptions && typeof args.captionOptions === 'object') {
        const o = args.captionOptions as Record<string, unknown>;
        const opts: Partial<CaptionOptions> = {};
        if (o.maxWords !== undefined) opts.maxWords = o.maxWords === null ? null : Math.round(Number(o.maxWords));
        if (Array.isArray(o.colors)) opts.colors = o.colors.map((c) => String(c).trim());
        if (typeof o.position === 'string') opts.position = o.position as CaptionOptions['position'];
        if (typeof o.emphasizeReactions === 'boolean') opts.emphasizeReactions = o.emphasizeReactions;
        if (o.emojis === null || typeof o.emojis === 'string') opts.emojis = o.emojis as CaptionOptions['emojis'];
        if (Array.isArray(o.emojiWords)) {
          const pairs = o.emojiWords
            .filter((p): p is Record<string, unknown> => Boolean(p) && typeof p === 'object')
            .map((p) => ({ word: String(p.word ?? '').trim(), emoji: String(p.emoji ?? '').trim() }));
          const unknown = pairs.filter((p) => !isKnownEmoji(p.emoji)).map((p) => p.emoji || '(empty)');
          if (unknown.length > 0) {
            return {
              observation: `These emoji are not in the bundled set: ${unknown.join(' ')}. Pick from: ${availableEmojis().join(' ')}. Nothing was changed.`,
              isError: true,
            };
          }
          opts.emojiWords = pairs;
        }
        patch.captionOptions = opts;
      }
      if (typeof args.hookTitle === 'string') patch.hookTitle = args.hookTitle.trim() || null;
      if (Array.isArray(args.hookHighlight)) patch.hookHighlight = args.hookHighlight.map(String);
      if (args.focusX !== undefined) patch.focusX = Number(args.focusX);
      if (args.zoom !== undefined) patch.zoom = Number(args.zoom);
      if (Object.keys(patch).length === 0) {
        return { observation: 'set_clip_style got no style fields; nothing changed.', isError: true };
      }
      try {
        const { signal, changed } = video.setClipStyle(jobId, ids, patch);
        const clips = signal.videoJob?.clips ?? job.clips;
        const needsFace = clips.some((c) => (ids === null || ids.includes(c.id)) && c.style?.layout === 'split_facecam' && !c.style.facecam);
        return {
          observation: `Style saved for ${changed.length} clip(s)${changed.length ? `: ${changed.map((c) => clipLabel(clips, c)).join(', ')}` : ' (already had this style)'}.${
            needsFace ? ' split_facecam still needs facecam {x,y,w,h}: call detect_facecam (or ask the user to drag a box around it in the clip panel).' : ' Call render_clips to produce the new MP4s when the user wants them.'
          }`,
        };
      } catch (err) {
        return { observation: `set_clip_style failed: ${errText(err)}`, isError: true };
      }
    },
  };

  const previewFrameTool: ToolHandler = {
    spec: {
      name: 'preview_frame',
      description:
        'Grab one frame of THIS job\'s source video with a yellow 10x10 grid and show it in the clip panel, so the user can say where the facecam/subject is (e.g. "facecam di kolom 8-10, baris 1-3"). Downloads the YouTube source first if needed.',
      inputSchema: {
        type: 'object',
        properties: {
          jobId: JOB_ID_PROP, atSec: { type: 'number', description: 'Second in the source video (default: start of clip 1)' } },
      },
    },
    textExample: '{"toolCall":{"name":"preview_frame","atSec":95}}',
    async run(args, ctx) {
      const target = resolveJob(ctx, args);
      if ('error' in target) return { observation: target.error, isError: true };
      const { job, jobId } = target;
      const missing = ffmpegMissing(ctx);
      if (missing) return missing;
      const at = numArg(args.atSec) ?? job.clips[0]?.startSec ?? 0;
      try {
        const { signal, atSec } = await video.extractPreviewFrame(jobId, at);
        const j = signal.videoJob;
        return {
          observation: `Frame at ${atSec.toFixed(1)}s (source ${j?.width ?? '?'}x${j?.height ?? '?'}) is now shown in the clip panel. You cannot see this image yourself. Ask the user to drag a box around the facecam on that frame in the clip panel (it is saved for every clip right away), or to give the box as fractions. Grid fallback (10x10, columns left to right, rows top to bottom): columns a-b, rows c-d => x=(a-1)/10, y=(c-1)/10, w=(b-a+1)/10, h=(d-c+1)/10.`,
        };
      } catch (err) {
        return { observation: `preview_frame failed: ${errText(err)}`, isError: true };
      }
    },
  };

  const detectFacecamTool: ToolHandler = {
    spec: {
      name: 'detect_facecam',
      description:
        'Find the streamer facecam box in THIS job\'s source video automatically and save it on every clip (with the split_facecam layout). Call it before asking the user where the facecam is. It also shows a frame with the box in the clip panel so the user can check it; they can drag a new box there if it is wrong.',
      inputSchema: { type: 'object', properties: { jobId: JOB_ID_PROP } },
    },
    textExample: '{"toolCall":{"name":"detect_facecam"}}',
    async run(args, ctx) {
      const target = resolveJob(ctx, args);
      if ('error' in target) return { observation: target.error, isError: true };
      const missing = ffmpegMissing(ctx);
      if (missing) return missing;
      try {
        const { guess, saved } = await video.detectFacecamForJob(target.jobId);
        if (!guess) {
          return {
            observation:
              'No facecam frame found (the cam may blend into the picture, or there is none). A frame is now shown in the clip panel: ask the user to drag a box around the facecam there, or use layout "center" if the video has no facecam.',
          };
        }
        const r = guess.rect;
        return {
          observation: `Facecam found at x${r.x} y${r.y} w${r.w} h${r.h} (confidence ${Math.round(guess.confidence * 100)}%)${
            saved ? ' and saved on every clip with layout split_facecam' : '; NOT saved because a clip is rendering, call it again after the render'
          }. The clip panel shows a frame with this box: ask the user to check it and to drag a new box there if it is off. Then render_clips when they want the video.`,
        };
      } catch (err) {
        return { observation: `detect_facecam failed: ${errText(err)}`, isError: true };
      }
    },
  };

  return [
    detectFacecamTool,
    renderClipsTool,
    mixClipAudioTool,
    searchTranscriptTool,
    editClipTool,
    addClipTool,
    removeClipTool,
    setClipStyleTool,
    previewFrameTool,
  ];
}
