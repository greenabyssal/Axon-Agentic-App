import { useRef, useState, type PointerEvent } from 'react';
import { Crosshair, Image as ImageIcon, Loader2, ScanFace } from 'lucide-react';
import type { ClipRect, SignalRecord } from '@agentapp/shared';
import { api } from '../lib/api';
import { formatDurationSec } from '../lib/format';

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
const round3 = (n: number) => Number(n.toFixed(3));

/**
 * Facecam box for a Clipper job: detect it automatically, or drag a box on a source frame.
 * Either way it is saved on every clip directly (no model in between). The job updates arrive
 * over the WebSocket, so this component only calls the API.
 */
export function FacecamPicker({ signal }: { signal: SignalRecord }) {
  const job = signal.videoJob!;
  const current = job.clips.find((c) => c.style?.facecam)?.style?.facecam ?? null;
  const [busy, setBusy] = useState<'detect' | 'frame' | 'save' | null>(null);
  const [note, setNote] = useState<{ text: string; tone: 'ok' | 'warn' } | null>(null);
  const [drag, setDrag] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);

  const run = async (kind: 'detect' | 'frame', fn: () => Promise<void>) => {
    setBusy(kind);
    setNote(null);
    try {
      await fn();
    } catch (err) {
      setNote({ text: err instanceof Error ? err.message : String(err), tone: 'warn' });
    } finally {
      setBusy(null);
    }
  };

  const detect = () =>
    run('detect', async () => {
      const res = await api.detectFacecam(signal.id);
      setNote(
        res.found
          ? {
              text: `Facecam found (${Math.round((res.confidence ?? 0) * 100)}% sure)${res.saved ? ' and saved for every clip' : ', not saved: a clip is rendering'}. Check the box; drag a new one if it is off.`,
              tone: 'ok',
            }
          : { text: 'No facecam frame found. Drag a box around the facecam on the picture.', tone: 'warn' }
      );
    });

  const grabFrame = () => run('frame', async () => void (await api.grabPreviewFrame(signal.id)));

  const pointAt = (e: PointerEvent<HTMLDivElement>) => {
    const r = boxRef.current!.getBoundingClientRect();
    return { x: clamp01((e.clientX - r.left) / r.width), y: clamp01((e.clientY - r.top) / r.height) };
  };
  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    if (busy) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const p = pointAt(e);
    setDrag({ x0: p.x, y0: p.y, x1: p.x, y1: p.y });
  };
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag) return;
    const p = pointAt(e);
    setDrag({ ...drag, x1: p.x, y1: p.y });
  };
  const onUp = async () => {
    if (!drag) return;
    const rect: ClipRect = {
      x: round3(Math.min(drag.x0, drag.x1)),
      y: round3(Math.min(drag.y0, drag.y1)),
      w: round3(Math.abs(drag.x1 - drag.x0)),
      h: round3(Math.abs(drag.y1 - drag.y0)),
    };
    setDrag(null);
    if (rect.w < 0.03 || rect.h < 0.03) return; // a click, not a box
    setBusy('save');
    setNote(null);
    try {
      await api.setFacecam(signal.id, rect);
      setNote({ text: 'Facecam saved for every clip. Render again to see it.', tone: 'ok' });
    } catch (err) {
      setNote({ text: err instanceof Error ? err.message : String(err), tone: 'warn' });
    } finally {
      setBusy(null);
    }
  };

  const shown: ClipRect | null = drag
    ? { x: Math.min(drag.x0, drag.x1), y: Math.min(drag.y0, drag.y1), w: Math.abs(drag.x1 - drag.x0), h: Math.abs(drag.y1 - drag.y0) }
    : current;
  const btn =
    'inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1 text-[11px] font-medium text-zinc-200 hover:border-emerald-500/60 disabled:opacity-50';

  return (
    <div className="mb-3 rounded-lg border border-zinc-800 bg-zinc-900/40 p-2 text-xs">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[11px] font-medium text-zinc-300">
          <Crosshair className="h-3.5 w-3.5 text-cyan-400" />
          Facecam {current ? <span className="text-zinc-500">set</span> : <span className="text-amber-400">not set</span>}
        </div>
        <div className="flex gap-1.5">
          <button type="button" className={btn} disabled={Boolean(busy)} onClick={() => void detect()}>
            {busy === 'detect' ? <Loader2 className="h-3 w-3 animate-spin" /> : <ScanFace className="h-3 w-3" />}
            Detect
          </button>
          <button type="button" className={btn} disabled={Boolean(busy)} onClick={() => void grabFrame()}>
            {busy === 'frame' ? <Loader2 className="h-3 w-3 animate-spin" /> : <ImageIcon className="h-3 w-3" />}
            {job.previewFrame ? 'New frame' : 'Show frame'}
          </button>
        </div>
      </div>

      {job.previewFrame ? (
        <>
          <div
            ref={boxRef}
            className="relative cursor-crosshair touch-none select-none"
            onPointerDown={onDown}
            onPointerMove={onMove}
            onPointerUp={() => void onUp()}
            onPointerCancel={() => setDrag(null)}
          >
            <img
              src={api.getPreviewFrameUrl(signal.id, job.previewFrame.atSec, signal.updatedAt)}
              alt="Source frame: drag a box around the facecam"
              draggable={false}
              className="w-full rounded border border-zinc-800"
            />
            {shown && (
              <div
                className={`pointer-events-none absolute border-2 ${drag ? 'border-emerald-400 bg-emerald-400/15' : 'border-cyan-400 bg-cyan-400/10'}`}
                style={{
                  left: `${shown.x * 100}%`,
                  top: `${shown.y * 100}%`,
                  width: `${shown.w * 100}%`,
                  height: `${shown.h * 100}%`,
                }}
              />
            )}
            {busy === 'save' && (
              <div className="absolute inset-0 flex items-center justify-center rounded bg-zinc-950/50">
                <Loader2 className="h-4 w-4 animate-spin text-emerald-300" />
              </div>
            )}
          </div>
          <p className="mt-1 text-[11px] text-zinc-500">
            Frame @ {formatDurationSec(job.previewFrame.atSec)}. Drag a box around the facecam to set it for every clip.
          </p>
        </>
      ) : (
        <p className="text-[11px] text-zinc-500">Press Detect, or Show frame and drag a box around the facecam.</p>
      )}
      {note && <p className={`mt-1 text-[11px] ${note.tone === 'ok' ? 'text-emerald-300' : 'text-amber-300'}`}>{note.text}</p>}
    </div>
  );
}
