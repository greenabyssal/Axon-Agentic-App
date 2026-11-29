import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  mcpLaunchProblem,
  type McpServerRecord,
  type McpServerStatus,
  type McpToolInfo,
} from '@agentapp/shared';
import type { AppDatabase } from '../storage/db.js';
import { redactSecrets, type SecretVault } from '../storage/vault.js';

const MAX_OUTPUT_CHARS = 12_000;
const DEFAULT_IDLE_MS = 10 * 60 * 1000;
const CONNECT_TIMEOUT_MS = 90_000; // first `npx -y` run may download the package
const DEFAULT_CALL_TIMEOUT_MS = 60_000;

interface Connection {
  client: Client;
  transport: Transport;
  tools: McpToolInfo[] | null;
  stderrTail: string;
  idleTimer: ReturnType<typeof setTimeout> | null;
  closingOnPurpose: boolean;
}

export interface McpCallResult {
  text: string;
  isError: boolean;
}

/** Windows cannot spawn npm shims (`npx`, `npm`, `*.cmd`) directly without a shell. */
export function resolveLaunchCommand(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform
): { command: string; args: string[] } {
  if (platform !== 'win32') return { command, args };
  const base = path.basename(command).toLowerCase();
  const needsShell =
    ['npx', 'npm', 'pnpm', 'pnpx', 'yarn', 'bunx'].includes(base) ||
    base.endsWith('.cmd') ||
    base.endsWith('.bat');
  if (!needsShell) return { command, args };
  return { command: 'cmd.exe', args: ['/d', '/s', '/c', command, ...args] };
}

/** Flattens an MCP tool result into text the model can read. */
export function formatMcpContent(
  result: { content?: unknown; structuredContent?: unknown; isError?: unknown },
  secrets: string[]
): McpCallResult {
  const parts: string[] = [];
  const content = Array.isArray(result.content) ? result.content : [];
  for (const item of content as Array<Record<string, any>>) {
    if (item?.type === 'text' && typeof item.text === 'string') {
      parts.push(item.text);
    } else if (item?.type === 'image' || item?.type === 'audio') {
      const kb = typeof item.data === 'string' ? Math.round((item.data.length * 3) / 4 / 1024) : 0;
      parts.push(`[${item.type}: ${item.mimeType ?? 'unknown'}, ~${kb} KB, not shown]`);
    } else if (item?.type === 'resource' && item.resource) {
      const r = item.resource;
      parts.push(
        typeof r.text === 'string' ? `[resource ${r.uri ?? ''}]\n${r.text}` : `[resource ${r.uri ?? ''} (binary)]`
      );
    } else if (item?.type === 'resource_link') {
      parts.push(`[resource link: ${item.uri ?? ''}${item.name ? ` (${item.name})` : ''}]`);
    }
  }
  if (parts.length === 0 && result.structuredContent !== undefined) {
    parts.push(JSON.stringify(result.structuredContent, null, 2));
  }
  let text = parts.join('\n').trim() || '(tool returned no content)';
  text = redactSecrets(text, secrets);
  if (text.length > MAX_OUTPUT_CHARS) {
    text = `${text.slice(0, MAX_OUTPUT_CHARS)}\n…[truncated ${text.length - MAX_OUTPUT_CHARS} chars]`;
  }
  return { text, isError: result.isError === true };
}

/**
 * Owns the child processes of configured MCP servers. Servers start lazily on first use,
 * stop after being idle, and never restart in a loop after a crash.
 */
export class McpManager {
  private readonly conns = new Map<string, Connection>();
  private readonly starting = new Map<string, Promise<Connection>>();
  private readonly states = new Map<string, McpServerStatus>();
  private readonly idleMs: number;

  constructor(
    private readonly deps: {
      db: AppDatabase;
      vault: SecretVault;
      idleMs?: number;
      onStatus?: (status: McpServerStatus) => void;
      /** For tests; http transport only. */
      fetchImpl?: typeof fetch;
    }
  ) {
    this.idleMs = deps.idleMs ?? DEFAULT_IDLE_MS;
  }

  status(serverId: string): McpServerStatus {
    return this.states.get(serverId) ?? { serverId, state: 'stopped', error: null };
  }

  private setStatus(status: McpServerStatus): void {
    this.states.set(status.serverId, status);
    this.deps.onStatus?.(status);
  }

  private secrets(): string[] {
    return this.deps.vault.getAllKnownSecrets();
  }

  private requireServer(serverId: string): McpServerRecord {
    const server = this.deps.db.getMcpServer(serverId);
    if (!server) throw new Error('MCP server not found');
    if (!server.enabled) throw new Error(`MCP server "${server.name}" is disabled in Settings → MCP Servers.`);
    return server;
  }

  private touch(serverId: string, conn: Connection): void {
    if (conn.idleTimer) clearTimeout(conn.idleTimer);
    conn.idleTimer = setTimeout(() => {
      void this.disconnect(serverId);
    }, this.idleMs);
    conn.idleTimer.unref?.();
  }

