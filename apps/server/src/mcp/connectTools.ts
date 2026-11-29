import type { ToolHandler } from '../tools/registry.js';
import { proposeAddMcpServerTool } from '../tools/registry.js';
import { sourceMentionedByUser } from '../tools/videoJobBridge.js';
import { discoverMcpConfigs, publicCandidate, type DiscoveryEnv } from './discovery.js';
import { wrapMcpOutput } from './tools.js';

const MAX_LISTED = 25;

/**
 * Read-only: lists MCP servers already configured in other apps on this machine. The model
 * sees names, commands, masked args and env NAMES only, never values.
 */
export function findMcpConfigsTool(discoveryEnv?: DiscoveryEnv): ToolHandler {
  return {
    spec: {
      name: 'find_mcp_configs',
      description:
        'Find MCP servers already set up on this computer (Claude Desktop, Claude Code, Antigravity/Gemini, or a project .mcp.json). Read-only. Returns ids for propose_add_mcp_server. Call this first when the user asks to connect "my" MCP server.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Optional filter, e.g. "blender"' },
          folder: {
            type: 'string',
            description: 'Optional project folder the user named, to also read its .mcp.json',
          },
        },
      },
    },
    textExample: '{"toolCall":{"name":"find_mcp_configs","arguments":{"query":"blender"}}}',
    async run(args, ctx) {
      const query = String(args.query ?? '').trim().toLowerCase();
      const folder = String(args.folder ?? '').trim();
      if (folder) {
        const userTexts = ctx.db
          .listChatMessages(ctx.signalId)
          .filter((m) => m.role === 'user')
          .map((m) => m.content);
        if (!sourceMentionedByUser(folder, userTexts)) {
          return {
            observation: `Not scanned: the folder "${folder}" was not written by the user in this chat. Only read a .mcp.json from a folder the user named; ask them for the path.`,
            isError: true,
          };
        }
      }
      const started = Date.now();
      const { candidates, scanned } = discoverMcpConfigs({ folders: folder ? [folder] : [], env: discoveryEnv });
      const existing = new Map(ctx.db.listMcpServers().map((s) => [s.name, s]));
      const matches = candidates.filter(
        (c) =>
          !query ||
          c.name.toLowerCase().includes(query) ||
          c.command.toLowerCase().includes(query) ||
          c.args.some((a) => a.toLowerCase().includes(query)) ||
          c.url.toLowerCase().includes(query)
      );
      ctx.recordToolStep({
        signalId: ctx.signalId,
        stepName: 'mcp_discover',
        status: 'success',
        inputObj: { query: query || undefined, folder: folder || undefined },
        outputObj: {
          found: matches.length,
          names: matches.slice(0, MAX_LISTED).map((c) => `${c.name} (${c.source})`),
          scanned: scanned.filter((s) => s.found).map((s) => s.path),
        },
        durationMs: Date.now() - started,
      });

      const lines = matches.slice(0, MAX_LISTED).map((raw) => {
        const c = publicCandidate(raw);
        const already = existing.get(c.suggestedName);
        const target =
          c.transport === 'http'
            ? `url: ${c.url}`
            : `command: ${c.command}\n  args: ${JSON.stringify(c.args)}${c.cwd ? `\n  cwd: ${c.cwd}` : ''}`;
        const flags = [
          c.disabled ? 'disabled in that app' : '',
          c.argsMasked ? 'some values hidden as [HIDDEN]; use configId so Axon copies them' : '',
          c.unsupported ? `cannot be added: ${c.unsupported}` : '',
          already ? `already in Axon as "${already.name}"` : '',
        ].filter(Boolean);
        return `- id="${c.id}" name="${c.name}" (suggested Axon name "${c.suggestedName}") from ${c.source} [${c.configPath}]\n  transport: ${c.transport}\n  ${target}\n  env names: ${c.envKeys.length ? c.envKeys.join(', ') : '(none)'}${flags.length ? `\n  note: ${flags.join('; ')}` : ''}`;
      });
      const checked = scanned.map((s) => `${s.found ? (s.error ? 'unreadable' : 'found') : 'missing'}: ${s.path}${s.error ? ` (${s.error})` : ''}`);
      const body =
        lines.length > 0
          ? `Found ${matches.length} MCP server config(s)${query ? ` matching "${query}"` : ''}:\n${lines.join('\n')}${matches.length > MAX_LISTED ? `\n…and ${matches.length - MAX_LISTED} more (narrow the query).` : ''}`
          : `No MCP server configs found${query ? ` matching "${query}"` : ''}.`;
      const guidance =
        lines.length > 0
          ? `To connect one, call propose_add_mcp_server with its configId${folder ? ` and folder "${folder}"` : ''} (and name if the suggested one is taken). It creates an approval card. Env values are copied from the config by Axon on approval; you never see or type them.`
          : 'Ask the user for the command (or URL) of their MCP server, or tell them to add it in Settings → MCP Servers.';
      return {
        observation: `${wrapMcpOutput('local-configs', 'find_mcp_configs', `${body}\n\nFiles checked:\n${checked.join('\n')}`)}\n${guidance}`,
      };
    },
  };
}

export function buildMcpConnectTools(discoveryEnv?: DiscoveryEnv): ToolHandler[] {
  return [findMcpConfigsTool(discoveryEnv), proposeAddMcpServerTool(discoveryEnv)];
}
