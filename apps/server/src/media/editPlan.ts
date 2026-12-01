import type { ClipStyle, ClipTransition, TranscriptSegment, TranscriptWord, VideoClipCandidate } from '@agentapp/shared';
import { wordsOfSegment } from './subtitles.js';

/**
 * Turns a clip (one range or a list of pieces) plus its pacing recipe into the exact pieces to
 * render: pauses cut out, a zoom per piece, and the transition into each piece. Pure function,
 * so the same plan drives the render, the captions and the state shown to the model.
 */

export interface PlannedCut {
  startSec: number;
  endSec: number;
  /** Punch-in for this piece (1 = none). */
  zoom: number;
  /** Transition into this piece (the first piece is always 'cut'). */
  transition: ClipTransition;
}

export interface ClipEditPlan {
  cuts: PlannedCut[];
  /** Length of the finished clip. */
  durationSec: number;
  /** Output times where a piece starts (after the first). */
  joinsAt: number[];
}

const MAX_PIECES = 40;
const MIN_PIECE_SEC = 0.35;
const LEAD_PAD = 0.12;
const TAIL_PAD = 0.18;

/** Reactions worth a punch-in. English + Indonesian, lowercase, letters only. */
const REACTION_WORDS = new Set([
  'oh', 'ohh', 'omg', 'gosh', 'wow', 'whoa', 'woah', 'wait', 'nope', 'yo', 'bro', 'dude',
  'holy', 'dang', 'damn', 'yay', 'insane', 'crazy',
  'anjir', 'anjay', 'astaga', 'gila', 'waduh', 'wah', 'buset', 'mampus', 'woi',
]);

