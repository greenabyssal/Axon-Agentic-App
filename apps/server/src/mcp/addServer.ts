import {
  MCP_SERVER_NAME_RE,
  mcpLaunchProblem,
  type McpServerRecord,
  type PendingActionRecord,
} from '@agentapp/shared';
import type { AppDatabase } from '../storage/db.js';
import { redactSecrets, type SecretVault } from '../storage/vault.js';
import { discoverMcpConfigs, publicCandidate, type DiscoveryEnv, type ResolvedCandidate } from './discovery.js';
import type { McpManager } from './manager.js';
import { wrapMcpOutput } from './tools.js';

export interface AddServerOutcome {
  ok: boolean;
  /** Shown on the approval card. */
  resultText: string;
  /** Internal context for the follow-up turn (external text is wrapped as data). */
  modelContext: string;
  serverId: string | null;
  toolNames: string[];
}

function findCandidate(id: string, folders: string[], env?: DiscoveryEnv): ResolvedCandidate | undefined {
  return discoverMcpConfigs({ folders, env }).candidates.find((c) => c.id === id);
}

/** Creates a server from a config found on disk, carrying the real args and env values. */
export function createServerFromCandidate(opts: {
  candidate: ResolvedCandidate;
  name?: string;
  db: AppDatabase;
  vault: SecretVault;
}): McpServerRecord {
  const c = opts.candidate;
  if (c.unsupported) throw new Error(c.unsupported);
  const name = opts.name || c.suggestedName;
  if (!MCP_SERVER_NAME_RE.test(name)) throw new Error(`Invalid server name "${name}"`);
  if (opts.db.getMcpServerByName(name)) throw new Error(`An MCP server named "${name}" already exists.`);
  const launch = { transport: c.transport, command: c.command, url: c.rawUrl };
  const problem = mcpLaunchProblem(launch);
  if (problem) throw new Error(problem);
  const created = opts.db.createMcpServer({
    name,
    transport: c.transport,
    command: c.command,
    args: c.rawArgs,
    cwd: c.cwd,
    url: c.rawUrl,
    envKeys: c.envKeys,
    enabled: true,
    modes: ['chat'],
  });
  if (Object.keys(c.envValues).length > 0) opts.vault.setMcpEnv(created.id, c.envValues);
  return created;
}

export function importMcpCandidate(opts: {
  id: string;
  folders: string[];
  name?: string;
  db: AppDatabase;
  vault: SecretVault;
  discoveryEnv?: DiscoveryEnv;
}): McpServerRecord {
  const candidate = findCandidate(opts.id, opts.folders, opts.discoveryEnv);
  if (!candidate) throw new Error('That MCP config was not found anymore. Scan again.');
  return createServerFromCandidate({ candidate, name: opts.name, db: opts.db, vault: opts.vault });
}

const fail = (resultText: string, serverId: string | null = null): AddServerOutcome => ({
  ok: false,
  resultText,
  modelContext: `The approved "add MCP server" action failed: ${resultText}\nTell the user in one line and suggest the fix.`,
  serverId,
  toolNames: [],
});

/** Runs an approved add_mcp_server card: create → (copy env from config) → connect. */
export async function addMcpServerFromAction(opts: {
  action: PendingActionRecord;
  db: AppDatabase;
  vault: SecretVault;
  manager: McpManager;
  discoveryEnv?: DiscoveryEnv;
}): Promise<AddServerOutcome> {
  const { db, vault, manager } = opts;
  const spec = opts.action.payload.mcpNewServer;
  if (!spec) return fail('The card has no server details.');
  if (!MCP_SERVER_NAME_RE.test(spec.name)) return fail(`Invalid server name "${spec.name}".`);
  if (db.getMcpServerByName(spec.name)) return fail(`An MCP server named "${spec.name}" already exists.`);

  let server: McpServerRecord;
  if (spec.configId) {
    const found = findCandidate(spec.configId, spec.configFolders ?? [], opts.discoveryEnv);
    if (!found) return fail(`The config for "${spec.name}" (${spec.configPath ?? 'unknown file'}) was not found anymore.`);
    const shown = publicCandidate(found);
    const same =
      shown.transport === spec.transport &&
      shown.command === spec.command &&
      shown.cwd === spec.cwd &&
      shown.url === spec.url &&
      JSON.stringify(shown.args) === JSON.stringify(spec.args) &&
      JSON.stringify(shown.envKeys) === JSON.stringify(spec.envKeys);
    if (!same) {
      return fail(`${spec.configPath ?? 'The config file'} changed after the card was created. Ask Axon to propose it again.`);
    }
    try {
      server = createServerFromCandidate({ candidate: found, name: spec.name, db, vault });
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  } else {
    const problem = mcpLaunchProblem(spec);
    if (problem) return fail(problem);
    server = db.createMcpServer({
      name: spec.name,
      transport: spec.transport,
      command: spec.command,
      args: spec.args,
      cwd: spec.cwd,
      url: spec.url,
      envKeys: spec.envKeys,
      enabled: true,
      modes: ['chat'],
    });
  }

  const stored = vault.getMcpEnv(server.id);
  const missing = server.envKeys.filter((k) => !stored[k]);
  if (missing.length > 0) {
    const resultText = `Added MCP server "${server.name}". Fill in ${missing.join(', ')} in Settings → MCP Servers, then click Connect.`;
    return {
      ok: true,
      resultText,
      modelContext: `The user approved adding MCP server "${server.name}". It is saved but NOT connected yet: it needs values for ${missing.join(', ')}, which the user enters in Settings → MCP Servers (then clicks Connect). Tell them that in one or two lines. Do not ask them to paste the values in chat.`,
      serverId: server.id,
      toolNames: [],
    };
  }

  try {
    const tools = await manager.connect(server.id);
    const names = tools.map((t) => t.name);
    const listing = tools
      .slice(0, 40)
      .map((t) => `- ${t.name}: ${t.description.replace(/\s+/g, ' ').slice(0, 140)}`)
      .join('\n');
    return {
      ok: true,
      resultText: `Connected "${server.name}": ${names.length} tool(s)${names.length ? ` (${names.slice(0, 12).join(', ')}${names.length > 12 ? ', …' : ''})` : ''}.`,
      modelContext: `The user approved adding MCP server "${server.name}" and it is connected with ${names.length} tool(s).\n${wrapMcpOutput(server.name, 'tools/list', listing || '(no tools)')}\nTell the user in 1-3 lines that it is connected and what it can do. Its tools are now available through mcp_find_tools and mcp_call; if the user's earlier request needs one, continue with it.`,
      serverId: server.id,
      toolNames: names,
    };
  } catch (err) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err), vault.getAllKnownSecrets());
    return {
      ok: false,
      resultText: `Added "${server.name}" but it could not connect: ${msg}`,
      modelContext: `The user approved adding MCP server "${server.name}". It was saved but could not connect.\n${wrapMcpOutput(server.name, 'connect', msg)}\nTell the user in 1-2 lines what went wrong and the likely fix (they can retry with Connect in Settings → MCP Servers).`,
      serverId: server.id,
      toolNames: [],
    };
  }
}