  private async ensureConnection(serverId: string): Promise<Connection> {
    const existing = this.conns.get(serverId);
    if (existing) return existing;
    const pending = this.starting.get(serverId);
    if (pending) return pending;

    const server = this.requireServer(serverId);
    const problem = mcpLaunchProblem(server);
    if (problem) throw new Error(`MCP server "${server.name}": ${problem}`);
    const promise = (async () => {
      this.setStatus({ serverId, state: 'starting', error: null });
      const transport = this.createTransport(server);
      const conn: Connection = {
        client: new Client({ name: 'axon', version: '1.0.0' }),
        transport,
        tools: null,
        stderrTail: '',
        idleTimer: null,
        closingOnPurpose: false,
      };
      (transport as Partial<StdioClientTransport>).stderr?.on('data', (chunk: Buffer | string) => {
        conn.stderrTail = (conn.stderrTail + String(chunk)).slice(-2000);
      });
      conn.client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        conn.tools = null;
      });
      conn.client.onclose = () => {
        if (conn.idleTimer) clearTimeout(conn.idleTimer);
        if (this.conns.get(serverId) === conn) this.conns.delete(serverId);
        if (conn.closingOnPurpose) {
          this.setStatus({ serverId, state: 'stopped', error: null });
        } else {
          const tail = redactSecrets(conn.stderrTail.trim(), this.secrets()).slice(-500);
          this.setStatus({
            serverId,
            state: 'error',
            error:
              server.transport === 'http'
                ? 'The remote MCP connection was closed.'
                : `Server process exited unexpectedly.${tail ? ` Last output: ${tail}` : ''}`,
          });
        }
      };

      try {
        await conn.client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
      } catch (err) {
        await transport.close().catch(() => {});
        const tail = redactSecrets(conn.stderrTail.trim(), this.secrets()).slice(-500);
        const base = redactSecrets(err instanceof Error ? err.message : String(err), this.secrets());
        const message = `Could not start MCP server "${server.name}": ${base}${tail ? `\nServer output: ${tail}` : ''}`;
        this.setStatus({ serverId, state: 'error', error: message });
        throw new Error(message);
      }
      this.conns.set(serverId, conn);
      this.setStatus({ serverId, state: 'running', error: null });
      this.touch(serverId, conn);
      return conn;
    })();

    this.starting.set(serverId, promise);
    try {
      return await promise;
    } finally {
      this.starting.delete(serverId);
    }
  }

  /**
   * stdio: child process with the vault env. http: Streamable HTTP with the vault entries sent
   * as request headers (e.g. Authorization: Bearer …). OAuth is not supported.
   */
  private createTransport(server: McpServerRecord): Transport {
    const secrets = this.deps.vault.getMcpEnv(server.id);
    if (server.transport === 'http') {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(secrets)) if (v) headers[k] = v;
      return new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers, redirect: 'error' },
        fetch: this.deps.fetchImpl,
      });
    }
    const launch = resolveLaunchCommand(server.command, server.args);
    return new StdioClientTransport({
      command: launch.command,
      args: launch.args,
      cwd: server.cwd || undefined,
      env: { ...getDefaultEnvironment(), ...secrets },
      stderr: 'pipe',
    });
  }

  /** Starts the server if needed and returns its tools (also refreshing the DB cache). */
  async listTools(serverId: string): Promise<McpToolInfo[]> {
    const conn = await this.ensureConnection(serverId);
    this.touch(serverId, conn);
    if (conn.tools) return conn.tools;
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const res = await conn.client.listTools(cursor ? { cursor } : undefined);
      for (const t of res.tools) {
        tools.push({
          name: t.name,
          description: (t.description ?? '').trim(),
          inputSchema: (t.inputSchema ?? { type: 'object' }) as Record<string, unknown>,
          readOnlyHint: t.annotations?.readOnlyHint,
        });
      }
      cursor = res.nextCursor;
      if (!cursor) break;
    }
    conn.tools = tools;
    this.deps.db.updateMcpServer(serverId, { toolsCache: tools });
    return tools;
  }

  async connect(serverId: string): Promise<McpToolInfo[]> {
    return this.listTools(serverId);
  }

  async callTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {}
  ): Promise<McpCallResult> {
    const conn = await this.ensureConnection(serverId);
    this.touch(serverId, conn);
    try {
      const result = await conn.client.callTool({ name: toolName, arguments: args }, undefined, {
        signal: opts.signal,
        timeout: opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
      });
      return formatMcpContent(result as Record<string, unknown>, this.secrets());
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err), this.secrets());
      return { text: `MCP call failed: ${msg}`, isError: true };
    } finally {
      this.touch(serverId, conn);
    }
  }

  async disconnect(serverId: string): Promise<void> {
    const conn = this.conns.get(serverId);
    if (!conn) {
      if (this.status(serverId).state !== 'stopped') {
        this.setStatus({ serverId, state: 'stopped', error: null });
      }
      return;
    }
    conn.closingOnPurpose = true;
    if (conn.idleTimer) clearTimeout(conn.idleTimer);
    this.conns.delete(serverId);
    await conn.client.close().catch(() => {});
    this.setStatus({ serverId, state: 'stopped', error: null });
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.conns.keys()].map((id) => this.disconnect(id)));
  }
}
