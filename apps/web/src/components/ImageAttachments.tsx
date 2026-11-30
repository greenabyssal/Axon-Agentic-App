import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from 'react';
import { Film, Loader2, Music2, Paperclip, X } from 'lucide-react';
import { MAX_ATTACHMENT_BYTES, MAX_CHAT_ATTACHMENTS, type ChatAttachment } from '@agentapp/shared';
import { api } from '../lib/api';

const ACCEPTED = ['image/png', 'image/jpeg', 'image/webp'];
const VIDEO_EXTS = ['.mp4', '.mov', '.mkv', '.webm', '.m4v', '.avi'];
/** Same cap as the server's multipart limit for /api/media/upload. */
const MAX_VIDEO_BYTES = 500 * 1024 * 1024;

const AUDIO_EXTS = ['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.opus', '.flac'];

const hasExt = (f: File, exts: string[]) => exts.some((ext) => f.name.toLowerCase().endsWith(ext));
/** Videos and music/sound files are uploaded to Axon's media folder and named in the message. */
const mediaKindOf = (f: File): 'video' | 'audio' | null =>
  f.type.startsWith('video/') || hasExt(f, VIDEO_EXTS)
    ? 'video'
    : f.type.startsWith('audio/') || hasExt(f, AUDIO_EXTS)
      ? 'audio'
      : null;

interface PendingImage {
  localId: string;
  kind: 'image' | 'video' | 'audio';
  name: string;
  sizeBytes: number;
  /** Server path of an uploaded video (named in the message so Axon can clip it). */
  path?: string;
  previewUrl: string;
  status: 'uploading' | 'ready' | 'error';
  id?: string;
  error?: string;
}

/**
 * Images and videos picked, pasted or dropped into the chat input, uploaded right away. Images go
 * to the model; videos are stored in Axon's uploads and named in the message text.
 */
