import type { MemoryCategory, UserMemoryInput, UserMemoryRecord } from '@agentapp/shared';

const VALID_CATEGORIES = new Set<MemoryCategory>(['persona', 'preference', 'workflow', 'fact']);

export function extractDirectMemoryFromUserMessage(rawText: string): UserMemoryInput | null {
  const text = rawText.trim();
  if (!text || text.length > 260) return null;

  const idNameMatch =
    /(?:nama panggilan\s*mu|panggilan\s*mu|panggil dirimu|namamu)\s+(?:sekarang\s+)?(?:jadi\s+|adalah\s+)?["'“”]?([A-Za-z0-9][A-Za-z0-9_-]{1,31})["'“”]?/i.exec(
      text
    ) ??
    /(?:your name is|your nickname is|call yourself)\s+(?:now\s+)?["'“”]?([A-Za-z0-9][A-Za-z0-9_-]{1,31})["'“”]?/i.exec(
      text
    );

  if (idNameMatch) {
    const nickname = idNameMatch[1].trim();
    return {
      category: 'persona',
      content: `My nickname is ${nickname} (use "${nickname}" instead of Axon when referring to myself).`,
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
