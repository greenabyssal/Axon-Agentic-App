import fs from 'node:fs';
import path from 'node:path';
import { MAX_ATTACHMENT_BYTES, type ChatAttachment } from '@agentapp/shared';
import type { AppDatabase } from './db.js';
import type { LlmImage } from '../llm/adapters.js';

const EXT: Record<ChatAttachment['mimeType'], string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
};

/**
 * Type from the file's first bytes, not its name or the browser's claim. Only raster formats the
 * vision APIs accept; SVG (script-capable) and everything else is refused.
 */
export function sniffImageType(buf: Buffer): ChatAttachment['mimeType'] | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

export class AttachmentError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400
  ) {
    super(message);
  }
}

/** Chat images on disk (DATA_DIR/media/attachments/<id>.<ext>) with their rows in the DB. */
export class AttachmentStore {
  readonly dir: string;

  constructor(
    private readonly db: AppDatabase,
    dir: string
  ) {
    this.dir = path.resolve(dir);
    fs.mkdirSync(this.dir, { recursive: true });
  }

  private fileOf(a: Pick<ChatAttachment, 'id' | 'mimeType'>): string {
    return path.join(this.dir, `${a.id}${EXT[a.mimeType]}`);
  }

  save(buf: Buffer, originalName: string): ChatAttachment {
    if (buf.length === 0) throw new AttachmentError('Empty file');
    if (buf.length > MAX_ATTACHMENT_BYTES) {
      throw new AttachmentError(`Image is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB`, 413);
    }
    const mimeType = sniffImageType(buf);
    if (!mimeType) throw new AttachmentError('Only PNG, JPEG and WebP images are supported', 415);
    const filename = path.basename(originalName || 'image').replace(/[^\w.\- ()]+/g, '_').slice(0, 120) || 'image';
    const meta = this.db.insertAttachment({ filename, mimeType, sizeBytes: buf.length });
    fs.writeFileSync(this.fileOf(meta), buf);
    return meta;
  }

  /** Path + type for serving; null when unknown or the file is gone. */
  locate(id: string): { filePath: string; meta: ChatAttachment } | null {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
    const meta = this.db.getAttachment(id);
    if (!meta) return null;
    const filePath = this.fileOf(meta);
    return fs.existsSync(filePath) ? { filePath, meta } : null;
  }

  /**
   * Validates ids for a new message in this session: each must exist and not belong to another
   * message or session yet.
   */
  assertClaimable(ids: string[], signalId: string): void {
    for (const id of ids) {
      const a = this.db.getAttachment(id);
      if (!a || a.messageId || (a.signalId && a.signalId !== signalId)) {
        throw new AttachmentError(`Attachment ${id} is unknown or already used`);
      }
    }
  }

  loadForModel(attachments: ChatAttachment[]): LlmImage[] {
    const out: LlmImage[] = [];
    for (const a of attachments) {
      const file = this.fileOf(a);
      if (fs.existsSync(file)) out.push({ mimeType: a.mimeType, dataBase64: fs.readFileSync(file).toString('base64') });
    }
    return out;
  }

  deleteForSignal(signalId: string): void {
    for (const a of this.db.deleteAttachmentsBySignal(signalId)) fs.rmSync(this.fileOf(a), { force: true });
  }

  /** Drops uploads that were never sent (closed tab, removed preview), older than a day. */
  cleanupUnclaimed(maxAgeMs = 24 * 3600 * 1000): number {
    const removed = this.db.deleteUnclaimedAttachments(new Date(Date.now() - maxAgeMs).toISOString());
    for (const a of removed) fs.rmSync(this.fileOf(a), { force: true });
    return removed.length;
  }
}