const norm = (t: string) => t.toLowerCase().replace(/[^a-z']/g, '');

/** True when the words read like a reaction: "!" or a reaction word or a SHOUTED word. */
export function isReaction(words: TranscriptWord[]): boolean {
  return words.some(
    (w) =>
      /!/.test(w.text) ||
      REACTION_WORDS.has(norm(w.text)) ||
      (w.text.replace(/[^A-Za-z]/g, '').length >= 3 && /^[^a-z]*$/.test(w.text) && /[A-Z]/.test(w.text))
  );
}

function wordsIn(allWords: TranscriptWord[], startSec: number, endSec: number): TranscriptWord[] {
  return allWords.filter((w) => w.startSec >= startSec - 0.05 && w.startSec < endSec - 0.05);
}

/** Splits one range at pauses between words longer than gapSec. No words = the range as is. */
export function splitOnSilences(
  range: { startSec: number; endSec: number },
  allWords: TranscriptWord[],
  gapSec: number
): Array<{ startSec: number; endSec: number }> {
  const words = wordsIn(allWords, range.startSec, range.endSec);
  if (words.length === 0) return [{ startSec: range.startSec, endSec: range.endSec }];
  const groups: TranscriptWord[][] = [[words[0]]];
  for (let i = 1; i < words.length; i++) {
    const prev = groups[groups.length - 1];
    if (words[i].startSec - prev[prev.length - 1].endSec > gapSec) groups.push([words[i]]);
    else prev.push(words[i]);
  }
  const pieces: Array<{ startSec: number; endSec: number }> = [];
  for (const g of groups) {
    const startSec = Math.max(range.startSec, g[0].startSec - LEAD_PAD);
    const endSec = Math.min(range.endSec, g[g.length - 1].endSec + TAIL_PAD);
    const last = pieces[pieces.length - 1];
    if (last && startSec <= last.endSec) last.endSec = Math.max(last.endSec, endSec);
    else if (endSec - startSec >= MIN_PIECE_SEC) pieces.push({ startSec, endSec });
    else if (last) last.endSec = Math.max(last.endSec, endSec);
    else pieces.push({ startSec, endSec: Math.min(range.endSec, startSec + MIN_PIECE_SEC) });
  }
  return pieces;
}

/** The pieces a clip renders as. A plain clip without pacing is one piece at zoom 1. */
export function planClipEdit(
  clip: Pick<VideoClipCandidate, 'startSec' | 'endSec' | 'cuts'>,
  style: ClipStyle | null | undefined,
  segments: TranscriptSegment[]
): ClipEditPlan {
  const pacing = style?.pacing ?? null;
  const base =
    clip.cuts && clip.cuts.length > 0
      ? clip.cuts
      : [{ startSec: clip.startSec, endSec: clip.endSec, zoom: null, transition: null }];
  const allWords = segments.flatMap((s) => wordsOfSegment(s)).sort((a, b) => a.startSec - b.startSec);

  type Draft = { startSec: number; endSec: number; zoom: number | null; transition: ClipTransition };
  const drafts: Draft[] = [];
  base.forEach((b, i) => {
    const prev = base[i - 1];
    // A jump = the next piece does not simply continue where the last one stopped.
    const jumped = prev ? b.startSec < prev.endSec - 0.05 || b.startSec - prev.endSec > 2 : false;
    const into: ClipTransition = b.transition ?? (i === 0 ? 'cut' : jumped ? pacing?.jumpTransition ?? 'cut' : 'cut');
    let pieces = pacing?.trimSilences ? splitOnSilences(b, allWords, pacing.silenceGapSec) : [{ startSec: b.startSec, endSec: b.endSec }];
    if (drafts.length + pieces.length > MAX_PIECES) pieces = [{ startSec: b.startSec, endSec: b.endSec }];
    pieces.forEach((p, k) =>
      drafts.push({ ...p, zoom: b.zoom ?? null, transition: k === 0 ? into : 'cut' })
    );
  });
  if (drafts.length > 0) drafts[0].transition = 'cut';

  const rhythm = pacing?.zoomRhythm ?? [];
  let t = 0;
  const joinsAt: number[] = [];
  let prevZoom: number | null = null;
  const cuts: PlannedCut[] = drafts.map((d, i) => {
    let zoom = d.zoom;
    if (zoom === null) {
      if (pacing?.punchInZoom && isReaction(wordsIn(allWords, d.startSec, d.endSec))) zoom = pacing.punchInZoom;
      else zoom = rhythm.length > 0 ? rhythm[i % rhythm.length] : 1;
      // The zoom change is what hides a jump cut: never repeat the previous piece's zoom.
      if (zoom === prevZoom && rhythm.length > 0) zoom = rhythm.find((z) => z !== prevZoom) ?? zoom;
    }
    prevZoom = zoom;
    if (i > 0) joinsAt.push(Number(t.toFixed(3)));
    t += d.endSec - d.startSec;
    return {
      startSec: Number(d.startSec.toFixed(3)),
      endSec: Number(d.endSec.toFixed(3)),
      zoom: Number(zoom.toFixed(3)),
      transition: d.transition,
    };
  });
  return { cuts, durationSec: Number(t.toFixed(3)), joinsAt };
}

/** True when the plan needs the multi-piece renderer (not a plain single-range render). */
export function needsMultiCutRender(plan: ClipEditPlan): boolean {
  return plan.cuts.length > 1 || plan.cuts.some((c) => Math.abs(c.zoom - 1) > 0.001);
}

/** Short human line for state blocks: "5 pieces, 18.4s, zoom 1.08/1.22, 2 zoom_ghost". */
export function describePlan(plan: ClipEditPlan): string {
  const zooms = [...new Set(plan.cuts.map((c) => c.zoom))].sort((a, b) => a - b);
  const fx = plan.cuts.filter((c) => c.transition !== 'cut');
  const fxCount = new Map<string, number>();
  for (const c of fx) fxCount.set(c.transition, (fxCount.get(c.transition) ?? 0) + 1);
  return [
    `${plan.cuts.length} piece${plan.cuts.length === 1 ? '' : 's'}, ${plan.durationSec.toFixed(1)}s`,
    zooms.length > 1 || zooms[0] !== 1 ? `zoom ${zooms.join('/')}` : '',
    ...[...fxCount].map(([k, n]) => `${n} ${k}`),
  ]
    .filter(Boolean)
    .join(', ');
}
