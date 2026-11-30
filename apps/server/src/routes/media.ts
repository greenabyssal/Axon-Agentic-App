import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance } from 'fastify';
import {
  MediaSettingsSchema,
  MixClipAudioInputSchema,
  VideoJobInputSchema,
  type MediaSettingsPublic,
} from '@agentapp/shared';
import type { AppDatabase } from '../storage/db.js';
import { maskSecret, type SecretVault } from '../storage/vault.js';
import type { MediaRunner } from '../media/runner.js';
import { resolveGeminiAudioKey } from '../media/audioGenerator.js';
import type { VideoClipOrchestrator } from '../media/clipOrchestrator.js';

// Videos for Clipper jobs, and music / sound files sent in chat for clip audio mixing.
const UPLOAD_EXTS = new Set([
  '.mp4', '.mov', '.mkv', '.webm', '.m4v', '.avi',
  '.mp3', '.wav', '.m4a', '.aac', '.ogg', '.opus', '.flac',
]);

async function toPublicMediaSettings(
  db: AppDatabase,
  vault: SecretVault,
  runner: MediaRunner
): Promise<MediaSettingsPublic> {
  const cfg = db.getMediaSettings();
  const key = vault.getSttKey();
  const geminiKey = resolveGeminiAudioKey(db, vault);
  const [ffmpeg, ffprobe, ytDlp] = await Promise.all([
    runner.checkBinary(cfg.ffmpegPath, ['-version']),
    runner.checkBinary(cfg.ffprobePath, ['-version']),
    runner.checkBinary(cfg.ytDlpPath, ['--version']),
  ]);
  return {
    ...cfg,
    hasSttApiKey: Boolean(key),
    sttApiKeyPreview: maskSecret(key),
    hasGeminiAudioKey: Boolean(geminiKey),
    geminiAudioKeyPreview: maskSecret(geminiKey),
    binaries: { ffmpeg, ffprobe, ytDlp },
  };
}

