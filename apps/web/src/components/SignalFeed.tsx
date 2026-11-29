import { useMemo, useState } from 'react';
import { Coins, Film, Layers, MessageSquare, Pencil, Plus, Search, Trash2 } from 'lucide-react';
import type { SignalRecord, SignalVerdict } from '@agentapp/shared';
import { formatDurationSec, formatRelativeTime, formatUsd, shortAddress } from '../lib/format';

interface SignalFeedProps {
  signals: SignalRecord[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onNewChat: () => void;
  onDelete: (id: string) => Promise<void>;
  onRename: (id: string, title: string) => Promise<void>;
}

type FilterChip = 'all' | 'chat' | 'crypto' | 'video_clip' | 'pending' | 'filtered_out';

const VERDICT_BADGE: Record<SignalVerdict, string> = {
  BULLISH: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  NEUTRAL: 'bg-sky-500/15 text-sky-300 border-sky-500/30',
  HIGH_RISK: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
  UNKNOWN: 'bg-zinc-800 text-zinc-400 border-zinc-700',
};

export function SignalFeed({
  signals,
  selectedId,
  onSelect,
  onNewChat,
  onDelete,
  onRename,
}: SignalFeedProps) {
  const [query, setQuery] = useState('');
  const [chip, setChip] = useState<FilterChip>('all');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return signals.filter((s) => {
      if (chip === 'chat' && s.agentType !== 'chat') return false;
      if (chip === 'crypto' && s.agentType !== 'crypto') return false;
      if (chip === 'video_clip' && s.agentType !== 'video_clip') return false;
      if ((chip === 'pending' || chip === 'filtered_out') && s.status !== chip) return false;
      if (!q) return true;
      const hay = [
        s.title ?? '',
        s.rawText,
        s.extractedAddress,
        s.sourceChannelName ?? '',
        s.dexscreener?.baseToken.symbol ?? '',
        s.dexscreener?.baseToken.name ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [signals, query, chip]);

  return (
    <aside className="flex h-full flex-col border-r border-zinc-800/80 bg-zinc-950/75 backdrop-blur-md">
      <div className="border-b border-zinc-800/80 p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-zinc-300 uppercase">
            <Layers className="h-3.5 w-3.5 text-emerald-400" />
            Sessions ({signals.length})
          </h2>
          <button
            type="button"
            onClick={onNewChat}
            className="inline-flex items-center gap-1 rounded-md bg-emerald-500/15 px-2 py-1 text-[11px] font-semibold text-emerald-300 ring-1 ring-emerald-500/40 transition hover:bg-emerald-500/25"
          >
            <Plus className="h-3 w-3" />
            New Chat
          </button>
        </div>

        <div className="relative mb-2">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search chats, tokens, videos..."
            aria-label="Filter agent sessions"
            className="w-full rounded-md border border-zinc-800 bg-zinc-900/90 py-1.5 pr-2.5 pl-8 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-emerald-500/60 focus:outline-none"
          />
        </div>

        <div className="flex flex-wrap gap-1">
          {(
            [
              ['all', 'All'],
              ['chat', 'Chat'],
              ['crypto', 'Crypto'],
              ['video_clip', 'Video'],
              ['pending', 'Pending'],
              ['filtered_out', 'Filtered'],
            ] as const
          ).map(([val, label]) => (
            <button
              key={val}
              type="button"
              onClick={() => setChip(val)}
              className={`rounded px-2 py-0.5 text-[11px] font-medium transition ${
                chip === val
                  ? 'bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/40'
                  : 'bg-zinc-900/80 text-zinc-400 hover:text-zinc-200'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-2">
        {filtered.length === 0 ? (
          <div className="p-6 text-center text-xs text-zinc-500">
            No sessions yet. Type in the chat box to start, or switch to <strong>Crypto</strong> /{' '}
            <strong>Clipper</strong> mode above.
          </div>
        ) : (
          <ul className="space-y-1.5">
            {filtered.map((sig) => {
              const active = sig.id === selectedId;
              const isChat = sig.agentType === 'chat';
              const isVideo = sig.agentType === 'video_clip';
              const symbol =
                sig.dexscreener?.baseToken.symbol ?? shortAddress(sig.extractedAddress);
              const chain = sig.dexscreener?.chainId ?? sig.chainHint ?? 'unknown';
              const clipCount = sig.videoJob?.clips.length ?? 0;

              return (
                <li key={sig.id} className="group relative">
                  <button
                    type="button"
                    onClick={() => onSelect(sig.id)}
                    className={`w-full rounded-lg border p-2.5 pr-8 text-left transition ${
                      active
                        ? 'border-emerald-500/50 bg-zinc-900/90 shadow-sm'
                        : 'border-zinc-800/80 bg-zinc-900/45 hover:border-zinc-700 hover:bg-zinc-900/80'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        {isChat ? (
                          <MessageSquare className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                        ) : isVideo ? (
                          <Film className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                        ) : (
                          <Coins className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                        )}
                        {editingId === sig.id ? (
                          <input
                            type="text"
                            autoFocus
                            maxLength={120}
                            value={draftTitle}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => setDraftTitle(e.target.value)}
                            onKeyDown={async (e) => {
                              e.stopPropagation();
                              if (e.key === 'Escape') {
                                setEditingId(null);
                              } else if (e.key === 'Enter') {
                                e.preventDefault();
                                const next = draftTitle.trim();
                                setEditingId(null);
                                if (next && next !== (sig.title ?? '')) {
                                  await onRename(sig.id, next);
                                }
                              }
                            }}
                            onBlur={async () => {
                              const next = draftTitle.trim();
                              setEditingId(null);
                              if (next && next !== (sig.title ?? '')) {
                                await onRename(sig.id, next);
                              }
                            }}
                            aria-label="Rename session title"
                            className="w-full min-w-0 rounded border border-emerald-500/60 bg-zinc-950 px-1.5 py-0.5 text-xs font-semibold text-zinc-100 focus:outline-none"
                          />
                        ) : (
                          <span className="truncate text-sm font-semibold text-zinc-100">
                            {sig.title
                              ? sig.title
                              : isChat
                                ? 'General Chat'
                                : isVideo
                                  ? 'Video Clip Job'
                                  : `$${symbol}`}
                          </span>
                        )}
                        {!isChat && (
                          <span className="shrink-0 rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] font-medium text-zinc-400 uppercase">
                            {isVideo ? sig.videoJob?.aspectRatio ?? '9:16' : chain}
                          </span>
                        )}
                      </div>
                      <span
                        className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-semibold ${
                          isChat
                            ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                            : sig.status === 'analyzing'
                              ? 'border-amber-500/30 bg-amber-500/15 text-amber-300'
                              : sig.status === 'error'
                                ? 'border-rose-500/30 bg-rose-500/15 text-rose-300'
                                : sig.status === 'pending'
                                  ? 'border-zinc-700 bg-zinc-800 text-zinc-300'
                                  : sig.status === 'filtered_out'
                                    ? 'border-zinc-700 bg-zinc-900 text-zinc-500'
                                    : isVideo
                                      ? 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300'
                                      : VERDICT_BADGE[sig.verdict]
                        }`}
                      >
                        {isChat
                          ? 'CHAT'
                          : isVideo
                            ? sig.status === 'completed'
                              ? `${clipCount} CLIPS`
                              : sig.status.toUpperCase()
                            : sig.status === 'completed'
                              ? sig.verdict
                              : sig.status.toUpperCase()}
                      </span>
                    </div>

                    <div className="mt-1.5 flex items-center justify-between text-[11px] text-zinc-400">
                      <span className="truncate">
                        {isChat
                          ? 'General Agent Chat'
                          : isVideo
                            ? `${sig.videoJob?.sourceType === 'youtube' ? 'YouTube' : 'Local Video'}`
                            : sig.sourceType === 'telegram'
                              ? `TG: ${sig.sourceChannelName ?? sig.sourceChannelId}`
                              : 'Manual Scan'}
                      </span>
                      <span className="shrink-0">{formatRelativeTime(sig.createdAt)}</span>
                    </div>

                    {!isChat && (
                      <div className="mt-1 flex items-center justify-between text-[11px] text-zinc-500">
                        {isVideo ? (
                          <>
                            <span>Dur: {formatDurationSec(sig.videoJob?.durationSec)}</span>
                            <span>{sig.videoJob?.transcriptSource ?? 'none'}</span>
                          </>
                        ) : (
                          <>
                            <span>Liq: {formatUsd(sig.dexscreener?.liquidityUsd)}</span>
                            <span>Vol 24h: {formatUsd(sig.dexscreener?.volume.h24)}</span>
                          </>
                        )}
                      </div>
                    )}
                  </button>
                  <div
                    className={`absolute right-1.5 bottom-2 flex items-center gap-0.5 transition ${
                      active
                        ? 'opacity-80 hover:opacity-100'
                        : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setDraftTitle(
                          sig.title ??
                            (isChat ? 'General Chat' : isVideo ? 'Video Clip Job' : `$${symbol}`)
                        );
                        setEditingId(sig.id);
                      }}
                      aria-label="Rename session"
                      title="Rename session"
                      className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-emerald-300"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void onDelete(sig.id);
                      }}
                      aria-label="Delete session"
                      title="Close / delete session"
                      className="rounded p-1 text-zinc-500 hover:bg-rose-950/70 hover:text-rose-300"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </aside>
  );
}
