import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SkillRecord, SkillSource } from '@agentapp/shared';
import type { AppDatabase } from '../storage/db.js';
import type { SecretVault } from '../storage/vault.js';
import { streamCompletion } from '../llm/client.js';
import { SHORT_FORM_EDITOR_SKILL } from './shortFormEditorSkill.js';

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_IMPORT_BYTES = 100 * 1024;

const STARTER_SKILLS: Array<{ slug: string; rawMarkdown: string; sinceV2?: boolean; replaces?: string[] }> = [
  {
    slug: 'memecoin-momentum',
    rawMarkdown: `---
name: Memecoin Momentum
description: Evaluate short-term volume acceleration, buy/sell flow, and narrative strength for newly trending tokens.
---

# Memecoin Momentum Playbook

When analyzing a token, explicitly check:
1. **Volume-to-Liquidity Ratio:** Compare 24h and 1h volume against USD liquidity. High turnover (>2x liquidity in 1h) signals active momentum, while tiny volume (<0.1x) suggests fading interest.
2. **Order Flow Imbalance:** Look at 5m and 1h buys vs sells. Healthy organic runs usually show sustained buy count outpacing sells without sudden one-sided exhaustion.
3. **Narrative Fit:** Check the Telegram call context and token symbol/socials for clear meme/catalyst relevance rather than recycled copy-paste shills.
`,
  },
  {
    slug: 'rug-risk-checklist',
    rawMarkdown: `---
name: Rug Risk Checklist
description: Flag thin liquidity, extreme FDV-to-liquidity imbalance, missing socials, and suspicious launch patterns.
---

# Rug Risk Checklist

Apply these defensive checks to every signal:
1. **Liquidity Depth:** Flag pairs below \$15,000 USD liquidity as high slippage / rug risk.
2. **FDV vs Liquidity:** If FDV is >30x USD liquidity, warn about severe exit-liquidity risk.
3. **Social & Identity Presence:** Note whether website and X/Twitter links exist in Dexscreener metadata; missing socials on an older pair is a yellow/red flag.
4. **Fresh Pair Caution:** If pair age is under 1 hour, remind the user to verify contract ownership/LP lock externally before any manual action.
`,
  },
  {
    slug: 'youtube-viral-clipper',
    rawMarkdown: `---
name: YouTube Viral Clipper
description: Select high-retention Shorts/Reels/TikTok hook segments with clean start/end boundaries from video transcripts.
---

# YouTube Viral Clipper Playbook

When selecting short-form video clips from a timestamped transcript:
1. **Strong 3-Second Hook:** Start each clip at a bold claim, surprising question, emotional peak, or clear topic pivot—never mid-sentence or with long silence/filler.
2. **Self-Contained Arc:** Ensure the clip delivers a complete thought, insight, or punchline within the requested min/max duration window.
3. **Clean Boundaries:** Pad start/end by 0.5–1s if needed so speech does not get cut off abruptly.
4. **Hook Titles:** Write punchy, curiosity-driven titles (under 65 chars) suited for YouTube Shorts / Reels / TikTok.
`,
  },
  {
    slug: 'bgm-sfx-generator',
    rawMarkdown: `---
name: BGM & SFX Generator
description: Plan, prompt, and generate background music (BGM via Gemini Lyria 3.5 / Lyria 3 Clip) and procedural sound effects (SFX) with loudness-safe mixing for short-form video clips.
---

# BGM & SFX Generator Playbook

Use this skill when a clip job needs background music (BGM), short loops, UI/transition sound effects (SFX), or audio sweetening for Shorts/Reels/TikTok.

## 1. Choose the Right Audio Source
- **BGM / Music Bed (\`lyria-3-clip-preview\` or \`lyria-3.5\`):**
  - Use \`lyria-3-clip-preview\` for 30-second loops/beds and \`lyria-3.5\` for full songs.
  - Specify **genre, tempo (BPM), mood, instruments**, and \`"instrumental only, no vocals, clean midrange space for voiceover"\` when spoken dialogue exists.
- **SFX / Transitions (Procedural Local Synthesis — zero API cost):**
  - \`whoosh\` — fast scene cut or text pop (0.35–0.6s)
  - \`impact\` — punchy sub-drop for key claims or title cards (0.5–0.8s)
  - \`riser\` — tension build right before a reveal (1.0–2.0s)
  - \`chime\` / \`coin\` — positive takeaway, insight, or reward ping
  - \`click\` / \`error\` / \`ambient\` — micro tap, caution cue, or soft stereo drone

## 2. Clip Audio Plan Schema
When planning clips, attach an optional \`audioPlan\` object inside each clip JSON item with clip-relative \`atSec\` offsets (\`0.0\` = start of clip):
\`\`\`json
"audioPlan": {
  "bgm": {
    "model": "lyria-3-clip-preview",
    "prompt": "Lo-fi chillhop instrumental, 88 BPM, warm Rhodes piano, no vocals, clean space for voiceover",
    "targetLufs": -18
  },
  "sfx": [
    { "preset": "whoosh", "atSec": 0.0, "durationSec": 0.45 },
    { "preset": "impact", "atSec": 0.4, "durationSec": 0.6 }
  ]
}
\`\`\`

## 3. Mixing Guardrails
- Keep BGM attenuated (\`-16 dB\` to \`-22 dB\` with voice ducking) under speech so dialogue stays crisp.
`,
  },
  // Added after the first release: seeded once into existing installs too (see seedDefaults).
  {
    slug: 'short-form-editor',
    rawMarkdown: SHORT_FORM_EDITOR_SKILL,
    sinceV2: true,
    // Earlier built-in texts (sha256 of SKILL.md as installed): replaced when the user never edited them.
    replaces: [
      'a97b0d988b3e0b4f27eb8f510e99ea7f4d1cbd3b4c59ff5616189b3f69767849',
      'ce904cd87661d49e71bdc7b2b370b6446450768e864f6f9d59a211bd298ba95d',
    ],
  },
];

