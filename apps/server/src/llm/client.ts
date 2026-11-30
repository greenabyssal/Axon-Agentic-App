import type { LlmProfileRow } from '../storage/db.js';
import { redactSecrets } from '../storage/vault.js';
import {
  buildAdapterRequest,
  consumeSseStream,
  TRUNCATION_FINISH_REASONS,
  type LlmChatMessage,
} from './adapters.js';
import { ToolCallAccumulator, type ParsedToolCall, type ToolSpec } from './toolTypes.js';

export interface StreamCompletionResult {
  fullText: string;
  /** Last stop reason the provider reported (null if it never sent one). */
  finishReason: string | null;
  /** True when the provider stopped because it hit the output-token limit. */
  truncated: boolean;
  /** Native tool calls the model requested (empty in text mode). */
  toolCalls: ParsedToolCall[];
  /**
   * True when the model sent only reasoning (thinking) and no answer or tool call. fullText then
   * holds that reasoning for callers that parse it, but it was NOT streamed to onChunk.
   */
  reasoningOnly: boolean;
}

function toResult(
  fullText: string,
  finishReason: string | null,
  toolCalls: ParsedToolCall[] = [],
  reasoningOnly = false
): StreamCompletionResult {
  return {
    fullText,
    finishReason,
    truncated: finishReason !== null && TRUNCATION_FINISH_REASONS.has(finishReason),
    toolCalls,
    reasoningOnly,
  };
}

/**
 * True when an LLM error looks like the provider (or router) refusing the native `tools`
 * parameter, so the caller can retry with the text tool protocol.
 */
export function isToolsUnsupportedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  if (!/LLM HTTP (400|404|422|501)/.test(msg)) return false;
  // An image rejection is not a tools rejection: do not switch the profile to text mode for it.
  if (/image|vision|multimodal|image_url|inline_?data/i.test(msg)) return false;
  return /tool|function/i.test(msg);
}

export interface StreamCompletionParams {
  profile: LlmProfileRow;
  apiKey: string;
  systemPrompt: string;
  messages: LlmChatMessage[];
  signal?: AbortSignal;
  onChunk: (chunk: string) => void;
  fetchImpl?: typeof fetch;
  inactivityTimeoutMs?: number;
  /** Offer these tools through the provider's native function calling. */
  tools?: ToolSpec[];
  /** Reasoning ("thinking") chunks, kept apart from the answer so the UI can fold them. */
  onReasoning?: (chunk: string) => void;
}

function extractReasoningFallback(payload: string): string {
  try {
    const parsed = JSON.parse(payload) as {
      choices?: Array<{ delta?: { reasoning_content?: string; reasoning?: string } }>;
    };
    return (
      parsed.choices?.[0]?.delta?.reasoning_content ??
      parsed.choices?.[0]?.delta?.reasoning ??
      ''
    );
  } catch {
    return '';
  }
}

export async function streamCompletion(
  params: StreamCompletionParams
): Promise<StreamCompletionResult> {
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
    tools: params.tools,
  });

  const secrets = [params.apiKey];
  const timeoutMs = params.inactivityTimeoutMs ?? 90_000;
  const internalCtrl = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const resetTimer = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      internalCtrl.abort();
    }, timeoutMs);
  };

  const onCallerAbort = () => internalCtrl.abort();
  if (params.signal) {
    if (params.signal.aborted) {
      internalCtrl.abort();
    } else {
      params.signal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }

  resetTimer();
  let response: Response;
  try {
    response = await fetchFn(spec.url, {
      method: 'POST',
      headers: spec.headers,
      body: spec.body,
      signal: internalCtrl.signal,
    });
  } catch (err) {
    if (timer) clearTimeout(timer);
    params.signal?.removeEventListener('abort', onCallerAbort);
    if (timedOut) {
      throw new Error(`LLM request timed out after ${Math.round(timeoutMs / 1000)}s waiting for response.`);
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(redactSecrets(msg, secrets));
  }

  if (!response.ok) {
    if (timer) clearTimeout(timer);
    params.signal?.removeEventListener('abort', onCallerAbort);
    const errText = await response.text().catch(() => response.statusText);
    const safeBody = redactSecrets(errText, secrets).slice(0, 400);
    throw new Error(`LLM HTTP ${response.status}: ${safeBody}`);
  }

  if (!response.body) {
    if (timer) clearTimeout(timer);
    params.signal?.removeEventListener('abort', onCallerAbort);
    throw new Error('LLM returned empty response body');
  }

  let fullText = '';
  let reasoningFallback = '';
  let finishReason: string | null = null;
  const toolAcc = new ToolCallAccumulator();
  const collectToolDeltas = (payload: string) => {
    if (!params.tools?.length) return;
    for (const d of spec.parseToolCallDeltas(payload)) toolAcc.add(d);
  };
  try {
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
      const rawJson = await response.text();
      const text = spec.parseSseData(rawJson);
      if (text) {
        fullText = text;
        params.onChunk(text);
      }
      collectToolDeltas(rawJson);
      return toResult(fullText, spec.parseFinishReason(rawJson), toolAcc.finish());
    }

    await consumeSseStream(
      response.body,
      (dataPayload) => {
        resetTimer();
        const reason = spec.parseFinishReason(dataPayload);
        if (reason) finishReason = reason;
        collectToolDeltas(dataPayload);
        let delta = '';
        try {
          delta = spec.parseSseData(dataPayload);
        } catch (err) {
          if (err instanceof SyntaxError) {
            return; // Ignore non-JSON keepalive lines
          }
          throw new Error(
            redactSecrets(err instanceof Error ? err.message : String(err), secrets)
          );
        }
        if (delta) {
          fullText += delta;
          params.onChunk(delta);
        } else if (params.profile.providerType === 'openai-compatible') {
          const r = extractReasoningFallback(dataPayload);
          if (r) {
            reasoningFallback += r;
            params.onReasoning?.(r);
          }
        }
      },
      resetTimer
    );

    const toolCalls = toolAcc.finish();
    if (!fullText && toolCalls.length === 0 && reasoningFallback.trim()) {
      // Thinking is not an answer: hand it back for parsing, but never stream it to the user.
      return toResult(reasoningFallback.trim(), finishReason, toolCalls, true);
    }

    return toResult(fullText, finishReason, toolCalls);
  } catch (err) {
    if (timedOut) {
      throw new Error(`LLM stream stalled for ${Math.round(timeoutMs / 1000)}s without output.`);
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    params.signal?.removeEventListener('abort', onCallerAbort);
  }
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
