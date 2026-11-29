import { z } from 'zod';
import {
  ChatMessageRecordSchema,
  McpServerStatusSchema,
  PendingActionRecordSchema,
  SignalRecordSchema,
  SignalVerdictSchema,
  TelegramStatusSchema,
  ToolRunRecordSchema,
} from './schemas.js';

export const WsEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('signal:created'),
    payload: z.object({ signal: SignalRecordSchema }),
  }),
  z.object({
    type: z.literal('signal:updated'),
    payload: z.object({ signal: SignalRecordSchema }),
  }),
  z.object({
    type: z.literal('tool:step'),
    payload: z.object({ toolRun: ToolRunRecordSchema }),
  }),
  z.object({
    type: z.literal('chat:start'),
    payload: z.object({ message: ChatMessageRecordSchema }),
  }),
  z.object({
    type: z.literal('chat:chunk'),
    payload: z.object({
      signalId: z.string(),
      messageId: z.string(),
      chunk: z.string(),
    }),
  }),
  z.object({
    type: z.literal('chat:done'),
    payload: z.object({
      signalId: z.string(),
      messageId: z.string(),
      content: z.string(),
      verdict: SignalVerdictSchema.optional(),
    }),
  }),
  z.object({
    type: z.literal('chat:error'),
    payload: z.object({
      signalId: z.string(),
      messageId: z.string(),
      error: z.string(),
    }),
  }),
  z.object({
    type: z.literal('telegram:status'),
    payload: TelegramStatusSchema,
  }),
  z.object({
    type: z.literal('action:updated'),
    payload: z.object({ action: PendingActionRecordSchema }),
  }),
  z.object({
    type: z.literal('mcp:status'),
    payload: z.object({ status: McpServerStatusSchema }),
  }),
]);

export type WsEvent = z.infer<typeof WsEventSchema>;
