import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseSkillMarkdown } from '../skills/manager.js';
import { redactSecrets } from '../storage/vault.js';

const execFileAsync = promisify(execFile);
const MAX_SKILL_BYTES = 100 * 1024;
const MAX_SKILLS_TO_INSPECT = 8;

export interface DiscoveredGithubSkill {
  path: string;
  name: string;
  description: string;
  rawUrl: string;
  preview: string;
}

export interface GithubRepoSearchResult {
  fullName: string;
  url: string;
  description: string;
  stars: number;
  language: string | null;
  topics: string[];
}

export type GithubSkillsTarget =
  | { kind: 'raw'; rawUrl: string }
  | { kind: 'repo'; owner: string; repo: string; branch?: string; subpath?: string };

export function parseGithubSkillsTarget(rawInput: string): GithubSkillsTarget {
  let parsed: URL;
  try {
    parsed = new URL(rawInput.trim());
  } catch {
    throw new Error('Invalid GitHub URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Only HTTPS GitHub URLs are supported');
  }
  const host = parsed.hostname.toLowerCase();
  if (host === 'raw.githubusercontent.com') {
    return { kind: 'raw', rawUrl: parsed.toString() };
  }
  if (host !== 'github.com' && host !== 'www.github.com') {
    throw new Error('Only github.com or raw.githubusercontent.com URLs are supported');
  }

  const parts = parsed.pathname.split('/').filter(Boolean);
  if (parts.length < 2) {
    throw new Error('Provide a GitHub repository URL like https://github.com/owner/repo');
  }
  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/i, '');

  if (parts[2] === 'blob' && parts.length >= 5) {
    const branch = parts[3];
    const filePath = parts.slice(4).join('/');
    return {
      kind: 'raw',
      rawUrl: `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${filePath}`,
    };
  }

  if (parts[2] === 'tree' && parts.length >= 4) {
    const branch = parts[3];
    const subpath = parts.slice(4).join('/');
    return { kind: 'repo', owner, repo, branch, subpath: subpath || undefined };
  }

  return { kind: 'repo', owner, repo };
}

