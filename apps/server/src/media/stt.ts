import fs from 'node:fs';
import path from 'node:path';
import type { TranscriptSegment } from '@agentapp/shared';
import { redactSecrets } from '../storage/vault.js';

export function normalizeSttUrl(baseUrl: string): string {
  const clean = (baseUrl || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
  if (clean.endsWith('/audio/transcriptions')) return clean;
  const parsed = new URL(clean);
  const pathname = parsed.pathname.replace(/\/+$/, '');
  if (!pathname) {
    return `${clean}/v1/audio/transcriptions`;
  }
  return `${clean}/audio/transcriptions`;
}

export async function transcribeAudioWithStt(params: {
  audioPath: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
}): Promise<TranscriptSegment[]> {
  const fetchFn = params.fetchImpl ?? fetch;
  const url = normalizeSttUrl(params.baseUrl);
  const buf = fs.readFileSync(params.audioPath);
  const form = new FormData();
  form.append('file', new Blob([buf], { type: 'audio/mpeg' }), path.basename(params.audioPath));
  form.append('model', params.model);
  form.append('response_format', 'verbose_json');
  form.append('timestamp_granularities[]', 'segment');
  // Word timing powers word-by-word captions; endpoints without it simply omit `words`.
  form.append('timestamp_granularities[]', 'word');

  const headers: Record<string, string> = {};
  if (params.apiKey) {
    headers.Authorization = `Bearer ${params.apiKey}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 180_000);
  let res: Response;
  try {
    res = await fetchFn(url, {
      method: 'POST',
      headers,
      body: form,
      signal: controller.signal,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(redactSecrets(msg, [params.apiKey]));
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => res.statusText);
    const safe = redactSecrets(errText, [params.apiKey]).slice(0, 400);
    throw new Error(`STT HTTP ${res.status}: ${safe}`);
  }

  const data = (await res.json()) as {
    text?: string;
    segments?: Array<{ start?: number; end?: number; text?: string }>;
    words?: Array<{ start?: number; end?: number; word?: string }>;
  };

  const words = Array.isArray(data.words)
    ? data.words
        .map((w) => ({
          startSec: Number(w.start ?? 0),
          endSec: Number(w.end ?? 0),
          text: String(w.word ?? '').trim(),
        }))
        .filter((w) => w.text && Number.isFinite(w.startSec) && w.endSec >= w.startSec)
    : [];

  if (Array.isArray(data.segments) && data.segments.length > 0) {
    return data.segments
      .map((s) => ({
        startSec: Number(s.start ?? 0),
        endSec: Number(s.end ?? 0),
        text: String(s.text ?? '').trim(),
      }))
      .filter((s) => s.text.length > 0 && s.endSec >= s.startSec)
      .map((s) => {
        const own = words.filter((w) => w.startSec >= s.startSec - 0.05 && w.startSec < s.endSec);
        return own.length > 0 ? { ...s, words: own } : s;
      });
  }

  if (data.text?.trim()) {
    return [{ startSec: 0, endSec: 60, text: data.text.trim() }];
  }

  return [];
}
