import {
  MCP_ENV_KEY_RE,
  MCP_SERVER_NAME_RE,
  mcpLaunchProblem,
  type PendingActionPayload,
  type RegisteredToolRecord,
  type ToolRunRecord,
  type ToolStepName,
  type ToolStepStatus,
} from '@agentapp/shared';
import { discoverMcpConfigs, HIDDEN, type DiscoveryEnv } from '../mcp/discovery.js';
import type { AppDatabase } from '../storage/db.js';
import { redactSecrets, type SecretVault } from '../storage/vault.js';
import type { WsHub } from '../ws/hub.js';
import type { JsonSchema, ParsedToolCall, ToolSpec } from '../llm/toolTypes.js';
import { adviseOnError, type CapabilitySnapshot } from '../pipeline/capabilityAdvisor.js';
import { executeRegisteredTool } from './executor.js';
import {
  browseGithubSkills,
  parseGithubSkillsTarget,
  searchGithubSkills,
} from './builtinChatTools.js';

/** Everything a tool handler may touch while running inside one chat turn. */
export interface ToolContext {
  signalId: string;
  abortSignal: AbortSignal;
  db: AppDatabase;
  vault: SecretVault;
  wsHub: WsHub;
  fetchImpl?: typeof fetch;
  capability?: Partial<CapabilitySnapshot>;
  recordToolStep: (input: {
    signalId: string;
    stepName: ToolStepName;
    status: ToolStepStatus;
    inputObj?: unknown;
    outputObj?: unknown;
    errorMessage?: string | null;
    durationMs?: number | null;
  }) => ToolRunRecord;
}

export interface ToolOutcome {
  /** Text handed back to the model as the tool result. */
  observation: string;
  isError?: boolean;
  /** True when the tool created an approval card instead of acting directly. */
  createdApprovalCard?: boolean;
}

export interface ToolHandler {
  spec: ToolSpec;
  /** Example call in the text protocol, shown to models that run without native tools. */
  textExample: string;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome>;
}

// --- Argument validation -----------------------------------------------------

