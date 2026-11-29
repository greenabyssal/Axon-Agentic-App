import type { TranscriptSegment } from '@agentapp/shared';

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

export function parseSubtitles(raw: string): TranscriptSegment[] {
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
