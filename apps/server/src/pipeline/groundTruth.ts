import type { CaptionOptions, PendingActionRecord, SignalRecord, TranscriptSegment, VideoClipCandidate } from '@agentapp/shared';
import type { CapabilitySnapshot } from './capabilityAdvisor.js';
import { describePlan, planClipEdit } from '../media/editPlan.js';

/** "edit: 6 pieces, 18.7s, zoom 1.08/1.22, 1 zoom_ghost" for multi-piece or paced clips; '' otherwise. */
function editLine(c: VideoClipCandidate, segments: TranscriptSegment[]): string {
  const p = c.style?.pacing;
  if (!(c.cuts && c.cuts.length > 1) && !p) return '';
  const pacing = p
    ? ` (pacing: trimSilences ${p.trimSilences ? `on >${p.silenceGapSec}s` : 'off'}, zoomRhythm ${p.zoomRhythm.length ? p.zoomRhythm.join('/') : 'off'}, punchIn ${p.punchInZoom ?? 'off'}, jumpTransition ${p.jumpTransition})`
    : '';
  return `edit: ${describePlan(planClipEdit(c, c.style, segments))}${pacing}`;
}

/**
 * Live Axon state injected into the system prompt on every turn, so the model reads clip ids,
 * statuses, files and folders instead of guessing them. Everything here comes from the DB or
 * the filesystem layout, never from model output.
 */

