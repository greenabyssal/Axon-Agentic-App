export interface TokenTarget {
  kind: 'pair' | 'token';
  chainHint: string | null;
  address: string;
}

const DEXSCREENER_URL_RE =
  /https?:\/\/(?:www\.)?dexscreener\.com\/([a-z0-9-]+)\/([A-Za-z0-9]{25,66})/gi;
const NON_CHAIN_DEXSCREENER_SLUGS = new Set([
  'new-pairs',
  'gainers',
  'losers',
  'watchlist',
  'multicharts',
  'portfolio',
  'search',
]);
const EVM_ADDRESS_RE = /\b0x[a-fA-F0-9]{40}\b/;
const SOLANA_CANDIDATE_RE =
  /(?<![A-Za-z0-9+/=_-])[1-9A-HJ-NP-Za-km-z]{32,44}(?![A-Za-z0-9+/=_-])/g;

function isLikelySolanaAddress(candidate: string): boolean {
  const hasLower = /[a-z]/.test(candidate);
  const hasUpper = /[A-Z]/.test(candidate);
  const hasDigit = /[0-9]/.test(candidate);
  return hasLower && hasUpper && hasDigit;
}

export function extractPrimaryTokenTarget(rawText: string): TokenTarget | null {
  const text = rawText.trim();
  if (!text) return null;

  for (const dexMatch of text.matchAll(DEXSCREENER_URL_RE)) {
    const chainHint = dexMatch[1].toLowerCase();
    const address = dexMatch[2];
    if (NON_CHAIN_DEXSCREENER_SLUGS.has(chainHint)) continue;
    return {
      kind: 'pair',
      chainHint,
      address,
    };
  }

  const withoutUrls = text.replace(/https?:\/\/\S+/gi, ' ');

  const evmMatch = EVM_ADDRESS_RE.exec(withoutUrls);
  if (evmMatch) {
    return {
      kind: 'token',
      chainHint: null,
      address: evmMatch[0],
    };
  }

  for (const match of withoutUrls.matchAll(SOLANA_CANDIDATE_RE)) {
    const candidate = match[0];
    if (isLikelySolanaAddress(candidate)) {
      return {
        kind: 'token',
        chainHint: 'solana',
        address: candidate,
      };
    }
  }

  return null;
}
