import type { CaptionOptions, CaptionStyle, TranscriptSegment, TranscriptWord } from '@agentapp/shared';
import { isReaction } from './editPlan.js';
import { CAPTION_FONT_FAMILY, emojiFile, emojiForWord, normalizeWord } from './emojiAssets.js';

function parseTimecode(raw: string): number | null {
  const clean = raw.trim().replace(',', '.');
  const parts = clean.split(':').map((p) => Number(p));
  if (parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 3) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  if (parts.length === 2) {
    return parts[0] * 60 + parts[1];
  }
  return null;
}

function formatSrtTimestamp(sec: number): string {
  const clamped = Math.max(0, sec);
  const totalMs = Math.round(clamped * 1000);
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const s = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(
    2,
    '0'
  )},${String(ms).padStart(3, '0')}`;
}

function formatMmSs(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

const INLINE_TS_RE = /<(\d{1,2}:\d{2}:\d{2}[.,]\d{3})>/;

/**
 * YouTube auto-captions ("rolling" VTT): every cue repeats the previous line and adds the new
 * words on its last line, each word stamped with an inline <hh:mm:ss.mmm> tag. Reading the cues
 * as plain text duplicates every sentence, so this keeps only the new words with their timing
 * and regroups them into sentence-sized segments.
 */
function parseYoutubeWordVtt(raw: string): TranscriptSegment[] {
  // Cues are read timing line to timing line: their text may contain blank lines.
  const allLines = raw.replace(/^\uFEFF/, '').split(/\r?\n/);
  const cues: Array<{ timing: string; text: string[] }> = [];
  for (const line of allLines) {
    if (line.includes('-->')) cues.push({ timing: line, text: [] });
    else if (cues.length > 0 && line.trim()) cues.at(-1)!.text.push(line.trim());
  }
  const words: TranscriptWord[] = [];
  for (const cue of cues) {
    const [startRaw, endRawWithMeta] = cue.timing.split('-->');
    const cueStart = parseTimecode(startRaw);
    const cueEnd = parseTimecode(endRawWithMeta.trim().split(/\s+/)[0] ?? '');
    if (cueStart === null || cueEnd === null || cueEnd - cueStart < 0.05) continue;
    const newLine = cue.text.at(-1);
    if (!newLine) continue;

    // Split "Oh my<00:00:06.200><c> it's</c>" into timed pieces.
    const pieces: Array<{ at: number; text: string }> = [];
    let rest = newLine;
    let at = cueStart;
    for (;;) {
      const m = INLINE_TS_RE.exec(rest);
      const chunk = m ? rest.slice(0, m.index) : rest;
      pieces.push({ at, text: chunk.replace(/<[^>]+>/g, ' ') });
      if (!m) break;
      at = parseTimecode(m[1]) ?? at;
      rest = rest.slice(m.index + m[0].length);
    }
    for (let p = 0; p < pieces.length; p++) {
      const tokens = pieces[p].text.split(/\s+/).filter(Boolean);
      if (tokens.length === 0) continue;
      const pieceEnd = pieces[p + 1]?.at ?? cueEnd;
      const span = Math.max(0.05, pieceEnd - pieces[p].at);
      tokens.forEach((t, i) => {
        words.push({
          startSec: pieces[p].at + (span * i) / tokens.length,
          endSec: 0,
          text: t,
        });
      });
    }
    // Word ends: the next word's start, capped so the last word of a cue does not linger.
    const last = words.at(-1);
    if (last) last.endSec = Math.min(cueEnd, last.startSec + 1);
  }
  for (let i = 0; i < words.length - 1; i++) {
    const next = words[i + 1].startSec;
    if (!words[i].endSec || words[i].endSec > next || next - words[i].startSec < 1) {
      words[i].endSec = Math.min(next, words[i].startSec + 1);
    }
  }
  for (const w of words) {
    w.startSec = round3(w.startSec);
    w.endSec = round3(Math.max(w.endSec, w.startSec + 0.05));
  }
  return groupWordsIntoSegments(words);
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** Sentence-sized segments: break on . ? ! , on a pause longer than 0.8s, or after 12 words. */
export function groupWordsIntoSegments(words: TranscriptWord[]): TranscriptSegment[] {
  const segments: TranscriptSegment[] = [];
  let cur: TranscriptWord[] = [];
  const flush = () => {
    if (cur.length === 0) return;
    segments.push({
      startSec: cur[0].startSec,
      endSec: cur.at(-1)!.endSec,
      text: cur.map((w) => w.text).join(' '),
      words: cur,
    });
    cur = [];
  };
  for (const w of words) {
    const prev = cur.at(-1);
    if (prev && w.startSec - prev.endSec > 0.8) flush();
    cur.push(w);
    if (/[.?!]["')\]]*$/.test(w.text) || cur.length >= 12) flush();
  }
  flush();
  return segments;
}

export function parseSubtitles(raw: string): TranscriptSegment[] {
  if (INLINE_TS_RE.test(raw)) {
    const timed = parseYoutubeWordVtt(raw);
    if (timed.length > 0) return timed;
  }
  const blocks = raw
    .replace(/\r\n/g, '\n')
    .replace(/^\uFEFF/, '')
    .split(/\n{2,}/);

  const segments: TranscriptSegment[] = [];
  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) continue;
    if (lines[0].startsWith('WEBVTT') || lines[0].startsWith('NOTE') || lines[0].startsWith('STYLE')) {
      continue;
    }

    const timeLineIdx = lines.findIndex((l) => l.includes('-->'));
    if (timeLineIdx === -1) continue;

    const [startRaw, endRawWithMeta] = lines[timeLineIdx].split('-->');
    const endRaw = endRawWithMeta.trim().split(/\s+/)[0] ?? '';
    const startSec = parseTimecode(startRaw);
    const endSec = parseTimecode(endRaw);
    if (startSec === null || endSec === null || endSec <= startSec) continue;

    const text = lines
      .slice(timeLineIdx + 1)
      .join(' ')
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) continue;

    const prev = segments.at(-1);
    if (prev && prev.text === text) {
      prev.endSec = Math.max(prev.endSec, endSec);
      continue;
    }
    segments.push({ startSec, endSec, text });
  }
  return segments;
}

export function parsePlainTranscript(
  raw: string,
  fallbackDurationSec: number
): TranscriptSegment[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.includes('-->')) {
    return parseSubtitles(trimmed);
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const stamped: Array<{ startSec: number; text: string }> = [];
  const lineRe = /^\[?(\d{1,2}:\d{2}(?::\d{2})?)\]?\s+(.+)$/;
  for (const line of lines) {
    const m = lineRe.exec(line);
    if (!m) continue;
    const sec = parseTimecode(m[1]);
    if (sec !== null) {
      stamped.push({ startSec: sec, text: m[2].trim() });
    }
  }

  if (stamped.length > 0) {
    return stamped.map((item, idx) => {
      const nextStart = stamped[idx + 1]?.startSec;
      const endSec =
        nextStart !== undefined && nextStart > item.startSec
          ? nextStart
          : Math.max(item.startSec + 5, fallbackDurationSec);
      return { startSec: item.startSec, endSec, text: item.text };
    });
  }

  return [
    {
      startSec: 0,
      endSec: Math.max(30, fallbackDurationSec),
      text: lines.join(' '),
    },
  ];
}

export function segmentsToSrt(
  segments: TranscriptSegment[],
  clipStartSec: number,
  clipEndSec: number
): string {
  const overlapping = segments.filter(
    (s) => s.endSec > clipStartSec && s.startSec < clipEndSec && s.text.trim()
  );
  return overlapping
    .map((seg, idx) => {
      const relStart = Math.max(0, seg.startSec - clipStartSec);
      const relEnd = Math.min(clipEndSec - clipStartSec, seg.endSec - clipStartSec);
      if (relEnd <= relStart) return null;
      return `${idx + 1}\n${formatSrtTimestamp(relStart)} --> ${formatSrtTimestamp(relEnd)}\n${seg.text.trim()}`;
    })
    .filter((entry): entry is string => Boolean(entry))
    .join('\n\n');
}

export function formatTranscriptForLlm(
  segments: TranscriptSegment[],
  maxChars = 48000
): string {
  const lines: string[] = [];
  let total = 0;
  for (const seg of segments) {
    const line = `[${formatMmSs(seg.startSec)} - ${formatMmSs(seg.endSec)}] ${seg.text}`;
    if (total + line.length + 1 > maxChars) {
      lines.push('... [transcript truncated at context limit]');
      break;
    }
    lines.push(line);
    total += line.length + 1;
  }
  return lines.join('\n');
}

// --- Word timing, snapping and search ----------------------------------------------------

/** Real word timings when the segment has them, otherwise an even split by character length. */
export function wordsOfSegment(seg: TranscriptSegment): TranscriptWord[] {
  if (seg.words && seg.words.length > 0) return seg.words;
  const tokens = seg.text.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  const span = Math.max(0.1, seg.endSec - seg.startSec);
  const weights = tokens.map((t) => t.length + 1);
  const total = weights.reduce((a, b) => a + b, 0);
  let at = seg.startSec;
  return tokens.map((t, i) => {
    const dur = (span * weights[i]) / total;
    const w = { startSec: at, endSec: at + dur, text: t };
    at += dur;
    return w;
  });
}

/**
 * Moves clip edges onto sentence boundaries: the start goes back to the start of the segment it
 * falls in, the end goes forward to the end of its segment, each by at most maxShiftSec.
 */
export function snapToTranscript(
  startSec: number,
  endSec: number,
  segments: TranscriptSegment[],
  maxShiftSec = 2.5
): { startSec: number; endSec: number } {
  let s = startSec;
  let e = endSec;
  const startSeg = segments.find((g) => g.startSec <= startSec && startSec < g.endSec);
  if (startSeg && startSec - startSeg.startSec <= maxShiftSec) s = startSeg.startSec;
  const endSeg = segments.find((g) => g.startSec < endSec && endSec <= g.endSec);
  if (endSeg && endSeg.endSec - endSec <= maxShiftSec) e = endSeg.endSec;
  if (e <= s) return { startSec, endSec };
  return { startSec: Number(s.toFixed(2)), endSec: Number(e.toFixed(2)) };
}

/**
 * Last sentence end inside (minEnd, maxEnd], so a clip cut to its length limit ends on a full
 * sentence instead of mid-word. Null when no sentence ends in that window.
 */
export function lastSentenceEndWithin(
  segments: TranscriptSegment[],
  minEnd: number,
  maxEnd: number
): number | null {
  let best: number | null = null;
  for (const g of segments) {
    if (g.endSec > minEnd && g.endSec <= maxEnd && (best === null || g.endSec > best)) best = g.endSec;
  }
  return best;
}

/** Transcript lines containing every query word (case/accents ignored), best matches first. */
export function searchTranscript(
  segments: TranscriptSegment[],
  query: string,
  limit = 12
): TranscriptSegment[] {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ');
  const terms = norm(query).split(/\s+/).filter((t) => t.length > 1);
  if (terms.length === 0) return [];
  const scored = segments
    .map((seg) => {
      const text = norm(seg.text);
      const hits = terms.filter((t) => text.includes(t)).length;
      return { seg, hits };
    })
    .filter((x) => x.hits > 0);
  const full = scored.filter((x) => x.hits === terms.length);
  const pool = full.length > 0 ? full : scored.sort((a, b) => b.hits - a.hits);
  return pool.slice(0, limit).map((x) => x.seg);
}

// --- ASS captions + title (libass, burned in by ffmpeg's subtitles filter) ----------------

function formatAssTime(sec: number): string {
  const cs = Math.max(0, Math.round(sec * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  const c = cs % 100;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(c).padStart(2, '0')}`;
}