const yesNo = (v: boolean | undefined) => (v === undefined ? 'unknown' : v ? 'yes' : 'no');
const oneLine = (s: string, max: number) => {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

const JOB_STATUS_TEXT: Record<SignalRecord['status'], string> = {
  pending: 'queued, processing has not started',
  analyzing: 'still processing (download / transcript / highlight detection); clips appear when it finishes',
  completed: 'processing finished; clips below are saved',
  filtered_out: 'filtered out',
  error: 'processing failed (see the error in the clip panel / Tools steps)',
};

const TRANSCRIPT_TEXT: Record<string, string> = {
  youtube_subs: 'YouTube captions',
  whisper_stt: 'Whisper/STT transcription',
  manual_transcript: 'manual transcript pasted by the user',
  none: 'none (clips were picked without speech text)',
};

/** Jobs started from a session (start_video_clip_job), with their clips, for the state blocks. */
function linkedJobLines(jobs: SignalRecord[]): string {
  return jobs
    .slice(0, 5)
    .map((s) => {
      const vj = s.videoJob;
      const clips = vj?.clips ?? [];
      const head = `  - "${oneLine(s.title ?? vj?.sourceInput ?? '', 80)}" (session ${s.id}) — ${JOB_STATUS_TEXT[s.status]}; ${clips.length} clips, ${clips.filter((c) => c.status === 'ready').length} rendered${
        vj?.width && vj.height ? `; source ${vj.width}x${vj.height}` : ''
      }${vj?.previewFrame ? `; preview frame at ${vj.previewFrame.atSec}s is shown in its clip panel` : ''}`;
      const lines = clips.slice(0, 10).map(
        (c, i) =>
          `      #${i + 1} id=${c.id} "${oneLine(c.title, 60)}" ${c.startSec}-${c.endSec}s, ${c.status}${
            c.style
              ? `, style ${c.style.layout}${c.style.layout === 'split_facecam' && !c.style.facecam ? ' (facecam NOT set)' : ''}, captions ${c.style.captionStyle ?? 'default'}`
              : ''
          }${editLine(c, vj?.transcriptSegments ?? []) ? `, ${editLine(c, vj?.transcriptSegments ?? [])}` : ''}`
      );
      return [head, ...lines].join('\n');
    })
    .join('\n');
}

/** Caption fine-tuning in a few words, e.g. " (1 word, seam, emoji auto + 2 pairs)". */
function captionOptsText(o: CaptionOptions | null | undefined): string {
  if (!o) return '';
  const bits: string[] = [];
  if (o.maxWords) bits.push(`${o.maxWords} word${o.maxWords > 1 ? 's' : ''}`);
  if (o.colors.length) bits.push(`colors ${o.colors.join('/')}`);
  if (o.position !== 'auto') bits.push(o.position);
  if (!o.emphasizeReactions) bits.push('no reaction emphasis');
  if (o.emojis) bits.push(`emoji ${o.emojis}`);
  if (o.emojiWords.length) bits.push(o.emojiWords.map((p) => `${p.word}=${p.emoji}`).join(' '));
  return bits.length ? ` (${bits.join(', ')})` : '';
}

export function buildClipperStateBlock(input: {
  signal: SignalRecord;
  capability?: Partial<CapabilitySnapshot> | null;
  clipsDir?: string;
  isClipBusy?: (clipId: string) => boolean;
  canRender: boolean;
  /** Clipper jobs started from this session with start_video_clip_job. */
  linkedClipJobs?: SignalRecord[];
}): string {
  const { signal, capability: cap } = input;
  const job = signal.videoJob;
  if (!job) return '';

  const clipLines = job.clips.map((c, i) => {
    const busy = input.isClipBusy?.(c.id) ?? false;
    const status = busy && c.status !== 'rendering' ? `${c.status} (mixing audio now)` : c.status;
    const parts = [
      `#${i + 1} id=${c.id} "${oneLine(c.title, 80)}" ${c.startSec}-${c.endSec}s (${Math.round(c.endSec - c.startSec)}s) score ${c.score}`,
      `status ${status}`,
    ];
    if (c.outputFilename) parts.push(`file ${c.outputFilename}`);
    parts.push(`audio mixed ${yesNo(c.audioMixed)}`);
    const plan = c.audioPlan;
    parts.push(
      `audio plan: BGM ${plan?.bgm ? 'yes' : 'no'}, ${plan?.sfx?.length ?? 0} SFX`
    );
    const st = c.style;
    parts.push(
      st
        ? `style: ${st.layout}${st.layout === 'split_facecam' ? (st.facecam ? ` facecam x${st.facecam.x} y${st.facecam.y} w${st.facecam.w} h${st.facecam.h}` : ' (facecam NOT set)') : ''}, captions ${st.captionStyle ?? (job.burnSubtitles ? 'sentence' : 'off')}${captionOptsText(st.captionOptions)}, zoom ${st.zoom}, focusX ${st.focusX}${st.hookTitle ? `, title "${oneLine(st.hookTitle, 80)}"${st.hookHighlight.length ? ` (red: ${st.hookHighlight.join(', ')})` : ''}` : ''}`
        : 'style: plain crop (no set_clip_style yet)'
    );
    if (c.cuts && c.cuts.length > 1) {
      parts.push(
        `pieces: ${c.cuts.map((p) => `${p.startSec}-${p.endSec}${p.zoom ? ` z${p.zoom}` : ''}${p.transition ? ` ${p.transition}` : ''}`).join(', ')}`
      );
    }
    const edit = editLine(c, job.transcriptSegments);
    if (edit) parts.push(edit);
    if (c.errorMessage) parts.push(`last error: ${oneLine(c.errorMessage, 160)}`);
    return `  ${parts.join(' | ')}`;
  });

  const bins = cap?.binaries;
  const readiness = [
    `ffmpeg ${yesNo(bins?.ffmpeg)}`,
    `ffprobe ${yesNo(bins?.ffprobe)}`,
    `yt-dlp ${yesNo(bins?.ytDlp)}`,
    `Gemini key for Lyria BGM ${yesNo(cap?.hasGeminiAudioKey)}`,
  ].join(', ');

  const sourceVideo = job.sourceVideoPath
    ? 'downloaded/local file available'
    : job.sourceType === 'youtube'
      ? 'not downloaded yet (downloaded automatically by the first render, needs yt-dlp)'
      : 'missing';

  const renderHow = input.canRender
    ? 'Rendering and audio mixing run through your render_clips / mix_clip_audio tools (or the user\'s "Render Clip MP4", "Render All", "Mix BGM + SFX", "Add SFX (Free)" buttons in the clip panel). No other approval or save step exists.'
    : 'Rendering runs through the "Render Clip MP4" / "Render All" buttons and audio through "Mix BGM + SFX" / "Add SFX (Free)" in the clip panel.';

  return `CLIPPER STATE (ground truth read from Axon right now — the only source for clip ids, statuses, files and readiness; it overrides anything said earlier in the chat):
- Job: "${oneLine(signal.title ?? job.sourceInput, 100)}" — ${JOB_STATUS_TEXT[signal.status]}
- Source: ${job.sourceType} (${oneLine(job.sourceInput, 160)}) | source video: ${sourceVideo}
- Transcript: ${TRANSCRIPT_TEXT[job.transcriptSource] ?? job.transcriptSource}, ${job.transcriptSegments.length} segments (finished; never tell the user to wait for transcription)
- Output: aspect ${job.aspectRatio}, burn subtitles ${job.burnSubtitles ? 'on' : 'off'}${job.width && job.height ? ` | source ${job.width}x${job.height}` : ''}${input.clipsDir ? ` | rendered files folder: ${input.clipsDir}` : ''}${job.previewFrame ? `
- Preview frame: grid frame at ${job.previewFrame.atSec}s is shown in the clip panel` : ''}
- Readiness: ${readiness}
- Clips (${job.clips.length}):
${clipLines.join('\n') || '  (none yet)'}
- How it works: clip edits you output as the JSON array are saved immediately (no draft state, no "save clip list" step). ${renderHow}${
    input.linkedClipJobs && input.linkedClipJobs.length > 0
      ? `\n- Jobs started from this session (separate Clipper sessions; act on them here by passing jobId = the session id to the clip tools):\n${linkedJobLines(input.linkedClipJobs)}`
      : ''
  }`;
}

function describeAction(a: PendingActionRecord): string {
  const p = a.payload ?? {};
  const detail =
    p.command
      ? ` \`${oneLine(String(p.command), 120)}\``
      : p.skillSlug
        ? ` (${p.skillSlug})`
        : p.mcpTool
          ? ` (${p.mcpServerName ?? ''} ${p.mcpTool})`
          : p.mcpNewServer
            ? ` (MCP server "${p.mcpNewServer.name}")`
            : '';
  return `  - [${a.status}] ${oneLine(a.title, 80)}${detail} (id ${a.id})`;
}

export function buildChatStateBlock(input: {
  skillsDir: string;
  pendingActions: PendingActionRecord[];
  linkedClipJobs?: SignalRecord[];
}): string {
  const recent = input.pendingActions.slice(-8);
  const actions =
    recent.length > 0 ? recent.map(describeAction).join('\n') : '  - none in this session';
  const jobs = input.linkedClipJobs ?? [];
  const jobLines = jobs.length > 0 ? linkedJobLines(jobs) : '  - none';
  return `AXON STATE (ground truth read from Axon right now; it overrides anything said earlier in the chat):
- Skills folder: ${input.skillsDir} (each skill is <folder>/<slug>/SKILL.md). Enabled skills are listed under Runtime Capabilities.
- Approval cards in this session (oldest first, latest 8):
${actions}
- Clipper jobs started from this chat (newest first; act on them with the Clipper tools by passing jobId = the session id; the user can preview them with "Open in Clipper →" on their card):
${jobLines}`;
}
