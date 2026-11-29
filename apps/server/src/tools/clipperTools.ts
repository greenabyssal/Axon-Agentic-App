import type { VideoClipCandidate } from '@agentapp/shared';
import type { VideoClipOrchestrator } from '../media/clipOrchestrator.js';
import type { ToolContext, ToolHandler, ToolOutcome } from './registry.js';

/**
 * Clipper-mode chat tools. They only write local files inside the job's media folder, so they
 * run without an approval card. Every call is pinned to the session's own job (ctx.signalId):
 * the model cannot pick another job, and clip ids are checked against that job.
 */

function loadJob(ctx: ToolContext) {
  const signal = ctx.db.getSignal(ctx.signalId);
  if (!signal || signal.agentType !== 'video_clip' || !signal.videoJob) return null;
  return signal.videoJob;
}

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

export function buildClipperTools(video: VideoClipOrchestrator): ToolHandler[] {
  const renderClipsTool: ToolHandler = {
    spec: {
      name: 'render_clips',
      description:
        'Render clips of THIS Clipper job to MP4 with ffmpeg (same as the "Render Clip MP4" / "Render All" buttons). Omit clipIds to render every clip that is not ready yet. Listed clips are rendered even if already ready (re-render). Returns the real result per clip.',
      inputSchema: {
        type: 'object',
        properties: {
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
      const job = loadJob(ctx);
      if (!job) return { observation: 'This session has no Clipper job to render.', isError: true };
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
        if (video.isClipBusy(ctx.signalId, target.id)) {
          lines.push(`${clipLabel(job.clips, target)}: already rendering/mixing right now, skipped.`);
          continue;
        }
        try {
          const after = await video.renderClip(ctx.signalId, target.id);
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
        observation: `render_clips result (files in ${video.getClipsDir(ctx.signalId)}; the clip panel already shows the new status):\n${lines.join('\n')}`,
        isError: failures > 0 && failures === targets.length,
      };
    },
  };

  const mixClipAudioTool: ToolHandler = {
    spec: {
      name: 'mix_clip_audio',
      description:
        'Mix SFX (free, local) and optionally AI BGM into one RENDERED clip of this Clipper job (same as the "Mix BGM + SFX" / "Add SFX (Free)" buttons). includeBgm calls Google Lyria with the user\'s own Gemini key and uses their quota: set it to true only when the user asked for music/BGM.',
      inputSchema: {
        type: 'object',
        properties: {
          clipId: { type: 'string', description: 'Clip id or number from CLIPPER STATE, e.g. "2"' },
          includeSfx: { type: 'boolean', description: 'Add the planned SFX cues (default true)' },
          includeBgm: { type: 'boolean', description: 'Generate AI BGM with Lyria (default false)' },
          bgmPrompt: { type: 'string', description: 'Optional BGM prompt; defaults to the clip audio plan' },
        },
        required: ['clipId'],
      },
    },
    textExample: '{"toolCall":{"name":"mix_clip_audio","clipId":"1","includeSfx":true,"includeBgm":false}}',
    async run(args, ctx) {
      const job = loadJob(ctx);
      if (!job) return { observation: 'This session has no Clipper job.', isError: true };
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

      const includeSfx = args.includeSfx !== false;
      const includeBgm = args.includeBgm === true;
      const bgmPrompt = typeof args.bgmPrompt === 'string' ? args.bgmPrompt : undefined;
      try {
        await video.mixClipAudio(ctx.signalId, clip.id, { includeSfx, includeBgm, bgmPrompt });
        return {
          observation: `${clipLabel(job.clips, clip)}: audio mixed (SFX ${includeSfx ? 'on' : 'off'}, BGM ${includeBgm ? 'on' : 'off'}). File updated in place: ${clip.outputFilename}.`,
        };
      } catch (err) {
        return { observation: `${clipLabel(job.clips, clip)}: mix failed: ${errText(err)}`, isError: true };
      }
    },
  };

  return [renderClipsTool, mixClipAudioTool];
}