/** ASS text cannot carry braces or backslashes (they start override tags). */
function escapeAssText(s: string): string {
  return s.replace(/\\/g, '/').replace(/\{/g, '(').replace(/\}/g, ')').replace(/\s+/g, ' ').trim();
}

const ASS_WHITE = '&H00FFFFFF';
const ASS_BLACK = '&H00000000';
/** #E53935 in ASS BGR order. */
const ASS_ACCENT = '&H003539E5';

/** The title text with the highlight words/phrases wrapped in accent-color tags. */
export function highlightAssText(text: string, highlight: string[]): string {
  const plain = escapeAssText(text);
  const ranges: Array<[number, number]> = [];
  const lower = plain.toLowerCase();
  for (const raw of highlight) {
    const phrase = escapeAssText(raw).toLowerCase();
    if (!phrase) continue;
    let from = 0;
    for (;;) {
      const at = lower.indexOf(phrase, from);
      if (at === -1) break;
      const end = at + phrase.length;
      if (!ranges.some(([a, b]) => at < b && end > a)) ranges.push([at, end]);
      from = end;
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  let out = '';
  let pos = 0;
  for (const [a, b] of ranges) {
    out += plain.slice(pos, a) + `{\\c${ASS_ACCENT}&}` + plain.slice(a, b) + `{\\c${ASS_BLACK}&}`;
    pos = b;
  }
  return out + plain.slice(pos);
}

/** Groups words into 1-3 word pops: break on punctuation, pauses, and long pops. */
export function chunkWordsForPop(
  words: TranscriptWord[],
  maxWords = 3,
  maxSpanSec = 1.1,
  /** Times where a chunk must end (the joins of a multi-piece clip). */
  breaks: number[] = []
): TranscriptWord[][] {
  const chunks: TranscriptWord[][] = [];
  let cur: TranscriptWord[] = [];
  const flush = () => {
    if (cur.length) chunks.push(cur);
    cur = [];
  };
  for (const w of words) {
    const prev = cur.at(-1);
    const crossesBreak = prev ? breaks.some((b) => b > prev.startSec + 1e-6 && b <= w.startSec + 1e-6) : false;
    if (prev && (crossesBreak || w.startSec - prev.endSec > 0.35 || w.endSec - cur[0].startSec > maxSpanSec)) flush();
    cur.push(w);
    // Punctuation ends a chunk, unless that would flash a word for less than ~0.3s.
    const span = w.endSec - cur[0].startSec;
    if (cur.length >= maxWords || (/[.,?!;:]["')\]]*$/.test(w.text) && span >= 0.3)) flush();
  }
  flush();
  return chunks;
}

/**
 * Moves the transcript onto the timeline of a multi-piece clip: words inside each source range,
 * shifted so the pieces play back to back from 0. Also returns where each piece starts.
 */
export function remapSegmentsToCuts(
  segments: TranscriptSegment[],
  cuts: Array<{ startSec: number; endSec: number }>
): { segments: TranscriptSegment[]; breaks: number[]; durationSec: number } {
  const out: TranscriptSegment[] = [];
  const breaks: number[] = [];
  let at = 0;
  for (const cut of cuts) {
    if (at > 0) breaks.push(Number(at.toFixed(3)));
    const words = segments
      .filter((s) => s.endSec > cut.startSec && s.startSec < cut.endSec)
      .flatMap((s) => wordsOfSegment(s))
      // A word belongs to a piece when it starts inside it with time left to be heard.
      .filter((w) => w.startSec >= cut.startSec - 0.05 && w.startSec < cut.endSec - 0.12)
      .map((w) => ({
        startSec: Number((Math.max(w.startSec, cut.startSec) - cut.startSec + at).toFixed(3)),
        endSec: Number((Math.min(w.endSec, cut.endSec) - cut.startSec + at).toFixed(3)),
        text: w.text,
      }))
      .filter((w) => w.endSec > w.startSec);
    if (words.length > 0) {
      out.push({
        startSec: words[0].startSec,
        endSec: words[words.length - 1].endSec,
        text: words.map((w) => w.text).join(' '),
        words,
      });
    }
    at += cut.endSec - cut.startSec;
  }
  return { segments: out, breaks, durationSec: Number(at.toFixed(3)) };
}

export interface AssCaptionLayout {
  /** Canvas size the ASS coordinates refer to (the output video size). */
  width: number;
  height: number;
  /** Vertical center of the caption text, in px (lower third). */
  captionY: number;
  /** Center of the main picture (position "middle"); defaults to the canvas middle. */
  middleY?: number;
  /** Edge between facecam/title and gameplay (position "seam"); only split layouts have one. */
  seamY?: number;
  /** Title placement; null = no title. */
  title: { centerY: number; boxed: boolean } | null;
}

/** An emoji picture to overlay on the clip (ffmpeg), centered at x/y, size px wide. */
export interface CaptionEmojiCue {
  startSec: number;
  endSec: number;
  emoji: string;
  file: string;
  x: number;
  y: number;
  size: number;
}

export interface CaptionRenderInput {
  segments: TranscriptSegment[];
  clipStartSec: number;
  clipEndSec: number;
  captionStyle: CaptionStyle;
  layout: AssCaptionLayout;
  hookTitle?: string | null;
  hookHighlight?: string[];
  /** Clip-relative times where captions must not run across (joins of a multi-piece clip). */
  breaksAt?: number[];
  options?: CaptionOptions | null;
}

/** White, yellow, cyan, green: the gaming-Shorts palette. */
export const DEFAULT_CAPTION_COLORS = ['#FFFFFF', '#FFE81F', '#3BE8F0', '#7CFC3A'];
const REACTION_COLORS = ['#FF3B30', '#FFE81F'];
/** Short shouts that deserve the emphasis on their own. */
const EMPHASIS_WORDS = new Set(['no', 'noo', 'nooo', 'what', 'yes', 'stop', 'run', 'why', 'help', 'ugh', 'jangan', 'tolong', 'aduh']);

/** #RRGGBB -> ASS color value &H00BBGGRR& (for \1c tags). */
export function assColor(hex: string): string {
  const h = hex.replace('#', '').toUpperCase();
  return `&H00${h.slice(4, 6)}${h.slice(2, 4)}${h.slice(0, 2)}&`;
}

function isEmphasis(chunk: TranscriptWord[]): boolean {
  return isReaction(chunk) || chunk.some((w) => EMPHASIS_WORDS.has(normalizeWord(w.text)));
}

/** Picks a color per caption: walks the palette in a shuffled order and never repeats one twice in a row. */
function colorAt(palette: string[], i: number, prev: string | null): string {
  if (palette.length === 1) return palette[0];
  let c = palette[(i * 3 + Math.floor(i / palette.length)) % palette.length];
  if (c === prev) c = palette[(palette.indexOf(c) + 1) % palette.length];
  return c;
}

/** Caption text in the colorful style: as spoken (no shouting caps), minus trailing commas and periods. */
function colorfulText(words: TranscriptWord[]): string {
  return escapeAssText(words.map((w) => w.text).join(' ')).replace(/[.,;:]+$/, '');
}

/**
 * Captions + title as an ASS file, plus the emoji to overlay (ffmpeg draws those: libass has no
 * color emoji).
 */
export function buildCaptionRender(input: CaptionRenderInput): { ass: string; emojis: CaptionEmojiCue[] } {
  const { width: W, height: H } = input.layout;
  const opts = input.options ?? null;
  const style = input.captionStyle;
  // Sizes are tuned for 1080x1920; landscape canvases scale by their overall size, not height only.
  const k = (W + H) / (1080 + 1920);
  const px = (n: number) => Math.round(n * k);
  const font = (n: number) => Math.max(8, px(n));
  const clipLen = Math.max(0.1, input.clipEndSec - input.clipStartSec);
  const cx = Math.round(W / 2);
  const breaks = input.breaksAt ?? [];

  const position = opts?.position ?? 'auto';
  const resolved =
    position === 'auto' ? (style === 'colorful' && input.layout.seamY !== undefined ? 'seam' : 'lower') : position;
  const captionY =
    resolved === 'seam'
      ? (input.layout.seamY ?? input.layout.middleY ?? H / 2)
      : resolved === 'middle'
        ? (input.layout.middleY ?? H / 2)
        : input.layout.captionY;
  const emphasize = opts?.emphasizeReactions ?? true;
  const palette = opts?.colors?.length ? opts.colors : DEFAULT_CAPTION_COLORS;

  const styles = [
    `Style: Pop,Arial,${font(104)},${ASS_WHITE},${ASS_WHITE},${ASS_BLACK},&H80000000,-1,0,0,0,100,100,0,0,1,${px(8)},${px(3)},5,${px(60)},${px(60)},0,1`,
    `Style: Color,${CAPTION_FONT_FAMILY},${font(112)},${ASS_WHITE},${ASS_WHITE},${ASS_BLACK},&H64000000,0,0,0,0,100,100,0,0,1,${px(11)},${px(4)},5,${px(50)},${px(50)},0,1`,
    `Style: Sentence,Arial,${font(66)},${ASS_WHITE},${ASS_WHITE},${ASS_BLACK},&H80000000,-1,0,0,0,100,100,0,0,1,${px(5)},${px(2)},5,${px(80)},${px(80)},0,1`,
    `Style: Title,Arial,${font(64)},${ASS_BLACK},${ASS_BLACK},${ASS_WHITE},&H00000000,-1,0,0,0,100,100,0,0,1,0,0,5,${px(50)},${px(50)},0,1`,
    `Style: TitleBox,Arial,${font(60)},${ASS_BLACK},${ASS_BLACK},${ASS_WHITE},&H00000000,-1,0,0,0,100,100,0,0,3,${px(16)},0,5,${px(60)},${px(60)},0,1`,
  ];
  const events: string[] = [];
  const dialogue = (start: number, end: number, name: string, text: string) =>
    events.push(`Dialogue: 0,${formatAssTime(start)},${formatAssTime(end)},${name},,0,0,0,,${text}`);

  const title = input.hookTitle?.trim();
  if (title && input.layout.title) {
    const t = input.layout.title;
    dialogue(
      0,
      clipLen,
      t.boxed ? 'TitleBox' : 'Title',
      `{\\pos(${cx},${Math.round(t.centerY)})}${highlightAssText(title, input.hookHighlight ?? [])}`
    );
  }

  /** Caption groups actually shown, for the emoji pass. */
  const shown: Array<{ start: number; end: number; words: TranscriptWord[] }> = [];
  let captionFontPx = font(104);

  if (style !== 'off') {
    const words = input.segments
      .filter((s) => s.endSec > input.clipStartSec && s.startSec < input.clipEndSec)
      .flatMap((s) => wordsOfSegment(s))
      .filter((w) => w.endSec > input.clipStartSec && w.startSec < input.clipEndSec)
      .map((w) => ({
        startSec: Math.max(0, w.startSec - input.clipStartSec),
        endSec: Math.min(clipLen, w.endSec - input.clipStartSec),
        text: w.text,
      }));
    const pos = `\\pos(${cx},${Math.round(captionY)})`;
    const hold = (groups: TranscriptWord[][], i: number) => {
      // Hold each caption until the next one so the screen never flickers empty mid-sentence.
      const next = groups[i + 1]?.[0].startSec;
      const last = groups[i].at(-1)!.endSec;
      return next !== undefined && next - last < 0.6 ? next : last;
    };

    if (style === 'word_pop' || style === 'colorful') {
      const colorful = style === 'colorful';
      const maxWords = opts?.maxWords ?? (colorful ? 1 : 3);
      const chunks = chunkWordsForPop(words, maxWords, colorful ? 0.9 : 1.1, breaks);
      let prevColor: string | null = null;
      chunks.forEach((chunk, i) => {
        const start = chunk[0].startSec;
        const end = hold(chunks, i);
        if (end <= start) return;
        shown.push({ start, end, words: chunk });
        const loud = emphasize && isEmphasis(chunk);
        if (colorful) {
          captionFontPx = font(112);
          const color = loud ? REACTION_COLORS[i % REACTION_COLORS.length] : colorAt(palette, i, prevColor);
          prevColor = color;
          const peak = loud ? 132 : 114;
          const rest = loud ? 122 : 100;
          const tilt = i % 2 === 0 ? -6 : 6;
          dialogue(
            start,
            end,
            'Color',
            `{${pos}\\fad(40,0)\\1c${assColor(color)}\\fscx62\\fscy62\\frz${tilt}\\t(0,70,\\fscx${peak}\\fscy${peak}\\frz0)\\t(70,150,\\fscx${rest}\\fscy${rest})}${colorfulText(chunk)}`
          );
        } else {
          const color = opts?.colors?.length ? colorAt(opts.colors, i, prevColor) : null;
          prevColor = color;
          const tint = loud ? `\\1c${assColor('#FFE81F')}` : color ? `\\1c${assColor(color)}` : '';
          const peak = loud ? 128 : 118;
          const rest = loud ? 112 : 100;
          const text = escapeAssText(chunk.map((w) => w.text).join(' ')).toUpperCase();
          dialogue(start, end, 'Pop', `{${pos}${tint}\\fscx${peak}\\fscy${peak}\\t(0,90,\\fscx${rest}\\fscy${rest})}${text}`);
        }
      });
    } else {
      // Classic captions: up to 7 words / 3.5s per line, same pause and punctuation breaks.
      captionFontPx = font(66) * 2;
      const lines = chunkWordsForPop(words, 7, 3.5, breaks);
      lines.forEach((line, i) => {
        const start = line[0].startSec;
        const end = hold(lines, i);
        if (end <= start) return;
        shown.push({ start, end, words: line });
        dialogue(start, end, 'Sentence', `{${pos}}${escapeAssText(line.map((w) => w.text).join(' '))}`);
      });
    }
  }

  const emojiMode = opts?.emojis ?? (style === 'colorful' ? 'auto' : 'off');
  const emojis: CaptionEmojiCue[] = [];
  if (emojiMode !== 'off' && shown.length > 0) {
    const size = px(170);
    // Above the caption, except on the seam (above it is the title bar): then below it.
    const offset = captionFontPx * 0.62 + size * 0.58;
    const y = Math.round(resolved === 'seam' ? captionY + offset : captionY - offset);
    const minGap = emojiMode === 'auto' ? 2.2 : 0.8;
    const lastUse = new Map<string, number>();
    let lastStart = -Infinity;
    for (const g of shown) {
      if (g.start - lastStart < minGap) continue;
      let hit: string | null = null;
      for (const w of g.words) {
        hit = emojiForWord(w.text, emojiMode, opts?.emojiWords ?? []);
        if (hit) break;
      }
      if (!hit) continue;
      // The same emoji again within 6s looks like a glitch in auto mode.
      if (emojiMode === 'auto' && g.start - (lastUse.get(hit) ?? -Infinity) < 6) continue;
      const file = emojiFile(hit);
      if (!file) continue;
      const nextBreak = breaks.find((b) => b > g.start + 0.05) ?? clipLen;
      const endSec = Math.min(clipLen, nextBreak, g.start + Math.max(0.9, Math.min(1.4, g.end - g.start)));
      if (endSec - g.start < 0.3) continue;
      emojis.push({ startSec: Number(g.start.toFixed(3)), endSec: Number(endSec.toFixed(3)), emoji: hit, file, x: cx, y, size });
      lastStart = g.start;
      lastUse.set(hit, g.start);
      if (emojis.length >= 24) break;
    }
  }

  const ass = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${W}`,
    `PlayResY: ${H}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    ...styles,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...events,
    '',
  ].join('\n');
  return { ass, emojis };
}

/** Just the ASS file (captions + title); see buildCaptionRender for the emoji overlays too. */
export function buildAssSubtitles(input: CaptionRenderInput): string {
  return buildCaptionRender(input).ass;
}
