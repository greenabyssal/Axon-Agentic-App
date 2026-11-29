import { useState } from 'react';
import { Check, Copy, ExternalLink, RefreshCw } from 'lucide-react';
import type { SignalRecord } from '@agentapp/shared';
import { formatAge, formatPct, formatPrice, formatUsd, shortAddress } from '../lib/format';

interface TokenContextProps {
  signal: SignalRecord | null;
  refreshing: boolean;
  onRefresh: (signalId: string) => Promise<void>;
}

export function TokenContext({ signal, refreshing, onRefresh }: TokenContextProps) {
  const [copied, setCopied] = useState(false);

  if (!signal) {
    return (
      <aside className="flex h-full items-center justify-center border-l border-zinc-800/80 bg-zinc-950/75 p-6 text-center text-xs text-zinc-500 backdrop-blur-md">
        Select a signal to inspect live Dexscreener metrics.
      </aside>
    );
  }

  const snap = signal.dexscreener;
  const h24 = snap?.txns.h24;
  const totalTx = h24 ? h24.buys + h24.sells : 0;
  const buyPct = totalTx > 0 && h24 ? Math.round((h24.buys / totalTx) * 100) : 50;

  return (
    <aside className="flex h-full flex-col overflow-y-auto border-l border-zinc-800/80 bg-zinc-950/75 p-3.5 backdrop-blur-md">
      <div className="mb-3 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="truncate text-sm font-semibold text-zinc-100">
            {snap ? `${snap.baseToken.name} ($${snap.baseToken.symbol})` : 'Unresolved Token'}
          </h2>
          <p className="text-xs text-zinc-400">
            {snap ? `${snap.chainId.toUpperCase()} · ${snap.dexId}` : signal.chainHint ?? 'unknown'}
          </p>
        </div>

        <button
          type="button"
          onClick={() => void onRefresh(signal.id)}
          disabled={refreshing}
          aria-label="Refresh Dexscreener metrics"
          className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-300 hover:bg-zinc-800 disabled:opacity-50"
        >
          <RefreshCw className={`h-3 w-3 ${refreshing ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      <div className="mb-3 flex items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-900/70 px-2.5 py-2 text-xs">
        <span className="truncate font-mono text-zinc-300">
          {shortAddress(signal.extractedAddress)}
        </span>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              navigator.clipboard.writeText(signal.extractedAddress);
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }}
            className="rounded border border-zinc-700 px-1.5 py-0.5 text-[11px] text-zinc-300 hover:bg-zinc-800"
          >
            {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
          </button>
          {snap?.url && (
            <a
              href={snap.url}
              target="_blank"
              rel="noreferrer"
              className="rounded border border-zinc-700 p-1 text-zinc-300 hover:bg-zinc-800"
              aria-label="Open on Dexscreener"
            >
              <ExternalLink className="h-3 w-3" />
            </a>
          )}
        </div>
      </div>

      {!snap ? (
        <div className="rounded-lg border border-dashed border-zinc-800 p-4 text-xs text-zinc-400">
          Pair not found on Dexscreener yet. Click Refresh to check again.
        </div>
      ) : (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-2">
            {[
              ['Price USD', formatPrice(snap.priceUsd)],
              ['Liquidity', formatUsd(snap.liquidityUsd)],
              ['FDV / MCap', formatUsd(snap.marketCap ?? snap.fdv)],
              ['Pair Age', `${formatAge(snap.pairCreatedAt)} (${snap.pairCount} pairs)`],
            ].map(([label, value]) => (
              <div
                key={label}
                className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-2.5"
              >
                <div className="text-[11px] text-zinc-500">{label}</div>
                <div className="mt-0.5 text-sm font-semibold text-zinc-100">{value}</div>
              </div>
            ))}
          </div>

          <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-2.5">
            <div className="mb-2 text-[11px] font-semibold text-zinc-400 uppercase">
              Price Change
            </div>
            <div className="grid grid-cols-4 gap-1 text-center text-xs">
              {(
                [
                  ['5m', snap.priceChange.m5],
                  ['1h', snap.priceChange.h1],
                  ['6h', snap.priceChange.h6],
                  ['24h', snap.priceChange.h24],
                ] as const
              ).map(([tf, val]) => (
                <div key={tf} className="rounded bg-zinc-950/80 py-1.5">
                  <div className="text-[10px] text-zinc-500">{tf}</div>
                  <div
                    className={`font-semibold ${
                      val === null
                        ? 'text-zinc-400'
                        : val >= 0
                          ? 'text-emerald-400'
                          : 'text-rose-400'
                    }`}
                  >
                    {formatPct(val)}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-2.5">
            <div className="mb-2 flex items-center justify-between text-[11px]">
              <span className="font-semibold text-zinc-400 uppercase">24h Order Flow</span>
              <span className="text-zinc-300">Vol {formatUsd(snap.volume.h24)}</span>
            </div>
            <div className="h-2 overflow-hidden rounded-full bg-rose-500/60">
              <div
                className="h-full bg-emerald-400 transition-all"
                style={{ width: `${buyPct}%` }}
              />
            </div>
            <div className="mt-1.5 flex justify-between text-[11px] text-zinc-400">
              <span>Buys: {h24?.buys ?? 0}</span>
              <span>Sells: {h24?.sells ?? 0}</span>
            </div>
          </div>

          {(snap.websites.length > 0 || snap.socials.length > 0) && (
            <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-2.5">
              <div className="mb-2 text-[11px] font-semibold text-zinc-400 uppercase">Links</div>
              <div className="flex flex-wrap gap-1.5">
                {snap.websites.map((w) => (
                  <a
                    key={w}
                    href={w}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-[11px] text-zinc-300 hover:border-emerald-500/50"
                  >
                    Website <ExternalLink className="h-2.5 w-2.5" />
                  </a>
                ))}
                {snap.socials.map((s) => (
                  <a
                    key={`${s.type}-${s.url}`}
                    href={s.url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-[11px] text-zinc-300 capitalize hover:border-emerald-500/50"
                  >
                    {s.type} <ExternalLink className="h-2.5 w-2.5" />
                  </a>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </aside>
  );
}
