import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppDatabase } from '../storage/db.js';
import type { AnalysisOrchestrator } from '../pipeline/orchestrator.js';
import type { VideoClipOrchestrator } from '../media/clipOrchestrator.js';
import { AttachmentError, type AttachmentStore } from '../storage/attachments.js';

const ChatBodySchema = z
  .object({
    message: z.string().trim().max(100_000).default(''),
    attachmentIds: z.array(z.string().uuid()).max(4).optional(),
  })
  .refine((b) => b.message.length > 0 || (b.attachmentIds?.length ?? 0) > 0, {
    message: 'Message cannot be empty',
  });

const errStatus = (err: unknown, msg: string) =>
  err instanceof AttachmentError ? err.statusCode : msg.includes('not found') ? 404 : 400;

export async function registerSignalsRoutes(
  app: FastifyInstance,
  deps: {
    db: AppDatabase;
    orchestrator: AnalysisOrchestrator;
    videoOrchestrator?: VideoClipOrchestrator;
    attachments?: AttachmentStore;
    chatAudioDir?: string;
  }
): Promise<void> {
  const { db, orchestrator, videoOrchestrator, attachments } = deps;

  app.get<{ Querystring: { limit?: string } }>('/api/signals', async (req) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit || 100)));
    return db.listSignals(limit);
  });

  app.get<{ Params: { id: string } }>('/api/signals/:id', async (req, reply) => {
    const signal = db.getSignal(req.params.id);
    if (!signal) return reply.code(404).send({ error: 'Signal not found' });
    return {
      signal,
      toolRuns: db.listToolRuns(signal.id),
      chatMessages: db.listChatMessages(signal.id),
      pendingActions: db.listPendingActions(signal.id),
    };
  });

  app.post('/api/signals/manual', async (req, reply) => {
    const parsed = z.object({ input: z.string().trim().min(5) }).safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Provide a contract address or Dexscreener URL' });
    }
    try {
      const signal = await orchestrator.runManualScan(parsed.data.input);
      return reply.code(201).send(signal);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post<{ Params: { id: string } }>('/api/signals/:id/analyze', async (req, reply) => {
    const body = (req.body as { force?: boolean } | undefined) ?? {};
    try {
      return await orchestrator.analyzeSignal(req.params.id, { force: Boolean(body.force) });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.code(msg.includes('not found') ? 404 : 400).send({ error: msg });
    }
  });

  app.post<{ Params: { id: string } }>('/api/signals/:id/refresh', async (req, reply) => {
    try {
      return await orchestrator.refreshMetrics(req.params.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.code(msg.includes('not found') ? 404 : 400).send({ error: msg });
    }
  });

  app.post<{ Params: { id: string } }>('/api/signals/:id/abort', async (req) => {
    const aborted =
      orchestrator.abortSignal(req.params.id) ||
      Boolean(videoOrchestrator?.abortJob(req.params.id));
    return { aborted };
  });

  app.post('/api/chats', async (req, reply) => {
    const parsed = ChatBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Message cannot be empty' });
    }
    try {
      const res = await orchestrator.startGeneralChat(parsed.data.message, {
        attachmentIds: parsed.data.attachmentIds,
      });
      return reply.code(201).send(res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.code(errStatus(err, msg)).send({ error: msg });
    }
  });

  app.post<{ Params: { id: string } }>('/api/signals/:id/chat', async (req, reply) => {
    const parsed = ChatBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Message cannot be empty' });
    }
    try {
      return await orchestrator.sendFollowUpChat(req.params.id, parsed.data.message, {
        attachmentIds: parsed.data.attachmentIds,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.code(errStatus(err, msg)).send({ error: msg });
    }
  });

  app.post<{ Params: { id: string } }>('/api/signals/:id/compact', async (req, reply) => {
    try {
      return await orchestrator.compactSession(req.params.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.code(msg.includes('not found') ? 404 : 400).send({ error: msg });
    }
  });

  app.post<{ Params: { id: string } }>('/api/signals/:id/handoff', async (req, reply) => {
    const parsed = z
      .object({ spawnNewChat: z.boolean().optional() })
      .safeParse(req.body ?? {});
    const spawnNewChat = parsed.success ? Boolean(parsed.data.spawnNewChat) : false;
    try {
      return await orchestrator.handoffSession(req.params.id, { spawnNewChat });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.code(msg.includes('not found') ? 404 : 400).send({ error: msg });
    }
  });

  app.post<{ Params: { id: string } }>('/api/actions/:id/approve', async (req, reply) => {
    try {
      return await orchestrator.approveAction(req.params.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.code(msg.includes('not found') ? 404 : 400).send({ error: msg });
    }
  });

  // "Send Result to Chat": the server writes the wrapper in the user's language and keeps the raw
  // output fenced, so English terminal output never sets the chat language.
  app.post<{ Params: { id: string } }>('/api/actions/:id/send-result', async (req, reply) => {
    try {
      return await orchestrator.sendActionResultToChat(req.params.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.code(errStatus(err, msg)).send({ error: msg });
    }
  });

  app.post<{ Params: { id: string } }>('/api/actions/:id/reject', async (req, reply) => {
    try {
      return orchestrator.rejectAction(req.params.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.code(msg.includes('not found') ? 404 : 400).send({ error: msg });
    }
  });

  app.patch<{ Params: { id: string } }>('/api/signals/:id', async (req, reply) => {
    const parsed = z
      .object({ title: z.string().trim().min(1, 'Title cannot be empty').max(120) })
      .safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid title' });
    }
    const updated = db.updateSignal(req.params.id, { title: parsed.data.title });
    if (!updated) return reply.code(404).send({ error: 'Session not found' });
    return updated;
  });

  app.delete<{ Params: { id: string } }>('/api/signals/:id', async (req, reply) => {
    orchestrator.abortSignal(req.params.id);
    videoOrchestrator?.abortJob(req.params.id);
    const removed = db.deleteSignal(req.params.id);
    if (!removed) return reply.code(404).send({ error: 'Session not found' });
    attachments?.deleteForSignal(req.params.id);
    if (deps.chatAudioDir && /^[A-Za-z0-9_-]{1,80}$/.test(req.params.id)) {
      fs.rmSync(path.join(deps.chatAudioDir, req.params.id), { recursive: true, force: true });
    }
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>('/api/actions/:id', async (req, reply) => {
    const removed = db.deletePendingAction(req.params.id);
    if (!removed) return reply.code(404).send({ error: 'Action not found' });
    return { ok: true };
  });
}