async function fetchTextCapped(
  url: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal
): Promise<string> {
  const res = await fetchImpl(url, {
    headers: { 'User-Agent': 'Axon-Agent-Studio' },
    signal,
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  const len = Number(res.headers.get('content-length') || 0);
  if (len > MAX_SKILL_BYTES) {
    throw new Error('Skill file exceeds 100KB limit');
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_SKILL_BYTES) {
    throw new Error('Skill file exceeds 100KB limit');
  }
  return text;
}

export async function browseGithubSkills(opts: {
  url: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<{ repoLabel: string; skills: DiscoveredGithubSkill[] }> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const target = parseGithubSkillsTarget(opts.url);

  if (target.kind === 'raw') {
    const rawText = await fetchTextCapped(target.rawUrl, fetchFn, opts.signal);
    const parsed = parseSkillMarkdown(rawText, 'skill', { requireFrontmatter: false });
    return {
      repoLabel: target.rawUrl,
      skills: [
        {
          path: target.rawUrl.split('/').slice(-2).join('/'),
          name: parsed.name,
          description: parsed.description,
          rawUrl: target.rawUrl,
          preview: parsed.body.slice(0, 260),
        },
      ],
    };
  }

  const { owner, repo, subpath } = target;
  let branch = target.branch;
  if (!branch) {
    const repoRes = await fetchFn(`https://api.github.com/repos/${owner}/${repo}`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Axon-Agent-Studio' },
      signal: opts.signal,
    });
    if (!repoRes.ok) {
      throw new Error(`GitHub repo lookup failed (HTTP ${repoRes.status})`);
    }
    const repoJson = (await repoRes.json()) as { default_branch?: string };
    branch = repoJson.default_branch || 'main';
  }

  const treeRes = await fetchFn(
    `https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Axon-Agent-Studio' },
      signal: opts.signal,
    }
  );
  if (!treeRes.ok) {
    throw new Error(`GitHub tree lookup failed (HTTP ${treeRes.status})`);
  }
  const treeJson = (await treeRes.json()) as {
    tree?: Array<{ path?: string; type?: string; size?: number }>;
  };

  const normalizedPrefix = subpath ? `${subpath.replace(/^\/+|\/+$/g, '')}/` : '';
  const candidates = (treeJson.tree ?? [])
    .filter((entry) => {
      if (entry.type !== 'blob' || !entry.path) return false;
      if (normalizedPrefix && !entry.path.startsWith(normalizedPrefix)) return false;
      if ((entry.size ?? 0) > MAX_SKILL_BYTES) return false;
      const lower = entry.path.toLowerCase();
      return lower.endsWith('/skill.md') || lower === 'skill.md' || (normalizedPrefix && lower.endsWith('.md'));
    })
    .slice(0, MAX_SKILLS_TO_INSPECT);

  const skills: DiscoveredGithubSkill[] = [];
  for (const item of candidates) {
    const itemPath = item.path!;
    const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${itemPath}`;
    try {
      const rawText = await fetchTextCapped(rawUrl, fetchFn, opts.signal);
      const parsed = parseSkillMarkdown(rawText, path.basename(path.dirname(itemPath)) || 'skill');
      skills.push({
        path: itemPath,
        name: parsed.name,
        description: parsed.description,
        rawUrl,
        preview: parsed.body.slice(0, 260),
      });
    } catch {
      // Skip unreadable/invalid candidate
    }
  }

  return {
    repoLabel: `${owner}/${repo}@${branch}`,
    skills,
  };
}

export async function searchGithubSkills(opts: {
  query: string;
  limit?: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<{ query: string; repos: GithubRepoSearchResult[] }> {
  const cleanQuery = opts.query.trim().slice(0, 120);
  if (!cleanQuery) {
    throw new Error('Search query cannot be empty');
  }
  const fetchFn = opts.fetchImpl ?? fetch;
  const limit = Math.min(Math.max(opts.limit ?? 6, 1), 10);

  const runSearch = async (q: string): Promise<GithubRepoSearchResult[]> => {
    const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=${limit}`;
    const res = await fetchFn(url, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Axon-Agent-Studio' },
      signal: opts.signal,
    });
    if (!res.ok) {
      throw new Error(`GitHub search failed (HTTP ${res.status})`);
    }
    const json = (await res.json()) as {
      items?: Array<{
        full_name?: string;
        html_url?: string;
        description?: string | null;
        stargazers_count?: number;
        language?: string | null;
        topics?: string[];
      }>;
    };
    return (json.items ?? [])
      .filter((item) => item.full_name && item.html_url)
      .slice(0, limit)
      .map((item) => ({
        fullName: item.full_name!,
        url: item.html_url!,
        description: (item.description ?? '').trim().slice(0, 220),
        stars: Number(item.stargazers_count ?? 0),
        language: item.language ?? null,
        topics: Array.isArray(item.topics) ? item.topics.slice(0, 6) : [],
      }));
  };

  // First try skill-focused repos; if none found, broaden to general repos/tools matching the keyword
  const skillFocusedQuery = `${cleanQuery} (SKILL.md OR "agent skill" OR "claude skill" OR "ai skill")`;
  let repos = await runSearch(skillFocusedQuery);
  if (repos.length === 0) {
    repos = await runSearch(cleanQuery);
  }
  return { query: cleanQuery, repos };
}

export async function runApprovedShellCommand(opts: {
  command: string;
  workingDir?: string;
  knownSecrets?: Array<string | undefined | null>;
  timeoutMs?: number;
}): Promise<{ stdout: string; stderr: string; durationMs: number }> {
  const command = opts.command.trim();
  if (!command) {
    throw new Error('Command cannot be empty');
  }
  let cwd: string | undefined;
  if (opts.workingDir?.trim()) {
    const resolved = path.resolve(opts.workingDir.trim());
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Working directory does not exist: ${resolved}`);
    }
    cwd = resolved;
  }

  const started = Date.now();
  const isWin = process.platform === 'win32';
  const shellBin = isWin ? 'powershell.exe' : 'sh';
  // On Windows, refresh Machine/User PATH so newly installed binaries (e.g. winget yt-dlp) resolve immediately
  const psWrapped = `$env:Path = [System.Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [System.Environment]::GetEnvironmentVariable('Path','User'); ${command}`;
  const shellArgs = isWin
    ? ['-NoProfile', '-NonInteractive', '-Command', psWrapped]
    : ['-c', command];

  try {
    const { stdout, stderr } = await execFileAsync(shellBin, shellArgs, {
      cwd,
      timeout: opts.timeoutMs ?? 120_000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    const secrets = opts.knownSecrets ?? [];
    return {
      stdout: redactSecrets(String(stdout ?? ''), secrets).slice(0, 12_000),
      stderr: redactSecrets(String(stderr ?? ''), secrets).slice(0, 4000),
      durationMs: Date.now() - started,
    };
  } catch (err) {
    const secrets = opts.knownSecrets ?? [];
    const msg = err instanceof Error ? err.message : String(err);
    const stdout =
      typeof err === 'object' && err !== null && 'stdout' in err
        ? String((err as { stdout?: unknown }).stdout ?? '')
        : '';
    const stderr =
      typeof err === 'object' && err !== null && 'stderr' in err
        ? String((err as { stderr?: unknown }).stderr ?? '')
        : '';
    const combined = [msg, stdout, stderr].filter(Boolean).join('\n');
    throw new Error(redactSecrets(combined, secrets).slice(0, 4000));
  }
}
