import type { LlmProviderType } from '@agentapp/shared';
import {
  normalizeAnthropicBaseUrl,
  normalizeGeminiBaseUrl,
  normalizeOpenAiBaseUrl,
} from './normalize.js';
import type { ParsedToolCall, ToolCallDelta, ToolSpec } from './toolTypes.js';

/**
 * Provider-neutral chat message.
 * - user / assistant: plain text turns.
 * - assistant + toolCalls: the model asked to run tools (native function calling).
 * - tool: the result of one tool call, answered back to the model.
 */
export interface LlmChatMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: ParsedToolCall[];
  toolCallId?: string;
  toolName?: string;
  /** Images attached to a user message (base64, no data: prefix). */
  images?: LlmImage[];
}

export interface LlmImage {
  mimeType: string;
  dataBase64: string;
}

export interface AdapterRequestSpec {
  url: string;
  headers: Record<string, string>;
  body: string;
  parseSseData: (jsonText: string) => string;
  /** Provider stop reason from a stream event, if this event carries one. */
  parseFinishReason: (jsonText: string) => string | null;
  /** Native tool-call fragments carried by a stream event (or a full JSON response). */
  parseToolCallDeltas: (jsonText: string) => ToolCallDelta[];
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

/** Providers that require strict user/assistant alternation get same-role neighbours merged. */
function mergeSameRole<T extends { role: string }>(
  items: T[],
  merge: (prev: T, next: T) => void
): T[] {
  const out: T[] = [];
  for (const item of items) {
    const prev = out.at(-1);
    if (prev && prev.role === item.role) {
      merge(prev, item);
    } else {
      out.push(item);
    }
  }
  return out;
}

// --- OpenAI-compatible -------------------------------------------------------

function toOpenAiMessages(systemPrompt: string, messages: LlmChatMessage[]): unknown[] {
  const out: unknown[] = [{ role: 'system', content: systemPrompt }];
  for (const m of messages) {
    if (m.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: m.toolCallId ?? '', content: m.content });
    } else if (m.role === 'assistant' && m.toolCalls?.length) {
      out.push({
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
        })),
      });
    } else if (m.role === 'user' && m.images?.length) {
      out.push({
        role: 'user',
        content: [
          { type: 'text', text: m.content || ' ' },
          ...m.images.map((img) => ({
            type: 'image_url',
            image_url: { url: `data:${img.mimeType};base64,${img.dataBase64}` },
          })),
        ],
      });
    } else {
      out.push({ role: m.role, content: m.content });
    }
  }
  return out;
}

function parseOpenAiToolDeltas(jsonText: string): ToolCallDelta[] {
  const parsed = safeJson(jsonText);
  const choice = parsed?.choices?.[0];
  if (!choice) return [];
  const streamed = choice.delta?.tool_calls;
  if (Array.isArray(streamed)) {
    return streamed.map((tc: any, i: number) => ({
      index: typeof tc.index === 'number' ? tc.index : i,
      id: tc.id || undefined,
      name: tc.function?.name || undefined,
      argumentsChunk: typeof tc.function?.arguments === 'string' ? tc.function.arguments : undefined,
    }));
  }
  const full = choice.message?.tool_calls;
  if (Array.isArray(full)) {
    return full.map((tc: any, i: number) => ({
      index: i,
      id: tc.id || undefined,
      name: tc.function?.name || undefined,
      argumentsChunk: typeof tc.function?.arguments === 'string' ? tc.function.arguments : undefined,
    }));
  }
  return [];
}

// --- Anthropic ---------------------------------------------------------------

type AnthropicBlock = Record<string, unknown>;
interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: AnthropicBlock[];
}

function toAnthropicMessages(
  messages: LlmChatMessage[]
): Array<{ role: 'user' | 'assistant'; content: string | AnthropicBlock[] }> {
  const mapped: AnthropicMessage[] = messages.map((m) => {
    if (m.role === 'tool') {
      return {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: m.toolCallId ?? '', content: m.content }],
      };
    }
    const blocks: AnthropicBlock[] = [];
    for (const img of m.role === 'user' ? m.images ?? [] : []) {
      blocks.push({ type: 'image', source: { type: 'base64', media_type: img.mimeType, data: img.dataBase64 } });
    }
    if (m.content) blocks.push({ type: 'text', text: m.content });
    if (m.role === 'assistant') {
      for (const tc of m.toolCalls ?? []) {
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.arguments });
      }
    }
    if (blocks.length === 0) blocks.push({ type: 'text', text: ' ' });
    return { role: m.role, content: blocks };
  });
  // Plain-text turns stay plain strings (joined like before); tool turns keep their blocks.
  return mergeSameRole(mapped, (prev, next) => {
    prev.content.push(...next.content);
  }).map((m) =>
    m.content.every((b) => b.type === 'text')
      ? { role: m.role, content: m.content.map((b) => String(b.text)).join('\n\n') }
      : m
  );
}

