import type { WebClient } from './safeHttp.js';
import { decodeEntities, stripTags } from './extract.js';

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

export type SearchProvider = 'brave' | 'tavily' | 'duckduckgo';

export interface SearchOutcome {
  provider: SearchProvider;
  results: SearchResult[];
  /** Why a configured provider was skipped (shown to the model next to the results). */
  notes: string[];
}

async function searchBrave(client: WebClient, key: string, query: string, max: number): Promise<SearchResult[]> {
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${max}`;
  const res = await client(url, { headers: { Accept: 'application/json', 'X-Subscription-Token': key } });
  if (res.status !== 200) throw new Error(`Brave Search HTTP ${res.status}`);
  const data = JSON.parse(res.body.toString('utf8')) as {
    web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
  };
  return (data.web?.results ?? []).slice(0, max).map((r) => ({
    title: stripTags(r.title ?? ''),
    url: r.url ?? '',
    snippet: stripTags(r.description ?? ''),
  }));
}

async function searchTavily(client: WebClient, key: string, query: string, max: number): Promise<SearchResult[]> {
  const res = await client('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ query, max_results: max }),
  });
  if (res.status !== 200) throw new Error(`Tavily HTTP ${res.status}`);
  const data = JSON.parse(res.body.toString('utf8')) as {
    results?: Array<{ title?: string; url?: string; content?: string }>;
  };
  return (data.results ?? []).slice(0, max).map((r) => ({
    title: r.title ?? '',
    url: r.url ?? '',
    snippet: (r.content ?? '').replace(/\s+/g, ' ').slice(0, 400),
  }));
}

/** DuckDuckGo result links go through /l/?uddg=<target>; unwrap to the real URL. */
function unwrapDdgHref(href: string): string {
  const raw = decodeEntities(href);
  try {
    const u = new URL(raw, 'https://duckduckgo.com');
    const target = u.searchParams.get('uddg');
    return target ?? u.toString();
  } catch {
    return raw;
  }
}

export function parseDuckDuckGoHtml(html: string, max: number): SearchResult[] {
  const results: SearchResult[] = [];
  const blocks = html.split(/<div[^>]+class="[^"]*\bresult\b/).slice(1);
  for (const block of blocks) {
    if (results.length >= max) break;
    if (/result--ad\b/.test(block.slice(0, 200))) continue;
    const link = /<a[^>]+class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(block)
      ?? /<a[^>]+href="([^"]+)"[^>]+class="[^"]*\bresult__a\b[^"]*"[^>]*>([\s\S]*?)<\/a>/.exec(block);
    if (!link) continue;
    const url = unwrapDdgHref(link[1]);
    if (!/^https?:\/\//i.test(url) || /duckduckgo\.com\/y\.js/.test(url)) continue;
    const snippet = /class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|td)>/.exec(block)?.[1] ?? '';
    results.push({ title: stripTags(link[2]), url, snippet: stripTags(snippet) });
  }
  return results;
}

async function searchDuckDuckGo(client: WebClient, query: string, max: number): Promise<SearchResult[]> {
  let res;
  try {
    res = await client(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, { timeoutMs: 8000 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `DuckDuckGo could not be reached from this network (${msg}); some ISPs block it at DNS level. Add a Tavily (free tier) or Brave Search API key in Settings -> Tools -> Web Search.`
    );
  }
  const html = res.body.toString('utf8');
  if (res.status === 202 || /anomaly-modal|challenge-form|captcha/i.test(html)) {
    throw new Error(
      'DuckDuckGo refused the automated search (anti-bot check). Add a Brave Search or Tavily API key in Settings -> Tools -> Web Search for reliable results.'
    );
  }
  if (res.status !== 200) throw new Error(`DuckDuckGo HTTP ${res.status}`);
  return parseDuckDuckGoHtml(html, max);
}

/** Brave or Tavily when a key is set (in that order), DuckDuckGo otherwise or as fallback. */
export async function searchWeb(input: {
  query: string;
  maxResults: number;
  keys: { brave?: string; tavily?: string };
  client: WebClient;
}): Promise<SearchOutcome> {
  const notes: string[] = [];
  const max = Math.min(Math.max(input.maxResults, 1), 10);
  const keyed: Array<[SearchProvider, string | undefined, typeof searchBrave]> = [
    ['brave', input.keys.brave, searchBrave],
    ['tavily', input.keys.tavily, searchTavily],
  ];
  for (const [provider, key, fn] of keyed) {
    if (!key) continue;
    try {
      return { provider, results: await fn(input.client, key, input.query, max), notes };
    } catch (err) {
      notes.push(`${provider} failed (${err instanceof Error ? err.message : String(err)}), fell back.`);
    }
  }
  return { provider: 'duckduckgo', results: await searchDuckDuckGo(input.client, input.query, max), notes };
}
