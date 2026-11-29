import type { LlmProfileRow } from '../storage/db.js';
import { redactSecrets } from '../storage/vault.js';
import {
  buildAdapterRequest,
  consumeSseStream,
  type LlmChatMessage,
} from './adapters.js';

export interface StreamCompletionParams {
  profile: LlmProfileRow;
  apiKey: string;
  systemPrompt: string;
  messages: LlmChatMessage[];
  signal?: AbortSignal;
  onChunk: (chunk: string) => void;
  fetchImpl?: typeof fetch;
}

export async function streamCompletion(
  params: StreamCompletionParams
): Promise<{ fullText: string }> {
  const fetchFn = params.fetchImpl ?? fetch;
  const spec = buildAdapterRequest({
    providerType: params.profile.providerType,
    baseUrl: params.profile.baseUrl,
    model: params.profile.model,
    apiKey: params.apiKey,
    systemPrompt: params.systemPrompt,
    messages: params.messages,
    temperature: params.profile.temperature,
    maxTokens: params.profile.maxTokens,
  });

  const secrets = [params.apiKey];
  let response: Response;
  try {
    response = await fetchFn(spec.url, {
      method: 'POST',
      headers: spec.headers,
      body: spec.body,
      signal: params.signal,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(redactSecrets(msg, secrets));
  }

  if (!response.ok) {
    const errText = await response.text().catch(() => response.statusText);
    throw new Error(
      redactSecrets(`LLM HTTP ${response.status}: ${errText.slice(0, 400)}`, secrets)
    );
  }

  if (!response.body) {
    throw new Error('LLM returned empty response body');
  }

  let fullText = '';
  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
    const rawJson = await response.text();
    const text = spec.parseSseData(rawJson);
    if (text) {
      fullText = text;
      params.onChunk(text);
    }
    return { fullText };
  }

  await consumeSseStream(response.body, (dataPayload) => {
    try {
      const delta = spec.parseSseData(dataPayload);
      if (delta) {
        fullText += delta;
        params.onChunk(delta);
      }
    } catch {
      // Ignore non-JSON keepalive lines
    }
  });

  return { fullText };
}

export async function testLlmConnection(params: {
  profile: LlmProfileRow;
  apiKey: string;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; latencyMs: number; reply?: string; error?: string }> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const { fullText } = await streamCompletion({
      profile: { ...params.profile, maxTokens: 64, temperature: 0 },
      apiKey: params.apiKey,
      systemPrompt: 'Reply concisely.',
      messages: [{ role: 'user', content: 'Say "OK"' }],
      signal: controller.signal,
      onChunk: () => {},
      fetchImpl: params.fetchImpl,
    });
    return {
      ok: true,
      latencyMs: Date.now() - started,
      reply: fullText.trim() || 'OK',
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: redactSecrets(msg, [params.apiKey]),
    };
  } finally {
    clearTimeout(timer);
  }
}
