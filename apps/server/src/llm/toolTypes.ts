/** JSON Schema subset used to describe tool inputs (the same shape MCP servers publish). */
export interface JsonSchema {
  type?: string | string[];
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  additionalProperties?: boolean | JsonSchema;
  [key: string]: unknown;
}

/** A tool the model may call. */
export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

/** A tool call decoded from the model output (native or text protocol). */
export interface ParsedToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** Raw argument text when the model produced JSON that could not be parsed. */
  invalidArguments?: string;
}

/** One streamed fragment of a native tool call. */
export interface ToolCallDelta {
  /** Stable slot for fragments of the same call; undefined means "a complete new call". */
  index?: number;
  id?: string;
  name?: string;
  argumentsChunk?: string;
  argumentsObject?: Record<string, unknown>;
}

/** Collects streamed tool-call fragments into complete calls. */
export class ToolCallAccumulator {
  private slots = new Map<number, { id?: string; name?: string; args: string; obj?: Record<string, unknown> }>();
  private order: number[] = [];
  private nextAnon = 100_000;

  add(delta: ToolCallDelta): void {
    const key = delta.index ?? this.nextAnon++;
    let slot = this.slots.get(key);
    if (!slot) {
      slot = { args: '' };
      this.slots.set(key, slot);
      this.order.push(key);
    }
    if (delta.id) slot.id = delta.id;
    if (delta.name && !slot.name) slot.name = delta.name;
    if (delta.argumentsChunk) slot.args += delta.argumentsChunk;
    if (delta.argumentsObject) slot.obj = delta.argumentsObject;
  }

  finish(): ParsedToolCall[] {
    const out: ParsedToolCall[] = [];
    for (const key of this.order) {
      const slot = this.slots.get(key)!;
      if (!slot.name) continue;
      const id = slot.id || `call_${out.length}_${Math.random().toString(36).slice(2, 10)}`;
      if (slot.obj) {
        out.push({ id, name: slot.name, arguments: slot.obj });
        continue;
      }
      const raw = slot.args.trim();
      if (!raw) {
        out.push({ id, name: slot.name, arguments: {} });
        continue;
      }
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          out.push({ id, name: slot.name, arguments: parsed as Record<string, unknown> });
        } else {
          out.push({ id, name: slot.name, arguments: {}, invalidArguments: raw.slice(0, 2000) });
        }
      } catch {
        out.push({ id, name: slot.name, arguments: {}, invalidArguments: raw.slice(0, 2000) });
      }
    }
    return out;
  }
}