export async function registerMediaRoutes(
  app: FastifyInstance,
  deps: {
    db: AppDatabase;
    vault: SecretVault;
    runner: MediaRunner;
    videoOrchestrator: VideoClipOrchestrator;
    mediaDir: string;
  }
): Promise<void> {
  const { db, vault, runner, videoOrchestrator, mediaDir } = deps;

  app.get('/api/media/settings', async () => {
    return toPublicMediaSettings(db, vault, runner);
  });

  app.put('/api/media/settings', async (req, reply) => {
    const parsed = MediaSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid media settings' });
    }
    const { sttApiKey, geminiAudioKey, ...rest } = parsed.data;
    db.updateMediaSettings(rest);
    if (sttApiKey) {
      vault.setSttKey(sttApiKey);
    }
    if (geminiAudioKey) {
      vault.setGeminiAudioKey(geminiAudioKey);
    }
    return toPublicMediaSettings(db, vault, runner);
  });

  app.post('/api/media/upload', async (req, reply) => {
    if (!req.isMultipart()) {
      return reply.code(400).send({ error: 'Multipart file upload required' });
    }
    const file = await req.file();
    if (!file) {
      return reply.code(400).send({ error: 'No file uploaded' });
    }
    const ext = path.extname(file.filename || '').toLowerCase();
    if (!UPLOAD_EXTS.has(ext)) {
      return reply.code(400).send({
        error: `Unsupported file type. Allowed: ${[...UPLOAD_EXTS].join(', ')}`,
      });
    }
    const safeStem =
      path
        .basename(file.filename, ext)
        .replace(/[^a-zA-Z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48) || 'video';
    const storedName = `${crypto.randomUUID().slice(0, 8)}-${safeStem}${ext}`;
    const uploadsDir = path.join(path.resolve(mediaDir), 'uploads');
    fs.mkdirSync(uploadsDir, { recursive: true });
    const dest = path.join(uploadsDir, storedName);
    await pipeline(file.file, fs.createWriteStream(dest));
    const stat = fs.statSync(dest);
    return reply.code(201).send({
      filename: storedName,
      originalName: file.filename,
      sizeBytes: stat.size,
      // Absolute path, so a video sent in chat can be named in the message and clipped from there.
      path: dest,
    });
  });

  app.post('/api/video-jobs', async (req, reply) => {
    const parsed = VideoJobInputSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid video job' });
    }
    try {
      const job = await videoOrchestrator.startVideoJob(parsed.data);
      return reply.code(201).send(job);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post<{ Params: { id: string; clipId: string } }>(
    '/api/video-jobs/:id/clips/:clipId/render',
    async (req, reply) => {
      try {
        return await videoOrchestrator.renderClip(req.params.id, req.params.clipId);
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  app.post<{ Params: { id: string } }>('/api/video-jobs/:id/render-all', async (req, reply) => {
    try {
      return await videoOrchestrator.renderAllClips(req.params.id);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post<{ Params: { id: string; clipId: string } }>(
    '/api/video-jobs/:id/clips/:clipId/mix-audio',
    async (req, reply) => {
      const parsed = MixClipAudioInputSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply
          .code(400)
          .send({ error: parsed.error.issues[0]?.message ?? 'Invalid audio mix options' });
      }
      try {
        return await videoOrchestrator.mixClipAudio(req.params.id, req.params.clipId, parsed.data);
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // Grab a source frame for the clip panel (to check or draw the facecam box).
  app.post<{ Params: { id: string }; Body: { atSec?: number } }>('/api/video-jobs/:id/preview-frame', async (req, reply) => {
    try {
      const at = Number(req.body?.atSec);
      const job = videoOrchestrator.getJob(req.params.id);
      const fallback = job.clips[0] ? job.clips[0].startSec + Math.min(2, (job.clips[0].endSec - job.clips[0].startSec) / 2) : 0;
      const { signal } = await videoOrchestrator.extractPreviewFrame(req.params.id, Number.isFinite(at) ? at : fallback);
      return signal;
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // The user dragged a box around the facecam on the preview frame.
  app.post<{ Params: { id: string }; Body: { x?: number; y?: number; w?: number; h?: number } }>(
    '/api/video-jobs/:id/facecam',
    async (req, reply) => {
      try {
        const b = req.body ?? {};
        const { signal } = videoOrchestrator.setFacecam(req.params.id, {
          x: Number(b.x),
          y: Number(b.y),
          w: Number(b.w),
          h: Number(b.h),
        });
        return signal;
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  app.post<{ Params: { id: string } }>('/api/video-jobs/:id/facecam/detect', async (req, reply) => {
    try {
      const { signal, guess, saved } = await videoOrchestrator.detectFacecamForJob(req.params.id);
      return { signal, found: Boolean(guess), saved, confidence: guess?.confidence ?? null };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get<{ Params: { id: string } }>('/api/video-jobs/:id/preview-frame', async (req, reply) => {
    try {
      const filePath = videoOrchestrator.getPreviewFramePath(req.params.id);
      reply.header('Content-Type', 'image/jpeg');
      reply.header('Cache-Control', 'no-store');
      return reply.send(fs.createReadStream(filePath));
    } catch (err) {
      return reply.code(404).send({ error: err instanceof Error ? err.message : 'Frame not found' });
    }
  });

  app.get<{ Params: { id: string; clipId: string }; Querystring: { download?: string } }>(
    '/api/video-jobs/:id/clips/:clipId/file',
    async (req, reply) => {
      try {
        const { filePath, title } = videoOrchestrator.getClipFilePath(
          req.params.id,
          req.params.clipId
        );
        const stat = fs.statSync(filePath);
        const safeName = `${title.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 48) || 'clip'}.mp4`;

        reply.header('Accept-Ranges', 'bytes');
        reply.header('Content-Type', 'video/mp4');
        if (req.query.download === '1') {
          reply.header('Content-Disposition', `attachment; filename="${safeName}"`);
        }

        const range = req.headers.range;
        if (range) {
          const match = /^bytes=(\d*)-(\d*)$/.exec(range);
          if (match) {
            const start = match[1] ? Number(match[1]) : 0;
            const end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
            if (start <= end && start < stat.size) {
              reply.code(206);
              reply.header('Content-Range', `bytes ${start}-${end}/${stat.size}`);
              reply.header('Content-Length', end - start + 1);
              return reply.send(fs.createReadStream(filePath, { start, end }));
            }
          }
        }

        reply.header('Content-Length', stat.size);
        return reply.send(fs.createReadStream(filePath));
      } catch (err) {
        return reply.code(404).send({ error: err instanceof Error ? err.message : 'Clip not found' });
      }
    }
  );
}
