import type { DexscreenerSnapshot } from '@agentapp/shared';
import type { TokenTarget } from './extractor.js';

interface RawDexPair {
  chainId?: string;
  dexId?: string;
  url?: string;
  pairAddress?: string;
  baseToken?: { address?: string; name?: string; symbol?: string };
  quoteToken?: { address?: string; name?: string; symbol?: string };
  priceUsd?: string;
  txns?: {
    m5?: { buys?: number; sells?: number };
    h1?: { buys?: number; sells?: number };
    h24?: { buys?: number; sells?: number };
  };
  volume?: { m5?: number; h1?: number; h24?: number };
  priceChange?: { m5?: number; h1?: number; h6?: number; h24?: number };
  liquidity?: { usd?: number };
  fdv?: number;
  marketCap?: number;
  pairCreatedAt?: number;
  info?: {
    websites?: Array<{ url?: string }>;
    socials?: Array<{ type?: string; url?: string }>;
  };
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function txnsOrNull(
  t: { buys?: number; sells?: number } | undefined
): { buys: number; sells: number } | null {
  if (!t || typeof t.buys !== 'number' || typeof t.sells !== 'number') return null;
  return { buys: t.buys, sells: t.sells };
}

async function fetchJsonWithRetry(
  url: string,
  fetchFn: typeof fetch
): Promise<{ pairs?: RawDexPair[] | null } | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetchFn(url, {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (res.status === 429 && attempt === 0) {
        await new Promise((r) => setTimeout(r, 300));
        continue;
      }
      if (!res.ok) {
        throw new Error(`Dexscreener HTTP ${res.status}`);
      }
      return (await res.json()) as { pairs?: RawDexPair[] | null };
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

function normalizePrimaryPair(pairs: RawDexPair[]): DexscreenerSnapshot | null {
  const valid = pairs.filter((p) => p.pairAddress && p.baseToken?.address);
  if (valid.length === 0) return null;

  const sorted = [...valid].sort(
    (a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0)
  );
  const top = sorted[0];

  return {
    chainId: top.chainId ?? 'unknown',
    dexId: top.dexId ?? 'unknown',
    pairAddress: top.pairAddress ?? '',
    baseToken: {
      name: top.baseToken?.name ?? 'Unknown',
      symbol: top.baseToken?.symbol ?? 'UNKNOWN',
      address: top.baseToken?.address ?? '',
    },
    quoteToken: {
      name: top.quoteToken?.name ?? '',
      symbol: top.quoteToken?.symbol ?? '',
      address: top.quoteToken?.address ?? '',
    },
    priceUsd: top.priceUsd ?? null,
    priceChange: {
      m5: numOrNull(top.priceChange?.m5),
      h1: numOrNull(top.priceChange?.h1),
      h6: numOrNull(top.priceChange?.h6),
      h24: numOrNull(top.priceChange?.h24),
    },
    liquidityUsd: numOrNull(top.liquidity?.usd),
    fdv: numOrNull(top.fdv),
    marketCap: numOrNull(top.marketCap),
    volume: {
      m5: numOrNull(top.volume?.m5),
      h1: numOrNull(top.volume?.h1),
      h24: numOrNull(top.volume?.h24),
    },
    txns: {
      m5: txnsOrNull(top.txns?.m5),
      h1: txnsOrNull(top.txns?.h1),
      h24: txnsOrNull(top.txns?.h24),
    },
    pairCreatedAt: numOrNull(top.pairCreatedAt),
    url: top.url ?? `https://dexscreener.com/${top.chainId ?? ''}/${top.pairAddress ?? ''}`,
    websites: (top.info?.websites ?? [])
      .map((w) => w.url)
      .filter((u): u is string => Boolean(u)),
    socials: (top.info?.socials ?? [])
      .filter((s): s is { type: string; url: string } => Boolean(s.type && s.url)),
    pairCount: valid.length,
    fetchedAt: new Date().toISOString(),
  };
}

export async function fetchDexscreenerSnapshot(
  target: TokenTarget,
  fetchImpl?: typeof fetch
): Promise<DexscreenerSnapshot | null> {
  const fetchFn = fetchImpl ?? fetch;

  if (target.kind === 'pair' && target.chainHint) {
    const pairUrl = `https://api.dexscreener.com/latest/dex/pairs/${encodeURIComponent(
      target.chainHint
    )}/${encodeURIComponent(target.address)}`;
    const data = await fetchJsonWithRetry(pairUrl, fetchFn);
    const pairs = data?.pairs ?? [];
    if (pairs && pairs.length > 0) {
      return normalizePrimaryPair(pairs);
    }
  }

  const tokenUrl = `https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(
    target.address
  )}`;
  const data = await fetchJsonWithRetry(tokenUrl, fetchFn);
  const pairs = data?.pairs ?? [];
  if (!pairs || pairs.length === 0) return null;
  return normalizePrimaryPair(pairs);
}
