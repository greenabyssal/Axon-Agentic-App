import type { AgentType, MemoryCategory, UserMemoryInput, UserMemoryRecord } from '@agentapp/shared';

const VALID_CATEGORIES = new Set<MemoryCategory>(['persona', 'preference', 'workflow', 'lesson', 'fact']);
const STOP_WORDS = new Set([
  'siapa', 'apa', 'what', 'who', 'bukan', 'mana', 'gimana', 'kenapa',
  'yang', 'dan', 'untuk', 'dengan', 'dari', 'atau', 'bisa', 'kamu', 'aku', 'the', 'and', 'for', 'with',
]);

export function tokenizeForSimilarity(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s_-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  return new Set(words);
}

export function computeMemoryOverlap(a: string, b: string): number {
  const setA = tokenizeForSimilarity(a);
  const setB = tokenizeForSimilarity(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersect = 0;
  for (const token of setA) {
    if (setB.has(token)) intersect++;
  }
  const union = setA.size + setB.size - intersect;
  return union === 0 ? 0 : intersect / union;
}

export function extractDirectMemoryFromUserMessage(rawText: string): UserMemoryInput | null {
  const text = rawText.trim();
  if (!text || text.length > 260) return null;

  const aiNameMatch =
    /(?:nama panggilan(?:\s*mu|\s+kamu)|panggilan(?:\s*mu|\s+kamu)|panggil dirimu|panggil kamu|nama(?:\s*mu|\s+kamu))\s+(?:sekarang\s+)?(?:jadi\s+|adalah\s+)?["'“”]?([A-Za-z0-9][A-Za-z0-9_-]{1,31})["'“”]?/i.exec(
      text
    ) ??
    /(?:your name is|your nickname is|call yourself|i(?:'| wi)?ll call you)\s+(?:now\s+)?["'“”]?([A-Za-z0-9][A-Za-z0-9_-]{1,31})["'“”]?/i.exec(
      text
    );

  if (aiNameMatch) {
    const nickname = aiNameMatch[1].trim();
    if (!STOP_WORDS.has(nickname.toLowerCase())) {
      return {
        category: 'persona',
        content: `AI assistant name is ${nickname} (MY own name is "${nickname}", NOT the user's name).`,
        source: 'auto',
      };
    }
  }

  const userNameMatch =
    /(?:panggil aku|nama aku|namaku|my name is|call me)\s+(?:sekarang\s+)?["'“”]?([A-Za-z0-9][A-Za-z0-9_-]{1,31})["'“”]?/i.exec(
      text
    );
  if (userNameMatch) {
    const userName = userNameMatch[1].trim();
    if (!STOP_WORDS.has(userName.toLowerCase())) {
      return {
        category: 'fact',
        content: `The human user prefers to be called "${userName}".`,
        source: 'auto',
      };
    }
  }

  const lessonMatch =
    /^(?:lain kali|ke depannya|next time|jangan terlalu|jangan ulangi|hindari|avoid)[,:!]?\s+(.{6,220})$/i.exec(
      text
    );
  if (lessonMatch) {
    return {
      category: 'lesson',
      content: text.slice(0, 240),
      source: 'auto',
    };
  }

  const prefMatch =
    /^(?:ingat(?:\s+ya|\s+ini|\s+bahwa)?|mulai sekarang|tolong selalu|selalu ingat|jangan lupa|remember(?:\s+that)?|from now on)[,:!]?\s+(.{4,220})$/i.exec(
      text
    );
  if (prefMatch) {
    return {
      category: 'preference',
      content: prefMatch[1].trim(),
      source: 'auto',
    };
  }

  return null;
}

export function resolveAiAssistantName(memories: UserMemoryRecord[]): string {
  for (const m of memories) {
    if (m.category !== 'persona') continue;
    const match =
      /AI assistant name is ([A-Za-z0-9_-]{2,32})/i.exec(m.content) ??
      /My nickname is ([A-Za-z0-9_-]{2,32})/i.exec(m.content);
    if (match) return match[1];
  }
  return 'Axon';
}

export function extractAndStripMemoryTags(rawText: string): {
  cleanText: string;
  extracted: UserMemoryInput[];
} {
  const extracted: UserMemoryInput[] = [];
  const tagRe = /\[\[MEMORY:(persona|preference|workflow|lesson|fact)\|([^\]]+)\]\]/gi;

  const cleanText = rawText
    .replace(tagRe, (_full, catRaw: string, contentRaw: string) => {
      const cat = catRaw.toLowerCase() as MemoryCategory;
      const content = contentRaw.trim().slice(0, 400);
      if (VALID_CATEGORIES.has(cat) && content) {
        extracted.push({ category: cat, content, source: 'auto' });
      }
      return '';
    })
    .trim();

  return { cleanText, extracted };
}

const MODE_KEYWORDS: Record<AgentType, string[]> = {
  video_clip: ['video', 'clip', 'youtube', 'ffmpeg', 'subtitle', 'srt', 'bgm', 'sfx', 'audio', 'hook', 'shorts', 'reels'],
  crypto: ['crypto', 'token', 'dex', 'dexscreener', 'solana', 'liquidity', 'rug', 'memecoin', 'telegram', 'ca'],
  chat: [],
};

export function selectRelevantMemories(opts: {
  memories: UserMemoryRecord[];
  queryText: string;
  agentType: AgentType;
  limit?: number;
}): UserMemoryRecord[] {
  const limit = opts.limit ?? 12;
  if (opts.memories.length <= limit) return opts.memories;

  const queryTokens = tokenizeForSimilarity(opts.queryText);
  const modeTokens = new Set(MODE_KEYWORDS[opts.agentType] ?? []);

  const pinned: UserMemoryRecord[] = [];
  const rest: Array<{ mem: UserMemoryRecord; score: number; idx: number }> = [];

  opts.memories.forEach((mem, idx) => {
    const isIdentityPin =
      mem.category === 'persona' ||
      (mem.category === 'fact' && /prefers to be called/i.test(mem.content));
    if (isIdentityPin) {
      pinned.push(mem);
      return;
    }

    const memTokens = tokenizeForSimilarity(mem.content);
    let score = 0;
    for (const tok of memTokens) {
      if (queryTokens.has(tok)) score += 3;
      if (modeTokens.has(tok)) score += 1.5;
    }
    if (mem.category === 'lesson' || mem.category === 'workflow') score += 0.5;
    // Small recency boost (memories are ordered newest-first)
    score += Math.max(0, 1 - idx * 0.03);
    rest.push({ mem, score, idx });
  });

  rest.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const remainingSlots = Math.max(0, limit - pinned.length);
  return [...pinned.slice(0, limit), ...rest.slice(0, remainingSlots).map((r) => r.mem)];
}

export function formatMemoriesForPrompt(memories: UserMemoryRecord[]): string {
  if (memories.length === 0) return '';
  const lines = memories
    .slice(0, 15)
    .map((m) => `- [${m.category}] ${m.content}`);
  return `\n\n## Persistent Learned Preferences, Lessons & Memory (apply across all sessions)\n${lines.join('\n')}`;
}
