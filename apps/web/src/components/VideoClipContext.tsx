import { useState } from 'react';
import { Download, Film, Loader2, Music2, Play, Sparkles, Volume2 } from 'lucide-react';
import type { ClipStyle, MixClipAudioInput, SignalRecord, VideoClipCandidate } from '@agentapp/shared';
import { api } from '../lib/api';
import { formatDurationSec } from '../lib/format';

const CAPTION_TEXT: Record<string, string> = {
  word_pop: 'Word captions',
  sentence: 'Sentence captions',
  off: 'No captions',
};

function styleChips(style: ClipStyle, burnSubtitles: boolean): string[] {
  const chips = [style.layout === 'split_facecam' ? 'Facecam split' : 'Center crop'];
  if (style.layout === 'split_facecam' && !style.facecam) chips.push('Facecam not set');
  chips.push(CAPTION_TEXT[style.captionStyle ?? (burnSubtitles ? 'sentence' : 'off')]);
  if (style.zoom > 1.001) chips.push(`Zoom ${style.zoom}x`);
  return chips;
}

/** Changes whenever the render inputs change, so the player never shows a cached old MP4. */
function renderKey(clip: VideoClipCandidate): string {
  const raw = `${clip.startSec}|${clip.endSec}|${JSON.stringify(clip.style ?? null)}`;
  let h = 0;
  for (let i = 0; i < raw.length; i++) h = (h * 31 + raw.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

interface VideoClipContextProps {
  signal: SignalRecord;
  onRenderClip: (signalId: string, clipId: string) => Promise<void>;
  onRenderAll: (signalId: string) => Promise<void>;
  onMixClipAudio: (
    signalId: string,
    clipId: string,
    input?: Partial<MixClipAudioInput>
  ) => Promise<void>;
}

export function VideoClipContext({
  signal,
  onRenderClip,
  onRenderAll,
  onMixClipAudio,
}: VideoClipContextProps) {
  const [showTranscript, setShowTranscript] = useState(false);
  const [renderingAll, setRenderingAll] = useState(false);
  const [mixingClipId, setMixingClipId] = useState<string | null>(null);
  const [mixRevision, setMixRevision] = useState<Record<string, number>>({});

  const job = signal.videoJob;
  if (!job) {
    return (
      <aside className="flex h-full items-center justify-center border-l border-zinc-800/80 bg-zinc-950/75 p-6 text-center text-xs text-zinc-500 backdrop-blur-md">
        No video metadata available yet.
      </aside>
    );
  }

  const hasUnrendered = job.clips.some((c) => c.status !== 'ready');

  const handleRenderAll = async () => {
    setRenderingAll(true);
    try {
      await onRenderAll(signal.id);
    } finally {
      setRenderingAll(false);
    }
  };

  return (
    <aside className="flex h-full flex-col overflow-y-auto border-l border-zinc-800/80 bg-zinc-950/75 p-3.5 backdrop-blur-md">
      <div className="mb-3 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="truncate text-sm font-semibold text-zinc-100">
            {signal.title ?? 'Video Clip Job'}
          </h2>
          <p className="text-xs text-zinc-400">
            {job.sourceType === 'youtube' ? 'YouTube' : 'Local Video'} ·{' '}
            {job.aspectRatio} {job.burnSubtitles ? '· Burn Subs' : ''}
          </p>
        </div>

        {job.clips.length > 0 && hasUnrendered && (
          <button
            type="button"
            disabled={renderingAll}
            onClick={() => void handleRenderAll()}
            className="inline-flex shrink-0 items-center gap-1 rounded-md bg-emerald-500 px-2.5 py-1 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50"
          >
            {renderingAll ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Film className="h-3 w-3" />
            )}
            Render All
          </button>
        )}
      </div>

      <div className="mb-3 grid grid-cols-2 gap-2 text-xs">
        <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-2">
          <div className="text-[11px] text-zinc-500">Duration</div>
          <div className="font-semibold text-zinc-100">{formatDurationSec(job.durationSec)}</div>
        </div>
        <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-2">
          <div className="text-[11px] text-zinc-500">Transcript</div>
          <div className="font-semibold text-zinc-100">{job.transcriptSource}</div>
        </div>
      </div>

      {job.customPrompt && (
        <div className="mb-3 rounded-lg border border-emerald-500/25 bg-emerald-500/5 p-2 text-xs">
          <div className="mb-0.5 text-[11px] font-medium text-emerald-300">Job Prompt</div>
          <p className="whitespace-pre-wrap text-[11px] text-zinc-300">{job.customPrompt}</p>
        </div>
      )}

      {job.transcriptSegments.length > 0 && (
        <div className="mb-3 rounded-lg border border-zinc-800 bg-zinc-900/40 p-2 text-xs">
          <button
            type="button"
            onClick={() => setShowTranscript((v) => !v)}
            className="flex w-full items-center justify-between text-left font-medium text-zinc-300"
          >
            <span>Transcript ({job.transcriptSegments.length} segments)</span>
            <span className="text-[11px] text-emerald-400">
              {showTranscript ? 'Hide' : 'Show'}
            </span>
          </button>
          {showTranscript && (
            <div className="mt-2 max-h-40 space-y-1 overflow-y-auto text-[11px] text-zinc-400">
              {job.transcriptSegments.slice(0, 80).map((seg, i) => (
                <div key={i}>
                  <span className="font-mono text-zinc-500">
                    [{formatDurationSec(seg.startSec)}]
                  </span>{' '}
                  {seg.text}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {job.previewFrame && (
        <div className="mb-3 rounded-lg border border-zinc-800 bg-zinc-900/40 p-2 text-xs">
          <div className="mb-1 text-[11px] font-medium text-zinc-300">
            Preview frame @ {formatDurationSec(job.previewFrame.atSec)} (grid 10x10: columns left to right, rows top to bottom)
          </div>
          <img
            src={api.getPreviewFrameUrl(signal.id, job.previewFrame.atSec)}
            alt="Source frame with a 10 by 10 grid"
            className="w-full rounded border border-zinc-800"
          />
        </div>
      )}

      <div className="space-y-2.5">
        <h3 className="flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-zinc-400 uppercase">
          <Sparkles className="h-3.5 w-3.5 text-amber-400" />
          Suggested Clips ({job.clips.length})
        </h3>

        {job.clips.length === 0 ? (
          <div className="rounded-lg border border-dashed border-zinc-800 p-4 text-xs text-zinc-500">
            {signal.status === 'analyzing'
              ? 'AI is scanning the transcript for viral moments…'
              : 'No clip candidates parsed yet.'}
          </div>
        ) : (
          job.clips.map((clip) => (
            <div
              key={clip.id}
              className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-900/70 p-3 text-xs"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="font-semibold text-zinc-100">{clip.title}</div>
                <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300">
                  Score {clip.score}
                </span>
              </div>

              <div className="font-mono text-[11px] text-emerald-400">
                {formatDurationSec(clip.startSec)} → {formatDurationSec(clip.endSec)} (
                {Math.round(clip.endSec - clip.startSec)}s)
              </div>

              <p className="text-[11px] text-zinc-400">{clip.hookReason}</p>

              {clip.style && (
                <div className="space-y-1">
                  <div className="flex flex-wrap gap-1">
                    {styleChips(clip.style, job.burnSubtitles).map((chip) => (
                      <span
                        key={chip}
                        className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                          chip === 'Facecam not set'
                            ? 'bg-rose-500/15 text-rose-300'
                            : 'bg-sky-500/15 text-sky-300'
                        }`}
                      >
                        {chip}
                      </span>
                    ))}
                  </div>
                  {clip.style.hookTitle && (
                    <div className="text-[11px] text-zinc-300">Title: {clip.style.hookTitle}</div>
                  )}
                </div>
              )}

              {clip.audioPlan && (
                <div className="space-y-1 rounded-lg border border-zinc-800 bg-zinc-950/70 p-2 text-[11px] text-zinc-300">
                  {clip.audioPlan.bgm && (
                    <div className="flex items-start gap-1.5">
                      <Music2 className="mt-0.5 h-3 w-3 shrink-0 text-emerald-400" />
                      <span className="line-clamp-2">
                        BGM ({clip.audioPlan.bgm.model}): {clip.audioPlan.bgm.prompt}
                      </span>
                    </div>
                  )}
                  {clip.audioPlan.sfx.length > 0 && (
                    <div className="flex items-start gap-1.5">
                      <Volume2 className="mt-0.5 h-3 w-3 shrink-0 text-amber-400" />
                      <span>
                        SFX:{' '}
                        {clip.audioPlan.sfx
                          .map((s) => `${s.preset}@${s.atSec}s`)
                          .join(', ')}
                      </span>
                    </div>
                  )}
                </div>
              )}

              {clip.errorMessage && (
                <p className="whitespace-pre-wrap rounded bg-rose-950/60 px-2 py-1 text-[11px] text-rose-300">
                  {clip.errorMessage}
                </p>
              )}

              {clip.status === 'ready' ? (
                <div className="space-y-2">
                  <video
                    key={`${clip.id}-${renderKey(clip)}-${mixRevision[clip.id] ?? 0}-${clip.audioMixed ? 'm' : 'r'}`}
                    controls
                    preload="metadata"
                    src={`${api.getClipFileUrl(signal.id, clip.id)}?v=${renderKey(clip)}-${mixRevision[clip.id] ?? 0}`}
                    className="max-h-56 w-full rounded-lg border border-zinc-800 bg-black"
                  />
                  <div className="flex flex-wrap items-center gap-1.5">
                    {clip.audioMixed && (
                      <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
                        Audio Mixed
                      </span>
                    )}
                    <button
                      type="button"
                      disabled={mixingClipId === clip.id}
                      onClick={async () => {
                        setMixingClipId(clip.id);
                        try {
                          await onMixClipAudio(signal.id, clip.id, {
                            includeBgm: Boolean(clip.audioPlan?.bgm),
                            includeSfx: true,
                          });
                          setMixRevision((r) => ({ ...r, [clip.id]: (r[clip.id] ?? 0) + 1 }));
                        } finally {
                          setMixingClipId(null);
                        }
                      }}
                      className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg border border-zinc-700 bg-zinc-950 px-2 py-1 text-[11px] font-medium text-zinc-200 hover:border-emerald-500/50 disabled:opacity-50"
                    >
                      {mixingClipId === clip.id ? (
                        <Loader2 className="h-3 w-3 animate-spin text-amber-400" />
                      ) : (
                        <Music2 className="h-3 w-3 text-emerald-400" />
                      )}
                      {clip.audioPlan?.bgm ? 'Mix BGM + SFX' : 'Add SFX (Free)'}
                    </button>
                    {clip.audioPlan?.bgm && (
                      <button
                        type="button"
                        disabled={mixingClipId === clip.id}
                        onClick={async () => {
                          setMixingClipId(clip.id);
                          try {
                            await onMixClipAudio(signal.id, clip.id, {
                              includeBgm: false,
                              includeSfx: true,
                            });
                            setMixRevision((r) => ({ ...r, [clip.id]: (r[clip.id] ?? 0) + 1 }));
                          } finally {
                            setMixingClipId(null);
                          }
                        }}
                        className="rounded-lg border border-zinc-800 bg-zinc-950 px-2 py-1 text-[11px] text-zinc-400 hover:border-zinc-700 hover:text-zinc-200 disabled:opacity-50"
                      >
                        SFX Only
                      </button>
                    )}
                  </div>
                  <a
                    href={api.getClipFileUrl(signal.id, clip.id, true)}
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 font-semibold text-zinc-950 hover:bg-emerald-400"
                  >
                    <Download className="h-3.5 w-3.5" />
                    Download MP4
                  </a>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={clip.status === 'rendering'}
                  onClick={() => void onRenderClip(signal.id, clip.id)}
                  className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 font-medium text-zinc-200 hover:border-emerald-500/50 hover:bg-zinc-900 disabled:opacity-50"
                >
                  {clip.status === 'rendering' ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-400" />
                      Rendering MP4…
                    </>
                  ) : (
                    <>
                      <Play className="h-3.5 w-3.5 text-emerald-400" />
                      Render Clip MP4
                    </>
                  )}
                </button>
              )}
            </div>
          ))
        )}
      </div>
    </aside>
  );
}
