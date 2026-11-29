import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MCP_ENV_KEY_RE,
  MCP_SERVER_NAME_RE,
  type McpConfigCandidate,
  type McpTransport,
} from '@agentapp/shared';

/**
 * Finds MCP servers that other apps on this machine already configured (key `mcpServers`).
 * Locations checked on a real Windows install (2026-11):
 * - Claude Desktop: %APPDATA%\Claude\claude_desktop_config.json, or the MSIX copy under
 *   %LOCALAPPDATA%\Packages\Claude_*\LocalCache\Roaming\Claude\.
 * - Claude Code: ~/.claude.json (user scope + projects[*].mcpServers) and <project>/.mcp.json.
 * - Antigravity: ~/.gemini/config/mcp_config.json and ~/.gemini/config/plugins/*\/mcp_config.json
 *   (remote entries use `serverUrl`). Older builds and Gemini CLI use
 *   ~/.gemini/antigravity/mcp_config.json and ~/.gemini/settings.json.
 */

export interface DiscoveryEnv {
  homeDir?: string;
  appData?: string;
  localAppData?: string;
}

export interface ResolvedCandidate extends McpConfigCandidate {
  /** Real env/header values from the file. Never shown to the model. */
  envValues: Record<string, string>;
  /** Unmasked args (masking only applies to what the model sees). */
  rawArgs: string[];
  rawUrl: string;
}

export interface DiscoveryResult {
  candidates: ResolvedCandidate[];
  /** Every file that was checked, so the user can see where Axon looked. */
  scanned: Array<{ source: string; path: string; found: boolean; error?: string }>;
}

const MAX_CONFIG_BYTES = 32 * 1024 * 1024; // ~/.claude.json carries caches and can be large
export const HIDDEN = '[HIDDEN]';

const SECRET_FLAG_RE = /^--?(?:api[-_]?key|access[-_]?token|auth[-_]?token|token|secret|password|passwd|pat|key)$/i;
const SECRET_KV_RE = /^(--?)?([A-Za-z0-9_.-]*(?:key|token|secret|password|passwd|pat)[A-Za-z0-9_.-]*)=(.+)$/i;
const SECRET_VALUE_RE =
  /^(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gh[ous]_[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}|Bearer\s+\S{8,})$/;

/** Replaces argument values that look like credentials. Paths, package names and flags stay. */
export function maskSecretArgs(args: string[]): { args: string[]; masked: boolean } {
  let masked = false;
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const prev = i > 0 ? args[i - 1] : '';
    if (SECRET_FLAG_RE.test(prev)) {
      out.push(HIDDEN);
      masked = true;
      continue;
    }
    const kv = SECRET_KV_RE.exec(a);
    if (kv) {
      out.push(`${kv[1] ?? ''}${kv[2]}=${HIDDEN}`);
      masked = true;
      continue;
    }
    if (SECRET_VALUE_RE.test(a.trim())) {
      out.push(HIDDEN);
      masked = true;
      continue;
    }
    const urlMasked = maskUrlSecrets(a);
    if (urlMasked !== a) masked = true;
    out.push(urlMasked);
  }
  return { args: out, masked };
}

/** Hides credential-looking query parameters and user:password in URLs. */
export function maskUrlSecrets(value: string): string {
  if (!/^https?:\/\//i.test(value)) return value;
  try {
    const u = new URL(value);
    let changed = false;
    if (u.password || u.username) {
      u.username = u.username ? 'HIDDEN' : '';
      u.password = u.password ? 'HIDDEN' : '';
      changed = true;
    }
    for (const key of [...u.searchParams.keys()]) {
      if (/key|token|secret|password|auth|sig/i.test(key)) {
        u.searchParams.set(key, 'HIDDEN');
        changed = true;
      }
    }
    return changed ? u.toString() : value;
  } catch {
    return value;
  }
}

/** "Roblox_Studio" -> "roblox_studio"; keeps Axon's name rules. */
export function suggestServerName(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-]+$/g, '')
    .slice(0, 32);
  return MCP_SERVER_NAME_RE.test(s) ? s : `mcp-${crypto.createHash('sha1').update(name).digest('hex').slice(0, 6)}`;
}

function candidateId(configPath: string, scope: string, name: string): string {
  return crypto.createHash('sha1').update(`${configPath}\0${scope}\0${name}`).digest('hex').slice(0, 16);
}

function stringMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (!MCP_ENV_KEY_RE.test(k)) continue;
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') out[k] = String(val);
  }
  return out;
}