/** Remembers which built-in skills were already offered, so a deleted one is not re-added. */
const SEEDED_FILE = '.seeded-skills.json';

export function sanitizeSlug(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!SLUG_RE.test(normalized)) {
    throw new Error('Invalid skill slug: use lowercase letters, numbers, and hyphens only');
  }
  return normalized;
}

export function parseSkillMarkdown(
  rawMarkdown: string,
  fallbackSlug: string,
  opts: { requireFrontmatter?: boolean } = {}
): { name: string; description: string; body: string } {
  const trimmed = rawMarkdown.trim();
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(trimmed);
  if (!match) {
    if (opts.requireFrontmatter) {
      throw new Error(
        'SKILL.md must include YAML frontmatter (--- with name and description) followed by markdown instructions'
      );
    }
    return {
      name: fallbackSlug,
      description: 'Custom analysis instruction skill',
      body: trimmed,
    };
  }
  const frontmatter = match[1];
  const body = match[2].trim();
  let name = '';
  let description = '';
  for (const line of frontmatter.split(/\r?\n/)) {
    const kv = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(line.trim());
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const val = kv[2].replace(/^['"]|['"]$/g, '').trim();
    if (key === 'name' && val) name = val;
    if (key === 'description' && val) description = val;
  }
  if (opts.requireFrontmatter && (!name || !body)) {
    throw new Error(
      'SKILL.md frontmatter must define "name" and have non-empty markdown body'
    );
  }
  return {
    name: name || fallbackSlug,
    description: description || 'Custom analysis instruction skill',
    body,
  };
}

export class SkillsManager {
  private readonly skillsDir: string;
  private readonly db: AppDatabase;
  private readonly vault: SecretVault;
  private readonly fetchImpl?: typeof fetch;

  constructor(deps: {
    skillsDir: string;
    db: AppDatabase;
    vault: SecretVault;
    fetchImpl?: typeof fetch;
  }) {
    this.skillsDir = path.resolve(deps.skillsDir);
    this.db = deps.db;
    this.vault = deps.vault;
    this.fetchImpl = deps.fetchImpl;
    fs.mkdirSync(this.skillsDir, { recursive: true });
  }

  /** Absolute folder that holds <slug>/SKILL.md for every installed skill. */
  getSkillsDir(): string {
    return this.skillsDir;
  }

  getSkill(slug: string): SkillRecord | null {
    return this.listSkills().find((s) => s.slug === slug) ?? null;
  }

  /** Extra files shipped next to SKILL.md (references, scripts), as relative paths. */
  listSkillFiles(slug: string): string[] {
    const root = path.dirname(this.resolveSkillFile(slug));
    const out: string[] = [];
    const walk = (dir: string, depth: number) => {
      if (depth > 3 || out.length >= 50) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (out.length >= 50) return;
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, depth + 1);
        else if (entry.isFile()) {
          const rel = path.relative(root, full).replace(/\\/g, '/');
          if (rel !== 'SKILL.md') out.push(rel);
        }
      }
    };
    if (fs.existsSync(root)) walk(root, 0);
    return out.sort();
  }

  /** Reads one text file inside a skill folder; refuses paths that leave the folder. */
  readSkillFile(slug: string, relPath: string): string {
    const root = path.dirname(this.resolveSkillFile(slug));
    const target = path.resolve(root, relPath);
    const relative = path.relative(root, target);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('File path must stay inside the skill folder');
    }
    const real = fs.realpathSync(target);
    const realRel = path.relative(fs.realpathSync(root), real);
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
      throw new Error('File path must stay inside the skill folder');
    }
    const stat = fs.statSync(real);
    if (!stat.isFile()) throw new Error('Not a file');
    if (stat.size > 64 * 1024) throw new Error('File is larger than 64 KB');
    const text = fs.readFileSync(real, 'utf8');
    if (text.includes('\u0000')) throw new Error('Binary file; only text files can be loaded');
    return text;
  }

  private resolveSkillFile(slug: string): string {
    if (!SLUG_RE.test(slug)) {
      throw new Error('Invalid skill slug');
    }
    const targetDir = path.resolve(this.skillsDir, slug);
    const relative = path.relative(this.skillsDir, targetDir);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('Invalid skill path');
    }
    return path.join(targetDir, 'SKILL.md');
  }

  /**
   * Installs built-in skills once. A fresh install gets all of them; an existing install gets
   * only built-ins added after its first run. A built-in the user deleted is not brought back.
   */
  seedDefaults(): void {
    const entries = fs.readdirSync(this.skillsDir, { withFileTypes: true });
    const hasSkillDirs = entries.some(
      (e) => e.isDirectory() && fs.existsSync(path.join(this.skillsDir, e.name, 'SKILL.md'))
    );
    const seededPath = path.join(this.skillsDir, SEEDED_FILE);
    let seeded: string[];
    try {
      seeded = JSON.parse(fs.readFileSync(seededPath, 'utf8')) as string[];
      if (!Array.isArray(seeded)) throw new Error('bad list');
    } catch {
      // No record yet: an install that already has skills was seeded with the original set.
      seeded = hasSkillDirs ? STARTER_SKILLS.filter((s) => !s.sinceV2).map((s) => s.slug) : [];
    }
    let changed = !fs.existsSync(seededPath);
    for (const starter of STARTER_SKILLS) {
      if (seeded.includes(starter.slug)) continue;
      if (!fs.existsSync(path.join(this.skillsDir, starter.slug, 'SKILL.md'))) {
        this.saveSkill({
          slug: starter.slug,
          rawMarkdown: starter.rawMarkdown,
          source: 'builtin',
          enabled: true,
        });
      }
      seeded.push(starter.slug);
      changed = true;
    }
    if (changed) fs.writeFileSync(seededPath, JSON.stringify(seeded), 'utf8');
    // Upgrade built-in skills the user never edited to their current text.
    for (const starter of STARTER_SKILLS) {
      if (!starter.replaces?.length) continue;
      const file = path.join(this.skillsDir, starter.slug, 'SKILL.md');
      if (!fs.existsSync(file)) continue;
      const onDisk = fs.readFileSync(file, 'utf8').split('\r\n').join('\n');
      const sha = crypto.createHash('sha256').update(onDisk).digest('hex');
      if (starter.replaces.includes(sha)) this.saveSkill({ slug: starter.slug, rawMarkdown: starter.rawMarkdown });
    }
  }

  listSkills(): SkillRecord[] {
    const stateMap = new Map(this.db.listSkillStates().map((s) => [s.slug, s]));
    const entries = fs.readdirSync(this.skillsDir, { withFileTypes: true });
    const skills: SkillRecord[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory() || !SLUG_RE.test(entry.name)) continue;
      const filePath = path.join(this.skillsDir, entry.name, 'SKILL.md');
      if (!fs.existsSync(filePath)) continue;

      const rawMarkdown = fs.readFileSync(filePath, 'utf8');
      const parsed = parseSkillMarkdown(rawMarkdown, entry.name);
      const state = stateMap.get(entry.name);
      const stat = fs.statSync(filePath);
      skills.push({
        slug: entry.name,
        name: parsed.name,
        description: parsed.description,
        body: parsed.body,
        rawMarkdown,
        enabled: state ? state.enabled : true,
        source: state ? state.source : 'local',
        updatedAt: state ? state.updatedAt : stat.mtime.toISOString(),
      });
    }

    return skills.sort((a, b) => a.slug.localeCompare(b.slug));
  }

  saveSkill(input: {
    slug: string;
    rawMarkdown: string;
    source?: SkillSource;
    enabled?: boolean;
  }): SkillRecord {
    if (!SLUG_RE.test(input.slug)) {
      throw new Error('Invalid skill slug: use lowercase letters, numbers, and hyphens only');
    }
    const trimmed = input.rawMarkdown.trim();
    if (!trimmed) {
      throw new Error('Skill markdown cannot be empty');
    }
    if (Buffer.byteLength(trimmed, 'utf8') > MAX_IMPORT_BYTES) {
      throw new Error('Skill markdown exceeds 100KB limit');
    }

    const parsed = parseSkillMarkdown(trimmed, input.slug, { requireFrontmatter: true });

    const filePath = this.resolveSkillFile(input.slug);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${trimmed}\n`, 'utf8');

    const existingState = this.db.listSkillStates().find((s) => s.slug === input.slug);
    const state = this.db.upsertSkillState(
      input.slug,
      input.enabled ?? existingState?.enabled ?? true,
      input.source ?? existingState?.source ?? 'local'
    );

    return {
      slug: input.slug,
      name: parsed.name,
      description: parsed.description,
      body: parsed.body,
      rawMarkdown: `${trimmed}\n`,
      enabled: state.enabled,
      source: state.source,
      updatedAt: state.updatedAt,
    };
  }

  setEnabled(slug: string, enabled: boolean): SkillRecord | null {
    const existing = this.listSkills().find((s) => s.slug === slug);
    if (!existing) return null;
    const state = this.db.upsertSkillState(slug, enabled, existing.source);
    return { ...existing, enabled: state.enabled, updatedAt: state.updatedAt };
  }

  deleteSkill(slug: string): boolean {
    const filePath = this.resolveSkillFile(slug);
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    this.db.deleteSkillState(slug);
    return true;
  }

  async importFromUrl(rawUrl: string, fetchOverride?: typeof fetch): Promise<SkillRecord> {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl.trim());
    } catch {
      throw new Error('Invalid URL');
    }
    if (parsedUrl.protocol !== 'https:') {
      throw new Error('Only HTTPS URLs are allowed for skill imports');
    }

    const fetchFn = fetchOverride ?? this.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    let text: string;
    let finalUrl = parsedUrl;
    try {
      let res: Response | null = null;
      for (let hops = 0; hops < 4; hops++) {
        res = await fetchFn(finalUrl.toString(), {
          headers: { Accept: 'text/markdown, text/plain, */*' },
          redirect: 'manual',
          signal: controller.signal,
        });
        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get('location');
          if (!location) {
            throw new Error(`Redirect missing Location header (HTTP ${res.status})`);
          }
          const nextUrl = new URL(location, finalUrl);
          if (nextUrl.protocol !== 'https:') {
            throw new Error('Only HTTPS URLs are allowed for skill imports');
          }
          finalUrl = nextUrl;
          continue;
        }
        break;
      }
      if (!res || (res.status >= 300 && res.status < 400)) {
        throw new Error('Too many redirects while fetching skill URL');
      }
      if (!res.ok) {
        throw new Error(`Failed to fetch skill URL (HTTP ${res.status})`);
      }
      const contentType = res.headers.get('content-type') || '';
      if (
        contentType &&
        !contentType.includes('text/') &&
        !contentType.includes('markdown') &&
        !contentType.includes('octet-stream')
      ) {
        throw new Error(`Unsupported content-type for SKILL.md: ${contentType}`);
      }
      const contentLength = Number(res.headers.get('content-length') || '0');
      if (contentLength > MAX_IMPORT_BYTES) {
        throw new Error('Imported skill exceeds 100KB size limit');
      }

      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      if (res.body) {
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          totalBytes += value.byteLength;
          if (totalBytes > MAX_IMPORT_BYTES) {
            await reader.cancel();
            throw new Error('Imported skill exceeds 100KB size limit');
          }
          chunks.push(value);
        }
      }
      text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8').trim();
    } finally {
      clearTimeout(timer);
    }

    if (!text) {
      throw new Error('Imported skill file is empty');
    }

    const parsedMeta = parseSkillMarkdown(text, 'imported-skill', { requireFrontmatter: true });
    const pathParts = finalUrl.pathname.split('/').filter(Boolean);
    const parentOrFile =
      pathParts.at(-1)?.toLowerCase() === 'skill.md' && pathParts.length >= 2
        ? pathParts.at(-2)!
        : pathParts.at(-1)?.replace(/\.md$/i, '') || parsedMeta.name;
    const slug = sanitizeSlug(parsedMeta.name !== 'imported-skill' ? parsedMeta.name : parentOrFile);

    return this.saveSkill({ slug, rawMarkdown: text, source: 'imported', enabled: true });
  }

  async draftSkillWithAi(prompt: string): Promise<{
    suggestedSlug: string;
    name: string;
    description: string;
    rawMarkdown: string;
  }> {
    const profile = this.db.getActiveProfile();
    if (!profile) {
      throw new Error('Configure and activate an LLM profile in Settings first');
    }
    const apiKey = this.vault.getLlmKey(profile.id) ?? '';
    const { fullText } = await streamCompletion({
      profile: { ...profile, temperature: 0.3, maxTokens: 1200 },
      apiKey,
      systemPrompt: `You author concise, instruction-only SKILL.md files for Axon (a local multi-purpose AI agent studio).
Output ONLY a valid SKILL.md starting with YAML frontmatter:
---
name: <short-skill-name>
description: <one-sentence summary>
---

<clear markdown checklist/rubric>
Never include shell scripts, code execution commands, or markdown code fences wrapping the whole document.`,
      messages: [{ role: 'user', content: prompt.trim() }],
      onChunk: () => {},
      fetchImpl: this.fetchImpl,
    });

    const cleaned = fullText
      .trim()
      .replace(/^```(?:markdown|md)?\r?\n/i, '')
      .replace(/\r?\n```$/, '')
      .trim();

    const parsed = parseSkillMarkdown(cleaned, 'custom-skill');
    let suggestedSlug = 'custom-skill';
    try {
      suggestedSlug = sanitizeSlug(parsed.name);
    } catch {
      suggestedSlug = 'custom-skill';
    }

    return {
      suggestedSlug,
      name: parsed.name,
      description: parsed.description,
      rawMarkdown: cleaned,
    };
  }

  buildSystemPrompt(
    basePrompt: string,
    opts?: { excludeSlugs?: Set<string>; summaryOnly?: boolean }
  ): string {
    const active = this.listSkills().filter(
      (s) => s.enabled && !opts?.excludeSlugs?.has(s.slug)
    );
    if (active.length === 0) return basePrompt;

    if (opts?.summaryOnly) {
      const list = active
        .map((s) => `- **${s.name}** (\`${s.slug}\`): ${s.description}`)
        .join('\n');
      return `${basePrompt.trim()}\n\n## Available Skills\nOnly names and descriptions are listed. Before doing a task that one of these matches, call use_skill with its slug to load the full instructions, then follow them. The user can also run one directly by typing /<slug>.\n${list}`;
    }

    const sections = active.map(
      (s) => `### Skill: ${s.name}\n${s.description ? `_${s.description}_\n\n` : ''}${s.body}`
    );
    return `${basePrompt.trim()}\n\n## Active Skills\nApply the following active instruction skills:\n\n${sections.join(
      '\n\n---\n\n'
    )}`;
  }
}