function typeOfValue(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

function matchesType(value: unknown, expected: string | string[] | undefined): boolean {
  if (!expected) return true;
  const allowed = Array.isArray(expected) ? expected : [expected];
  const actual = typeOfValue(value);
  return allowed.some(
    (t) => t === actual || (t === 'number' && actual === 'integer')
  );
}

/**
 * Minimal JSON-Schema check (type, required, enum, nested objects/arrays). Returns a readable
 * error the model can act on, or null when the arguments fit.
 */
export function validateToolArgs(
  schema: JsonSchema,
  value: unknown,
  path = 'arguments'
): string | null {
  if (!matchesType(value, schema.type)) {
    return `${path} must be ${Array.isArray(schema.type) ? schema.type.join(' | ') : schema.type}, got ${typeOfValue(value)}`;
  }
  if (schema.enum && !schema.enum.some((e) => e === value)) {
    return `${path} must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}`;
  }
  if (typeOfValue(value) === 'object' && schema.properties) {
    const obj = value as Record<string, unknown>;
    for (const req of schema.required ?? []) {
      if (obj[req] === undefined || obj[req] === null || obj[req] === '') {
        return `missing required field ${path}.${req}`;
      }
    }
    for (const [key, sub] of Object.entries(schema.properties)) {
      if (obj[key] === undefined) continue;
      const err = validateToolArgs(sub, obj[key], `${path}.${key}`);
      if (err) return err;
    }
  }
  if (typeOfValue(value) === 'array' && schema.items) {
    const arr = value as unknown[];
    for (let i = 0; i < arr.length; i++) {
      const err = validateToolArgs(schema.items, arr[i], `${path}[${i}]`);
      if (err) return err;
    }
  }
  return null;
}

/** Runs a call through validation and the handler, turning every failure into a tool result. */
export async function runToolCall(
  call: ParsedToolCall,
  handlers: Map<string, ToolHandler>,
  ctx: ToolContext
): Promise<ToolOutcome> {
  const handler = handlers.get(call.name);
  if (!handler) {
    const available = [...handlers.keys()].join(', ') || '(none)';
    return {
      observation: `Tool "${call.name}" does not exist. Available tools: ${available}.`,
      isError: true,
    };
  }
  if (call.invalidArguments !== undefined) {
    return {
      observation: `Tool "${call.name}" was called with arguments that are not valid JSON: ${call.invalidArguments.slice(0, 300)}\nCall it again with a JSON object matching its schema.`,
      isError: true,
    };
  }
  const schemaErr = validateToolArgs(handler.spec.inputSchema, call.arguments);
  if (schemaErr) {
    return {
      observation: `Tool "${call.name}" rejected its arguments: ${schemaErr}. Expected schema: ${JSON.stringify(handler.spec.inputSchema)}. Fix the arguments and call it again.`,
      isError: true,
    };
  }
  try {
    return await handler.run(call.arguments, ctx);
  } catch (err) {
    const msg = redactSecrets(
      err instanceof Error ? err.message : String(err),
      ctx.vault.getAllKnownSecrets()
    );
    return {
      observation: `Tool "${call.name}" failed:\n${adviseOnError(msg, ctx.capability)}`,
      isError: true,
    };
  }
}

/** Text-protocol instructions for models that cannot use native tools. */
export function renderTextToolProtocol(handlers: ToolHandler[]): string {
  if (handlers.length === 0) return '';
  const lines = handlers.map(
    (h) => `- ${h.spec.name}: ${h.spec.description} Format: ${h.textExample}`
  );
  return `\n\nTOOLS (call ONLY via a plain \`\`\`json\\n{"toolCall": ...}\\n\`\`\` block with NO XML/model tags, one tool per reply; argument names follow each tool's format):
${lines.join('\n')}`;
}

// --- Built-in chat tools -----------------------------------------------------

const str = (description: string): JsonSchema => ({ type: 'string', description });
const asText = (v: unknown): string => (v === undefined || v === null ? '' : String(v)).trim();

const searchGithubSkillsTool: ToolHandler = {
  spec: {
    name: 'search_github_skills',
    description:
      'Search GitHub repositories for agent SKILL.md packs or useful CLI tools by keyword (read-only).',
    inputSchema: {
      type: 'object',
      properties: { query: str('Keywords, e.g. "video editing ffmpeg"') },
      required: ['query'],
    },
  },
  textExample: '{"toolCall":{"name":"search_github_skills","query":"video editing ffmpeg"}}',
  async run(args, ctx) {
    const query = asText(args.query);
    const started = Date.now();
    const inputObj = { action: 'search_github_skills', query };
    ctx.recordToolStep({ signalId: ctx.signalId, stepName: 'github_skills', status: 'running', inputObj });
    try {
      const found = await searchGithubSkills({ query, fetchImpl: ctx.fetchImpl, signal: ctx.abortSignal });
      ctx.recordToolStep({
        signalId: ctx.signalId,
        stepName: 'github_skills',
        status: 'success',
        inputObj,
        outputObj: { count: found.repos.length, repos: found.repos.map((r) => r.fullName) },
        durationMs: Date.now() - started,
      });
      const observation =
        found.repos.length === 0
          ? `Searched GitHub for "${found.query}" — no matching repositories found.`
          : `Found ${found.repos.length} GitHub repositories for "${found.query}":\n` +
            found.repos
              .map(
                (r, idx) =>
                  `${idx + 1}. **${r.fullName}** (★ ${r.stars}${r.language ? `, ${r.language}` : ''})\n   - URL: ${r.url}\n   - Description: ${r.description || '(no description)'}${r.topics.length ? `\n   - Topics: ${r.topics.join(', ')}` : ''}`
              )
              .join('\n') +
            `\n\nIf a repo likely contains SKILL.md files, you may call browse_github_skills on its URL to inspect them, or recommend the best options clearly to the user.`;
      return { observation };
    } catch (err) {
      const errMsg = adviseOnError(err instanceof Error ? err.message : String(err), ctx.capability);
      ctx.recordToolStep({
        signalId: ctx.signalId,
        stepName: 'github_skills',
        status: 'error',
        inputObj,
        errorMessage: errMsg,
        durationMs: Date.now() - started,
      });
      return { observation: `Failed to search GitHub skills for "${query}":\n${errMsg}`, isError: true };
    }
  },
};

const browseGithubSkillsTool: ToolHandler = {
  spec: {
    name: 'browse_github_skills',
    description: 'Inspect SKILL.md files inside a specific GitHub repo/folder URL (read-only).',
    inputSchema: {
      type: 'object',
      properties: { url: str('https://github.com/owner/repo or a folder URL inside it') },
      required: ['url'],
    },
  },
  textExample: '{"toolCall":{"name":"browse_github_skills","url":"https://github.com/owner/repo"}}',
  async run(args, ctx) {
    const url = asText(args.url);
    const started = Date.now();
    ctx.recordToolStep({ signalId: ctx.signalId, stepName: 'github_skills', status: 'running', inputObj: { url } });
    try {
      const found = await browseGithubSkills({ url, fetchImpl: ctx.fetchImpl, signal: ctx.abortSignal });
      ctx.recordToolStep({
        signalId: ctx.signalId,
        stepName: 'github_skills',
        status: 'success',
        inputObj: { url },
        outputObj: { repo: found.repoLabel, count: found.skills.length, names: found.skills.map((s) => s.name) },
        durationMs: Date.now() - started,
      });
      const observation =
        found.skills.length === 0
          ? `Inspected ${found.repoLabel} — no SKILL.md files found.`
          : `Found ${found.skills.length} skill(s) in ${found.repoLabel}:\n` +
            found.skills
              .map(
                (s, idx) =>
                  `${idx + 1}. **${s.name}** (${s.path})\n   - Description: ${s.description}\n   - Raw URL: ${s.rawUrl}\n   - Excerpt: ${s.preview.replace(/\s+/g, ' ').slice(0, 180)}`
              )
              .join('\n') +
            `\n\nRecommend which skill(s) fit best. If the user wants to install one (or asked you to prepare one), you may call propose_install_skill with its rawUrl or wait for their pick.`;
      return { observation };
    } catch (err) {
      const errMsg = adviseOnError(err instanceof Error ? err.message : String(err), ctx.capability);
      ctx.recordToolStep({
        signalId: ctx.signalId,
        stepName: 'github_skills',
        status: 'error',
        inputObj: { url },
        errorMessage: errMsg,
        durationMs: Date.now() - started,
      });
      return { observation: `Failed to inspect GitHub skills at "${url}":\n${errMsg}`, isError: true };
    }
  },
};

const proposeInstallSkillTool: ToolHandler = {
  spec: {
    name: 'propose_install_skill',
    description:
      'Propose installing a SKILL.md from an HTTPS raw URL. Creates an approval card; nothing is installed until the user approves.',
    inputSchema: {
      type: 'object',
      properties: {
        url: str('HTTPS raw URL of the SKILL.md'),
        slug: str('Short lowercase id for the skill'),
        reason: str('Why it fits the user'),
      },
      required: ['url'],
    },
  },
  textExample:
    '{"toolCall":{"name":"propose_install_skill","url":"https://raw.githubusercontent.com/...","slug":"skill-slug","reason":"why it fits"}}',
  async run(args, ctx) {
    const rawUrl = asText(args.url);
    const slug = asText(args.slug);
    const reason = asText(args.reason) || 'Install skill from GitHub/HTTPS URL';
    const started = Date.now();
    const target = parseGithubSkillsTarget(rawUrl);
    const installUrl = target.kind === 'raw' ? target.rawUrl : rawUrl;
    const action = ctx.db.createPendingAction({
      signalId: ctx.signalId,
      actionType: 'install_skill',
      title: `Install Skill${slug ? `: ${slug}` : ''}`,
      description: reason,
      payload: { skillUrl: installUrl, skillSlug: slug || undefined },
    });
    ctx.wsHub.broadcast({ type: 'action:updated', payload: { action } });
    ctx.recordToolStep({
      signalId: ctx.signalId,
      stepName: 'github_skills',
      status: 'success',
      inputObj: { action: 'propose_install_skill', skillUrl: installUrl },
      outputObj: { actionId: action.id, status: 'pending_approval' },
      durationMs: Date.now() - started,
    });
    return {
      observation: `Created an interactive Approval Card ("${action.title}") for URL ${installUrl}. Tell the user clearly to review and click "Approve & Install" on the card below.`,
      createdApprovalCard: true,
    };
  },
};

const proposeSaveSkillTool: ToolHandler = {
  spec: {
    name: 'propose_save_skill',
    description:
      'Promote a proven workflow, recipe, or lesson into a permanent local SKILL.md. Creates an approval card.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: str('lowercase-hyphenated id, e.g. "clip-subtitle-polish"'),
        skillName: str('Readable skill name'),
        description: str('When this skill should trigger'),
        body: str('Markdown body of the skill (steps, rules)'),
        reason: str('Why saving it helps'),
      },
      required: ['slug', 'body'],
    },
  },
  textExample:
    '{"toolCall":{"name":"propose_save_skill","slug":"my-skill-slug","skillName":"Readable Skill Name","description":"When to trigger this skill","body":"## Steps\\n1. ...","reason":"Why saving this as a permanent skill helps"}}',
  async run(args, ctx) {
    const rawSlug = (asText(args.slug) || asText(args.skillName))
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64);
    const skillName = asText(args.skillName) || rawSlug || 'Custom Skill';
    const description =
      asText(args.description) || asText(args.reason) || 'Self-learned workflow skill saved from Axon chat';
    const rawBodyOrMd = asText(args.markdown) || asText(args.body);
    const reason = asText(args.reason) || `Save "${skillName}" as a permanent SKILL.md`;
    if (!rawSlug || !rawBodyOrMd) {
      return {
        observation:
          'Cannot propose saving skill: provide a valid lowercase slug (e.g. "clip-subtitle-polish") and markdown/body content.',
        isError: true,
      };
    }
    const started = Date.now();
    const safeYamlName = skillName.replace(/[\r\n"]+/g, ' ').trim();
    const safeYamlDesc = description.replace(/[\r\n"]+/g, ' ').trim();
    const skillMarkdown = rawBodyOrMd.startsWith('---')
      ? rawBodyOrMd
      : `---\nname: "${safeYamlName}"\ndescription: "${safeYamlDesc}"\n---\n\n${rawBodyOrMd}\n`;
    const action = ctx.db.createPendingAction({
      signalId: ctx.signalId,
      actionType: 'save_skill',
      title: `Save Skill: ${skillName}`,
      description: reason,
      payload: { skillSlug: rawSlug, skillName, skillDescription: description, skillMarkdown },
    });
    ctx.wsHub.broadcast({ type: 'action:updated', payload: { action } });
    ctx.recordToolStep({
      signalId: ctx.signalId,
      stepName: 'github_skills',
      status: 'success',
      inputObj: { action: 'propose_save_skill', slug: rawSlug },
      outputObj: { actionId: action.id, status: 'pending_approval' },
      durationMs: Date.now() - started,
    });
    return {
      observation: `Created an interactive Approval Card ("${action.title}") to save permanent skill \`${rawSlug}\`. Tell the user to review the SKILL.md preview and click "Approve & Save Skill" on the card below.`,
      createdApprovalCard: true,
    };
  },
};

const proposeRunCommandTool: ToolHandler = {
  spec: {
    name: 'propose_run_command',
    description:
      'Propose a PowerShell terminal command (e.g. installing yt-dlp or running checks). Creates an approval card; it only runs after the user approves.',
    inputSchema: {
      type: 'object',
      properties: {
        command: str('Exact PowerShell command'),
        workingDir: str('Optional working directory'),
        reason: str('What the command is for'),
      },
      required: ['command'],
    },
  },
  textExample:
    '{"toolCall":{"name":"propose_run_command","command":"winget install yt-dlp","reason":"Install yt-dlp for YouTube downloads"}}',
  async run(args, ctx) {
    const command = asText(args.command);
    const workingDir = asText(args.workingDir);
    const reason = asText(args.reason) || 'Run terminal command in local PowerShell';
    const started = Date.now();
    const action = ctx.db.createPendingAction({
      signalId: ctx.signalId,
      actionType: 'run_command',
      title: 'Run Terminal Command',
      description: reason,
      payload: { command, workingDir: workingDir || undefined },
    });
    ctx.wsHub.broadcast({ type: 'action:updated', payload: { action } });
    ctx.recordToolStep({
      signalId: ctx.signalId,
      stepName: 'terminal_cmd',
      status: 'success',
      inputObj: { command, workingDir: workingDir || undefined },
      outputObj: { actionId: action.id, status: 'pending_approval' },
      durationMs: Date.now() - started,
    });
    return {
      observation: `Created a Terminal Approval Card for command: \`${command}\`. Tell the user to review the command and click "Approve & Run" on the card below before execution.`,
      createdApprovalCard: true,
    };
  },
};

const strList = (description: string): JsonSchema => ({
  type: 'array',
  items: { type: 'string' },
  description,
});

/**
 * Proposes adding an MCP server. Nothing is created or started until the user approves the
 * card. The model only ever supplies env NAMES; values come from the user (Settings) or, when
 * configId points at a config found by find_mcp_configs, are copied from that file on approval.
 */
export function proposeAddMcpServerTool(discoveryEnv?: DiscoveryEnv): ToolHandler {
  return {
    spec: {
      name: 'propose_add_mcp_server',
      description:
        'Propose connecting a new MCP server to Axon. Creates an approval card; nothing is added or started until the user approves. Prefer configId from find_mcp_configs. Never put secret values in args; list only env variable NAMES in envKeys.',
      inputSchema: {
        type: 'object',
        properties: {
          configId: str('id from find_mcp_configs (copies command, args and env from that config)'),
          folder: str('Folder passed to find_mcp_configs when that config came from its .mcp.json'),
          name: str('Axon server name: lowercase letters, digits, - or _ (max 32)'),
          transport: { type: 'string', enum: ['stdio', 'http'], description: 'stdio (local program, default) or http (remote URL)' },
          command: str('stdio: program to start, e.g. "npx" or "uvx"'),
          args: strList('stdio: command-line arguments'),
          cwd: str('stdio: optional working directory'),
          url: str('http: Streamable HTTP endpoint (https://…)'),
          envKeys: strList('NAMES of env variables (stdio) or headers (http) the user must fill in. Never values.'),
          reason: str('One line on what this server is for'),
        },
      },
    },
    textExample:
      '{"toolCall":{"name":"propose_add_mcp_server","arguments":{"configId":"<id from find_mcp_configs>","name":"blender","reason":"Control Blender from chat"}}}',
    async run(args, ctx) {
      const reason = asText(args.reason) || 'Connect an MCP server';
      const configId = asText(args.configId);
      let server: NonNullable<PendingActionPayload['mcpNewServer']>;

      if (configId) {
        const folder = asText(args.folder);
        const folders = folder ? [folder] : [];
        const found = discoverMcpConfigs({ folders, env: discoveryEnv }).candidates.find((c) => c.id === configId);
        if (!found) {
          return {
            observation: `No MCP config with id "${configId}". Call find_mcp_configs again (pass the same folder) and use an id from its result.`,
            isError: true,
          };
        }
        if (found.unsupported) {
          return { observation: `Cannot add "${found.name}": ${found.unsupported}`, isError: true };
        }
        server = {
          name: asText(args.name).toLowerCase() || found.suggestedName,
          transport: found.transport,
          command: found.command,
          args: found.args,
          cwd: found.cwd,
          url: found.url,
          envKeys: found.envKeys,
          configId: found.id,
          configSource: found.source,
          configPath: found.configPath,
          configFolders: folders,
        };
      } else {
        const transport = asText(args.transport) === 'http' ? 'http' : 'stdio';
        const listArg = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x)) : []);
        server = {
          name: asText(args.name).toLowerCase(),
          transport,
          command: transport === 'stdio' ? asText(args.command) : '',
          args: transport === 'stdio' ? listArg(args.args) : [],
          cwd: transport === 'stdio' ? asText(args.cwd) : '',
          url: transport === 'http' ? asText(args.url) : '',
          envKeys: [...new Set(listArg(args.envKeys).map((k) => k.trim()).filter(Boolean))],
        };
        const badKey = server.envKeys.find((k) => !MCP_ENV_KEY_RE.test(k));
        if (badKey) {
          return {
            observation: `envKeys must be plain variable NAMES (e.g. "GITHUB_TOKEN"), not "${badKey.slice(0, 40)}". Never pass secret values; the user fills them in Settings → MCP Servers.`,
            isError: true,
          };
        }
        if (server.args.some((a) => a.includes(HIDDEN))) {
          return {
            observation: `These args contain ${HIDDEN} placeholders. Pass configId from find_mcp_configs instead so Axon copies the real values from the config file.`,
            isError: true,
          };
        }
      }

      if (!MCP_SERVER_NAME_RE.test(server.name)) {
        return {
          observation: `Invalid server name "${server.name}". Use lowercase letters, digits, "-" or "_" (max 32), e.g. "blender".`,
          isError: true,
        };
      }
      const problem = mcpLaunchProblem(server);
      if (problem) return { observation: `Cannot propose this MCP server: ${problem}`, isError: true };
      if (ctx.db.getMcpServerByName(server.name)) {
        return {
          observation: `An MCP server named "${server.name}" already exists in Axon. Use it via mcp_find_tools, or propose a different name.`,
          isError: true,
        };
      }

      const target = server.transport === 'http' ? server.url : [server.command, ...server.args].join(' ');
      const action = ctx.db.createPendingAction({
        signalId: ctx.signalId,
        actionType: 'add_mcp_server',
        title: `Connect MCP: ${server.name}`,
        description: reason,
        payload: { mcpServerName: server.name, mcpNewServer: server },
      });
      ctx.wsHub.broadcast({ type: 'action:updated', payload: { action } });
      ctx.recordToolStep({
        signalId: ctx.signalId,
        stepName: 'mcp_connect',
        status: 'success',
        inputObj: { name: server.name, transport: server.transport, target, envKeys: server.envKeys },
        outputObj: { actionId: action.id, status: 'pending_approval' },
        durationMs: 0,
      });
      const envNote =
        server.envKeys.length === 0
          ? ''
          : server.configId
            ? ` Env values (${server.envKeys.join(', ')}) will be copied from ${server.configSource}'s config on approval.`
            : ` After approval the user must fill in ${server.envKeys.join(', ')} in Settings → MCP Servers before it can connect.`;
      return {
        observation: `Created an approval card "${action.title}" (${target}). The server has NOT been added or started yet. Tell the user in one line what it is and to click "Approve & Connect".${envNote} Do not claim it is connected until the follow-up turn confirms it.`,
        createdApprovalCard: true,
      };
    },
  };
}