function parseAnthropicToolDeltas(jsonText: string): ToolCallDelta[] {
  const parsed = safeJson(jsonText);
  if (!parsed) return [];
  if (parsed.type === 'content_block_start' && parsed.content_block?.type === 'tool_use') {
    return [
      {
        index: Number(parsed.index ?? 0),
        id: parsed.content_block.id,
        name: parsed.content_block.name,
        argumentsObject:
          parsed.content_block.input && Object.keys(parsed.content_block.input).length > 0
            ? parsed.content_block.input
            : undefined,
      },
    ];
  }
  if (parsed.type === 'content_block_delta' && parsed.delta?.type === 'input_json_delta') {
    return [{ index: Number(parsed.index ?? 0), argumentsChunk: parsed.delta.partial_json ?? '' }];
  }
  // Non-streamed JSON response
  if (parsed.type === 'message' && Array.isArray(parsed.content)) {
    return parsed.content
      .map((c: any, i: number) =>
        c.type === 'tool_use'
          ? { index: i, id: c.id, name: c.name, argumentsObject: c.input ?? {} }
          : null
      )
      .filter(Boolean) as ToolCallDelta[];
  }
  return [];
}

// --- Gemini ------------------------------------------------------------------

interface GeminiContent {
  role: 'user' | 'model';
  parts: Array<Record<string, unknown>>;
}

function toGeminiContents(messages: LlmChatMessage[]): GeminiContent[] {
  const mapped: GeminiContent[] = messages.map((m) => {
    if (m.role === 'tool') {
      return {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: m.toolName ?? 'tool',
              response: { content: m.content },
            },
          },
        ],
      };
    }
    const parts: Array<Record<string, unknown>> = [];
    if (m.content) parts.push({ text: m.content });
    for (const img of m.role === 'user' ? m.images ?? [] : []) {
      parts.push({ inlineData: { mimeType: img.mimeType, data: img.dataBase64 } });
    }
    if (m.role === 'assistant') {
      for (const tc of m.toolCalls ?? []) {
        parts.push({ functionCall: { name: tc.name, args: tc.arguments } });
      }
    }
    if (parts.length === 0) parts.push({ text: ' ' });
    return { role: m.role === 'assistant' ? 'model' : 'user', parts };
  });
  return mergeSameRole(mapped, (prev, next) => {
    prev.parts.push(...next.parts);
  });
}

/** Gemini rejects some JSON Schema keywords that MCP servers commonly emit. */
function toGeminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toGeminiSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (k === '$schema' || k === 'additionalProperties' || k === '$id' || k === 'default') continue;
    out[k] = toGeminiSchema(v);
  }
  return out;
}

function parseGeminiToolDeltas(jsonText: string): ToolCallDelta[] {
  const parsed = safeJson(jsonText);
  const parts = parsed?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return [];
  return parts
    .filter((p: any) => p?.functionCall?.name)
    .map((p: any) => ({
      name: p.functionCall.name,
      argumentsObject: (p.functionCall.args ?? {}) as Record<string, unknown>,
    }));
}

// --- Request builder ---------------------------------------------------------

export function buildAdapterRequest(params: {
  providerType: LlmProviderType;
  baseUrl: string;
  model: string;
  apiKey: string;
  systemPrompt: string;
  messages: LlmChatMessage[];
  temperature: number;
  maxTokens: number;
  /** Native tools to offer; omit for plain text completions. */
  tools?: ToolSpec[];
}): AdapterRequestSpec {
  const { providerType, baseUrl, model, apiKey, systemPrompt, messages, temperature, maxTokens } =
    params;
  const tools = params.tools && params.tools.length > 0 ? params.tools : undefined;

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
        messages: toAnthropicMessages(messages),
        max_tokens: maxTokens,
        temperature,
        stream: true,
        ...(tools
          ? {
              tools: tools.map((t) => ({
                name: t.name,
                description: t.description,
                input_schema: t.inputSchema,
              })),
            }
          : {}),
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
      parseToolCallDeltas: parseAnthropicToolDeltas,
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
        contents: toGeminiContents(messages),
        generationConfig: {
          temperature,
          maxOutputTokens: maxTokens,
        },
        ...(tools
          ? {
              tools: [
                {
                  functionDeclarations: tools.map((t) => ({
                    name: t.name,
                    description: t.description,
                    parameters: toGeminiSchema(t.inputSchema),
                  })),
                },
              ],
            }
          : {}),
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
      parseToolCallDeltas: parseGeminiToolDeltas,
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
      messages: toOpenAiMessages(systemPrompt, messages),
      temperature,
      max_tokens: maxTokens,
      stream: true,
      ...(tools
        ? {
            tools: tools.map((t) => ({
              type: 'function',
              function: { name: t.name, description: t.description, parameters: t.inputSchema },
            })),
          }
        : {}),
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
    parseToolCallDeltas: parseOpenAiToolDeltas,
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
