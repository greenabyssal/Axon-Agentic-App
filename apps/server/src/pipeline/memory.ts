import type { MemoryCategory, UserMemoryInput, UserMemoryRecord } from '@agentapp/shared';

const VALID_CATEGORIES = new Set<MemoryCategory>(['persona', 'preference', 'workflow', 'fact']);
const STOP_WORDS = new Set(['siapa', 'apa', 'what', 'who', 'bukan', 'mana', 'gimana', 'kenapa']);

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
  const tagRe = /\[\[MEMORY:(persona|preference|workflow|fact)\|([^\]]+)\]\]/gi;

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

export function formatMemoriesForPrompt(memories: UserMemoryRecord[]): string {
  if (memories.length === 0) return '';
  const lines = memories
    .slice(0, 15)
    .map((m) => `- [${m.category}] ${m.content}`);
  return `\n\n## Persistent Learned Preferences & Memory (apply across all sessions)\n${lines.join('\n')}`;
}
