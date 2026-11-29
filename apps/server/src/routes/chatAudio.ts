import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { resolveChatAudioFile } from '../tools/audioTools.js';

/** Serves BGM/SFX files that generate_bgm / generate_sfx wrote for a chat. */
export async function registerChatAudioRoutes(app: FastifyInstance, deps: { dir: string }): Promise<void> {
  app.get<{ Params: { signalId: string; file: string }; Querystring: { download?: string } }>(
    '/api/chat-audio/:signalId/:file',
    async (req, reply) => {
      const filePath = resolveChatAudioFile(deps.dir, req.params.signalId, req.params.file);
      if (!filePath) return reply.code(404).send({ error: 'Audio file not found' });

      const stat = fs.statSync(filePath);
      const isWav = req.params.file.endsWith('.wav');
      reply.header('Content-Type', isWav ? 'audio/wav' : 'audio/mpeg');
      reply.header('Accept-Ranges', 'bytes');
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Content-Security-Policy', "default-src 'none'");
      reply.header('Cache-Control', 'private, max-age=86400');
      reply.header(
        'Content-Disposition',
        `${req.query.download === '1' ? 'attachment' : 'inline'}; filename="${req.params.file}"`
      );

      const range = req.headers.range;
      if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (match && (match[1] || match[2])) {
          let start: number;
          let end: number;
          if (!match[1]) {
            // Suffix range: last N bytes.
            start = Math.max(0, stat.size - Number(match[2]));
            end = stat.size - 1;
          } else {
            start = Number(match[1]);
            end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
          }
          if (start <= end && start < stat.size) {
            reply.code(206);
            reply.header('Content-Range', `bytes ${start}-${end}/${stat.size}`);
            reply.header('Content-Length', end - start + 1);
            return reply.send(fs.createReadStream(filePath, { start, end }));
          }
          reply.header('Content-Range', `bytes */${stat.size}`);
          return reply.code(416).send();
        }
      }

      reply.header('Content-Length', stat.size);
      return reply.send(fs.createReadStream(filePath));
    }
  );
}