function parseEntry(
  source: string,
  configPath: string,
  scope: string,
  name: string,
  raw: unknown
): ResolvedCandidate | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const e = raw as Record<string, unknown>;
  const type = typeof e.type === 'string' ? e.type.toLowerCase() : '';
  const url = [e.url, e.serverUrl, e.httpUrl].find((u): u is string => typeof u === 'string' && u.trim() !== '');
  const command = typeof e.command === 'string' ? e.command.trim() : '';
  const transport: McpTransport = !command && url ? 'http' : 'stdio';
  let unsupported: string | null = null;
  if (type === 'sse') unsupported = 'Legacy SSE transport is not supported; use the Streamable HTTP URL if the server has one.';
  else if (!command && !url) unsupported = 'Entry has neither a command nor a URL.';
  const rawArgs = Array.isArray(e.args) ? e.args.map((a) => String(a)) : [];
  const { args, masked } = maskSecretArgs(rawArgs);
  const envValues = transport === 'http' ? stringMap(e.headers) : stringMap(e.env);
  const cleanUrl = url?.trim() ?? '';
  const maskedUrl = maskUrlSecrets(cleanUrl);
  return {
    id: candidateId(configPath, scope, name),
    source,
    configPath,
    name,
    suggestedName: suggestServerName(name),
    transport,
    command,
    args,
    rawArgs,
    rawUrl: cleanUrl,
    cwd: typeof e.cwd === 'string' ? e.cwd : '',
    url: maskedUrl,
    envKeys: Object.keys(envValues),
    envValues,
    argsMasked: masked || maskedUrl !== cleanUrl,
    disabled: e.disabled === true || e.enabled === false,
    unsupported,
  };
}

function readJson(file: string): { json?: Record<string, unknown>; found: boolean; error?: string } {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return { found: false };
  }
  if (!stat.isFile()) return { found: false };
  if (stat.size > MAX_CONFIG_BYTES) return { found: true, error: 'File too large' };
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
    const json = JSON.parse(text);
    return json && typeof json === 'object' ? { json, found: true } : { found: true, error: 'Not a JSON object' };
  } catch (err) {
    return { found: true, error: err instanceof Error ? err.message.slice(0, 200) : 'Invalid JSON' };
  }
}

function listDirs(dir: string, prefix = ''): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith(prefix))
      .map((d) => path.join(dir, d.name));
  } catch {
    return [];
  }
}

export function discoverMcpConfigs(opts: { folders?: string[]; env?: DiscoveryEnv } = {}): DiscoveryResult {
  const home = opts.env?.homeDir ?? os.homedir();
  const appData = opts.env?.appData ?? process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming');
  const localAppData = opts.env?.localAppData ?? process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');

  const files: Array<{ source: string; path: string; projects?: boolean }> = [
    { source: 'Claude Desktop', path: path.join(appData, 'Claude', 'claude_desktop_config.json') },
    ...listDirs(path.join(localAppData, 'Packages'), 'Claude_').map((pkg) => ({
      source: 'Claude Desktop',
      path: path.join(pkg, 'LocalCache', 'Roaming', 'Claude', 'claude_desktop_config.json'),
    })),
    { source: 'Claude Code', path: path.join(home, '.claude.json'), projects: true },
    { source: 'Antigravity', path: path.join(home, '.gemini', 'config', 'mcp_config.json') },
    ...listDirs(path.join(home, '.gemini', 'config', 'plugins')).map((dir) => ({
      source: `Antigravity plugin ${path.basename(dir)}`,
      path: path.join(dir, 'mcp_config.json'),
    })),
    { source: 'Antigravity', path: path.join(home, '.gemini', 'antigravity', 'mcp_config.json') },
    { source: 'Gemini CLI', path: path.join(home, '.gemini', 'settings.json') },
    ...(opts.folders ?? [])
      .map((f) => f.trim().replace(/^["']+|["']+$/g, ''))
      .filter(Boolean)
      .map((folder) => ({ source: `Project ${folder}`, path: path.join(folder, '.mcp.json') })),
  ];

  const result: DiscoveryResult = { candidates: [], scanned: [] };
  const seenPaths = new Set<string>();
  for (const file of files) {
    const key = path.resolve(file.path).toLowerCase();
    if (seenPaths.has(key)) continue;
    seenPaths.add(key);
    const { json, found, error } = readJson(file.path);
    result.scanned.push({ source: file.source, path: file.path, found, ...(error ? { error } : {}) });
    if (!json) continue;
    const add = (source: string, scope: string, servers: unknown) => {
      if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return;
      for (const [name, raw] of Object.entries(servers as Record<string, unknown>)) {
        const c = parseEntry(source, file.path, scope, name, raw);
        if (c) result.candidates.push(c);
      }
    };
    add(file.source, 'user', json.mcpServers);
    if (file.projects && json.projects && typeof json.projects === 'object') {
      for (const [proj, cfg] of Object.entries(json.projects as Record<string, unknown>)) {
        if (cfg && typeof cfg === 'object') {
          add(`Claude Code (project ${proj})`, `project:${proj}`, (cfg as Record<string, unknown>).mcpServers);
        }
      }
    }
  }
  return result;
}

/** What the model may see: names, commands, masked args and env NAMES. */
export function publicCandidate(c: ResolvedCandidate): McpConfigCandidate {
  const { envValues: _v, rawArgs: _r, rawUrl: _u, ...pub } = c;
  return pub;
}
