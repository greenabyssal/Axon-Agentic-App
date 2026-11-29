import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { MAX_ATTACHMENT_BYTES } from '@agentapp/shared';
import { AttachmentError, type AttachmentStore } from '../storage/attachments.js';

/** Chat image upload (token-guarded like every /api mutation) and read-only serving. */
export async function registerAttachmentRoutes(app: FastifyInstance, store: AttachmentStore): Promise<void> {
  app.post('/api/attachments', async (req, reply) => {
    if (!req.isMultipart()) {
      return reply.code(400).send({ error: 'Multipart image upload required' });
    }
    const file = await req.file({ limits: { fileSize: MAX_ATTACHMENT_BYTES, files: 1 } });
    if (!file) return reply.code(400).send({ error: 'No image uploaded' });
    const buf = await file.toBuffer().catch(() => null);
    if (!buf || file.file.truncated) {
      return reply.code(413).send({ error: `Image is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB` });
    }
    try {
      return reply.code(201).send(store.save(buf, file.filename));
    } catch (err) {
      if (err instanceof AttachmentError) return reply.code(err.statusCode).send({ error: err.message });
      throw err;
    }
  });

  app.get<{ Params: { id: string } }>('/api/attachments/:id', async (req, reply) => {
    const found = store.locate(req.params.id);
    if (!found) return reply.code(404).send({ error: 'Attachment not found' });
    return reply
      .header('Content-Type', found.meta.mimeType)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'")
      .header('Cache-Control', 'private, max-age=86400')
      .header('Content-Disposition', `inline; filename="${found.meta.filename.replace(/"/g, '')}"`)
      .send(fs.createReadStream(found.filePath));
  });
}