export const BUILTIN_CHAT_TOOLS: ToolHandler[] = [
  searchGithubSkillsTool,
  browseGithubSkillsTool,
  proposeInstallSkillTool,
  proposeSaveSkillTool,
  proposeRunCommandTool,
];

// --- Registered external tools (Settings -> External Tools) ------------------

export function registeredToolHandler(tool: RegisteredToolRecord): ToolHandler {
  return {
    spec: {
      name: tool.name,
      description: tool.description,
      inputSchema: {
        type: 'object',
        properties: {
          args: {
            type: 'array',
            items: { type: 'string' },
            description: 'Command-line arguments appended after the tool defaults',
          },
        },
      },
    },
    textExample: `{"toolCall":{"name":"${tool.name}","args":["arg1","arg2"]}}`,
    async run(args, ctx) {
      const callArgs = Array.isArray(args.args) ? args.args.map((a) => String(a)) : [];
      const started = Date.now();
      ctx.recordToolStep({
        signalId: ctx.signalId,
        stepName: 'chat_tool',
        status: 'running',
        inputObj: { tool: tool.name, args: callArgs },
      });
      const current = ctx.db.getToolByName(tool.name);
      if (!current || !current.enabled) {
        const errMsg = adviseOnError(
          current ? `Registered tool "${tool.name}" is disabled.` : `Tool "${tool.name}" is not registered in Axon.`,
          ctx.capability
        );
        ctx.recordToolStep({
          signalId: ctx.signalId,
          stepName: 'chat_tool',
          status: 'error',
          inputObj: { tool: tool.name, args: callArgs },
          errorMessage: errMsg,
          durationMs: Date.now() - started,
        });
        return { observation: `Tool "${tool.name}" could not run:\n${errMsg}`, isError: true };
      }
      try {
        const execRes = await executeRegisteredTool({
          tool: current,
          callArgs,
          knownSecrets: ctx.vault.getAllKnownSecrets(),
          signal: ctx.abortSignal,
        });
        ctx.recordToolStep({
          signalId: ctx.signalId,
          stepName: 'chat_tool',
          status: 'success',
          inputObj: { tool: tool.name, args: execRes.args },
          outputObj: { stdout: execRes.stdout.slice(0, 1500), stderr: execRes.stderr.slice(0, 500) },
          durationMs: execRes.durationMs,
        });
        return {
          observation: `Tool "${tool.name}" executed successfully (${execRes.durationMs}ms):\nSTDOUT:\n${execRes.stdout || '(empty)'}${execRes.stderr ? `\nSTDERR:\n${execRes.stderr}` : ''}`,
        };
      } catch (toolErr) {
        const rawErr = redactSecrets(
          toolErr instanceof Error ? toolErr.message : String(toolErr),
          ctx.vault.getAllKnownSecrets()
        );
        const advised = adviseOnError(rawErr, ctx.capability);
        ctx.recordToolStep({
          signalId: ctx.signalId,
          stepName: 'chat_tool',
          status: 'error',
          inputObj: { tool: tool.name, args: callArgs },
          errorMessage: advised,
          durationMs: Date.now() - started,
        });
        return { observation: `Tool "${tool.name}" failed:\n${advised}`, isError: true };
      }
    },
  };
}
