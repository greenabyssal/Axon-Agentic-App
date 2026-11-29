import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { TelegramService } from '../telegram/service.js';

export async function registerTelegramRoutes(
  app: FastifyInstance,
  telegramService: TelegramService
): Promise<void> {
  app.get('/api/telegram/status', async () => {
    return telegramService.getStatus();
  });

  app.post('/api/telegram/auth/start', async (req, reply) => {
    const parsed = z
      .object({
        apiId: z.coerce.number().int().positive(),
        apiHash: z.string().trim().min(10),
        phone: z.string().trim().min(6),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid credentials' });
    }
    try {
      return await telegramService.startAuth(parsed.data);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/telegram/auth/code', async (req, reply) => {
    const parsed = z.object({ code: z.string().trim().min(2) }).safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Verification code required' });
    }
    try {
      return await telegramService.submitCode(parsed.data.code);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/telegram/auth/password', async (req, reply) => {
    const parsed = z.object({ password: z.string().min(1) }).safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: '2FA password required' });
    }
    try {
      return await telegramService.submitPassword(parsed.data.password);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/telegram/disconnect', async () => {
    return telegramService.disconnect();
  });

  app.get('/api/telegram/dialogs', async (_req, reply) => {
    try {
      return await telegramService.listDialogs();
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.put('/api/telegram/watchlist', async (req, reply) => {
    const parsed = z.object({ dialogIds: z.array(z.string()) }).safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'dialogIds array required' });
    }
    return telegramService.setWatchlist(parsed.data.dialogIds);
  });
}
