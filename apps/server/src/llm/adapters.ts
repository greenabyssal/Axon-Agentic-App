import type { LlmProviderType } from '@agentapp/shared';
import {
  normalizeAnthropicBaseUrl,
  normalizeGeminiBaseUrl,
  normalizeOpenAiBaseUrl,
} from './normalize.js';

export interface LlmChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface AdapterRequestSpec {
  url: string;
  headers: Record<string, string>;
  body: string;
  parseSseData: (jsonText: string) => string;
  /** Provider stop reason from a stream event, if this event carries one. */
  parseFinishReason: (jsonText: string) => string | null;
}

/** Stop reasons meaning the model ran out of output tokens mid-answer. */
export const TRUNCATION_FINISH_REASONS = new Set(['length', 'max_tokens', 'MAX_TOKENS']);

function safeJson(jsonText: string): any {
  try {
    return JSON.parse(jsonText);
  } catch {
    return null;
  }
}

export function buildAdapterRequest(params: {
  providerType: LlmProviderType;
  baseUrl: string;
  model: string;
  apiKey: string;
  systemPrompt: string;
  messages: LlmChatMessage[];
  temperature: number;
  maxTokens: number;
}): AdapterRequestSpec {
  const { providerType, baseUrl, model, apiKey, systemPrompt, messages, temperature, maxTokens } =
    params;

  if (providerType === 'anthropic') {
    return {
      url: normalizeAnthropicBaseUrl(baseUrl),
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        system: systemPrompt,
        messages,
        max_tokens: maxTokens,
        temperature,
        stream: true,
      }),
      parseSseData: (jsonText) => {
        const parsed = JSON.parse(jsonText) as {
          type?: string;
          error?: { message?: string };
          delta?: { type?: string; text?: string };
          content?: Array<{ type?: string; text?: string }>;
        };
        if (parsed.type === 'error' || parsed.error?.message) {
          throw new Error(parsed.error?.message || 'Anthropic stream error');
        }
        if (parsed.type === 'content_block_delta' && parsed.delta?.text) {
          return parsed.delta.text;
        }
        if (parsed.type === 'message' && Array.isArray(parsed.content)) {
          return parsed.content.map((c) => c.text ?? '').join('');
        }
        return '';
      },
      parseFinishReason: (jsonText) => {
        const parsed = safeJson(jsonText);
        return parsed?.delta?.stop_reason ?? parsed?.stop_reason ?? null;
      },
    };
  }

  if (providerType === 'google-gemini') {
    return {
      url: normalizeGeminiBaseUrl(baseUrl, model),
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: messages.map((m) => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        })),
        generationConfig: {
          temperature,
          maxOutputTokens: maxTokens,
        },
      }),
      parseSseData: (jsonText) => {
        const parsed = JSON.parse(jsonText) as {
          error?: { message?: string };
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        if (parsed.error?.message) {
          throw new Error(parsed.error.message);
        }
        const parts = parsed.candidates?.[0]?.content?.parts ?? [];
        return parts.map((p) => p.text ?? '').join('');
      },
      parseFinishReason: (jsonText) => safeJson(jsonText)?.candidates?.[0]?.finishReason ?? null,
    };
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return {
    url: normalizeOpenAiBaseUrl(baseUrl),
    headers,
    body: JSON.stringify({
      model,
      messages: [{ role: 'system', content: systemPrompt }, ...messages],
      temperature,
      max_tokens: maxTokens,
      stream: true,
    }),
    parseSseData: (jsonText) => {
      const parsed = JSON.parse(jsonText) as {
        error?: { message?: string };
        choices?: Array<{ delta?: { content?: string }; message?: { content?: string } }>;
      };
      if (parsed.error?.message) {
        throw new Error(parsed.error.message);
      }
      return (
        parsed.choices?.[0]?.delta?.content ?? parsed.choices?.[0]?.message?.content ?? ''
      );
    },
    parseFinishReason: (jsonText) => safeJson(jsonText)?.choices?.[0]?.finish_reason ?? null,
  };
}

export async function consumeSseStream(
  body: ReadableStream<Uint8Array>,
  onDataPayload: (payload: string) => void,
  onBytes?: () => void
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const flushLine = (rawLine: string) => {
    const line = rawLine.replace(/\r$/, '');
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    onDataPayload(data);
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    onBytes?.();
    buffer += decoder.decode(value, { stream: true });
    let nlIdx = buffer.indexOf('\n');
    while (nlIdx !== -1) {
      const line = buffer.slice(0, nlIdx);
      buffer = buffer.slice(nlIdx + 1);
      flushLine(line);
      nlIdx = buffer.indexOf('\n');
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) {
    flushLine(buffer);
  }
}