export function useImageAttachments() {
  const [images, setImages] = useState<PendingImage[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const imagesRef = useRef(images);
  imagesRef.current = images;

  useEffect(
    () => () => {
      for (const img of imagesRef.current) URL.revokeObjectURL(img.previewUrl);
    },
    []
  );

  const addFiles = useCallback((files: File[]) => {
    setNotice(null);
    const room = MAX_CHAT_ATTACHMENTS - imagesRef.current.filter((i) => i.kind === 'image').length;
    const picked: File[] = [];
    for (const f of files) {
      const mediaKind = mediaKindOf(f);
      if (mediaKind) {
        if (f.size > MAX_VIDEO_BYTES) {
          setNotice(`${f.name} is larger than ${MAX_VIDEO_BYTES / 1024 / 1024} MB`);
          continue;
        }
        const localId = crypto.randomUUID();
        setImages((prev) => [
          ...prev,
          { localId, kind: mediaKind, name: f.name, sizeBytes: f.size, previewUrl: '', status: 'uploading' },
        ]);
        api
          .uploadVideoFile(f)
          .then((res) =>
            setImages((prev) =>
              prev.map((p) => (p.localId === localId ? { ...p, status: 'ready', path: res.path } : p))
            )
          )
          .catch((err) =>
            setImages((prev) =>
              prev.map((p) =>
                p.localId === localId
                  ? { ...p, status: 'error', error: err instanceof Error ? err.message : 'Upload failed' }
                  : p
              )
            )
          );
        continue;
      }
      if (!ACCEPTED.includes(f.type)) {
        setNotice(`${f.name || 'File'}: only images (PNG/JPEG/WebP), videos (MP4/MOV/MKV/WebM) or audio (MP3/WAV/M4A/OGG/FLAC)`);
      } else if (f.size > MAX_ATTACHMENT_BYTES) {
        setNotice(`${f.name || 'Image'} is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB`);
      } else if (picked.length >= room) {
        setNotice(`At most ${MAX_CHAT_ATTACHMENTS} images per message`);
      } else {
        picked.push(f);
      }
    }
    for (const file of picked) {
      const localId = crypto.randomUUID();
      const name = file.name && file.name !== 'image.png' ? file.name : `screenshot-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.png`;
      const entry: PendingImage = {
        localId,
        kind: 'image',
        name,
        sizeBytes: file.size,
        previewUrl: URL.createObjectURL(file),
        status: 'uploading',
      };
      setImages((prev) => [...prev, entry]);
      const named = new File([file], name, { type: file.type });
      api
        .uploadAttachment(named)
        .then((meta) =>
          setImages((prev) => prev.map((p) => (p.localId === localId ? { ...p, status: 'ready', id: meta.id } : p)))
        )
        .catch((err) =>
          setImages((prev) =>
            prev.map((p) =>
              p.localId === localId
                ? { ...p, status: 'error', error: err instanceof Error ? err.message : 'Upload failed' }
                : p
            )
          )
        );
    }
  }, []);

  const remove = useCallback((localId: string) => {
    setImages((prev) => {
      const gone = prev.find((p) => p.localId === localId);
      if (gone?.previewUrl) URL.revokeObjectURL(gone.previewUrl);
      return prev.filter((p) => p.localId !== localId);
    });
  }, []);

  const clear = useCallback(() => {
    for (const img of imagesRef.current) if (img.previewUrl) URL.revokeObjectURL(img.previewUrl);
    setImages([]);
    setNotice(null);
  }, []);

  const onPaste = useCallback(
    (e: ClipboardEvent<HTMLTextAreaElement>) => {
      const files = [...e.clipboardData.items]
        .filter((it) => it.kind === 'file' && it.type.startsWith('image/'))
        .map((it) => it.getAsFile())
        .filter((f): f is File => Boolean(f));
      if (files.length > 0) {
        e.preventDefault();
        addFiles(files);
      }
    },
    [addFiles]
  );

  const dropProps = {
    onDragOver: (e: DragEvent<HTMLElement>) => {
      if ([...e.dataTransfer.items].some((it) => it.kind === 'file')) e.preventDefault();
    },
    onDrop: (e: DragEvent<HTMLElement>) => {
      const files = [...e.dataTransfer.files].filter((f) => f.type.startsWith('image/') || mediaKindOf(f));
      if (files.length > 0) {
        e.preventDefault();
        addFiles(files);
      }
    },
  };

  return {
    images,
    notice,
    addFiles,
    remove,
    clear,
    onPaste,
    dropProps,
    uploading: images.some((i) => i.status === 'uploading'),
    readyIds: images.filter((i) => i.kind === 'image' && i.status === 'ready' && i.id).map((i) => i.id!),
    /** Lines appended to the message for uploaded videos (empty when there are none). */
    videoNote: images
      .filter((i) => i.kind !== 'image' && i.status === 'ready' && i.path)
      .map(
        (i) =>
          `📎 ${i.kind === 'audio' ? 'Audio' : 'Video'}: ${i.name} (${(i.sizeBytes / 1024 / 1024).toFixed(1)} MB) — ${i.path}`
      )
      .join('\n'),
  };
}

export function ImageTray({
  images,
  notice,
  onRemove,
}: {
  images: PendingImage[];
  notice: string | null;
  onRemove: (localId: string) => void;
}) {
  if (images.length === 0 && !notice) return null;
  return (
    <div className="mb-2 space-y-1">
      {images.length > 0 && (
        <div className="flex flex-wrap gap-2" aria-label="Attached images">
          {images.map((img) => (
            <div
              key={img.localId}
              title={img.error ?? img.name}
              className={`relative h-16 w-16 overflow-hidden rounded-lg border ${
                img.status === 'error' ? 'border-rose-500/60' : 'border-zinc-700'
              } bg-zinc-900`}
            >
              {img.kind !== 'image' ? (
                <div className="flex h-full w-full flex-col items-center justify-center gap-0.5 p-1 text-zinc-400">
                  {img.kind === 'audio' ? <Music2 className="h-5 w-5" /> : <Film className="h-5 w-5" />}
                  <span className="w-full truncate text-center text-[9px]">{img.name}</span>
                </div>
              ) : (
                <img src={img.previewUrl} alt={img.name} className="h-full w-full object-cover" />
              )}
              {img.status === 'uploading' && (
                <div className="absolute inset-0 flex items-center justify-center bg-zinc-950/60">
                  <Loader2 className="h-4 w-4 animate-spin text-emerald-300" />
                </div>
              )}
              <button
                type="button"
                onClick={() => onRemove(img.localId)}
                aria-label={`Remove ${img.name}`}
                className="absolute top-0.5 right-0.5 rounded-full bg-zinc-950/80 p-0.5 text-zinc-300 hover:text-rose-300"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ))}
        </div>
      )}
      {(notice || images.some((i) => i.status === 'error')) && (
        <p className="text-xs text-rose-400" role="alert">
          {notice ?? images.find((i) => i.status === 'error')?.error}
        </p>
      )}
    </div>
  );
}

export function AttachImageButton({ onFiles, disabled }: { onFiles: (files: File[]) => void; disabled?: boolean }) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept={[...ACCEPTED, 'video/*', ...VIDEO_EXTS, 'audio/*', ...AUDIO_EXTS].join(',')}
        multiple
        hidden
        onChange={(e) => {
          onFiles([...(e.target.files ?? [])]);
          e.target.value = '';
        }}
      />
      <button
        type="button"
        disabled={disabled}
        onClick={() => inputRef.current?.click()}
        aria-label="Attach image, video or audio"
        title="Attach image, video or audio (or paste / drop a screenshot)"
        className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-400 transition hover:border-emerald-500/40 hover:text-emerald-300 disabled:opacity-40"
      >
        <Paperclip className="h-4 w-4" />
      </button>
    </>
  );
}

export function MessageImages({ attachments }: { attachments: ChatAttachment[] }) {
  return (
    <div className="mb-2 flex flex-wrap gap-2">
      {attachments.map((a) => (
        <a
          key={a.id}
          href={`/api/attachments/${a.id}`}
          target="_blank"
          rel="noreferrer"
          title={a.filename}
          className="block h-24 w-24 overflow-hidden rounded-lg border border-emerald-500/20 bg-zinc-900"
        >
          <img src={`/api/attachments/${a.id}`} alt={a.filename} className="h-full w-full object-cover" loading="lazy" />
        </a>
      ))}
    </div>
  );
}
