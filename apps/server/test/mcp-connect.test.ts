import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { mcpLaunchProblem } from '@agentapp/shared';
import { AppDatabase } from '../src/storage/db.js';
import { SecretVault } from '../src/storage/vault.js';
import { WsHub } from '../src/ws/hub.js';
import { SkillsManager } from '../src/skills/manager.js';
import { AnalysisOrchestrator } from '../src/pipeline/orchestrator.js';
import { McpManager } from '../src/mcp/manager.js';
import { discoverMcpConfigs, maskSecretArgs, publicCandidate, type DiscoveryEnv } from '../src/mcp/discovery.js';
import { findMcpConfigsTool } from '../src/mcp/connectTools.js';
import type { ToolContext } from '../src/tools/registry.js';
import { buildApp } from '../src/app.js';
import { API_TOKEN_HEADER } from '../src/security.js';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = path.join(serverDir, 'test', 'fixtures', 'echo-mcp.ts');
const SECRET = 'echo-secret-value-123456';
const GH_TOKEN = 'ghp_realsecretvalue1234567890abcd';

function sseOf(events: unknown[]): Response {
  const body = events.map((e) => `data: ${JSON.stringify(e)}`).join('\n\n') + '\n\ndata: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}
const textReply = (text: string) => sseOf([{ choices: [{ delta: { content: text }, finish_reason: 'stop' }] }]);
const toolReply = (name: string, args: unknown) =>
  sseOf([
    { choices: [{ delta: { tool_calls: [{ index: 0, id: `call_${name}`, function: { name, arguments: JSON.stringify(args) } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ]);

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

/** A fake home with the config files of Claude Desktop (both installs), Claude Code and Antigravity. */
function fakeMachine(root: string): { env: DiscoveryEnv; projectDir: string; antigravityConfig: string } {
  const home = path.join(root, 'home');
  const appData = path.join(home, 'AppData', 'Roaming');
  const localAppData = path.join(home, 'AppData', 'Local');
  writeJson(path.join(appData, 'Claude', 'claude_desktop_config.json'), {
    mcpServers: {
      github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_TOKEN: GH_TOKEN } },
    },
  });
  writeJson(path.join(localAppData, 'Packages', 'Claude_abc123', 'LocalCache', 'Roaming', 'Claude', 'claude_desktop_config.json'), {
    mcpServers: { Fetcher: { command: 'uvx', args: ['mcp-server-fetch', '--api-key', 'supersecretkey123'] } },
  });
  writeJson(path.join(home, '.claude.json'), {
    cachedStuff: { big: true },
    mcpServers: {},
    projects: {
      'D:/Game': { mcpServers: { Roblox_Studio: { type: 'stdio', command: 'cmd.exe', args: ['/c', 'mcp.bat'], env: {} } } },
      'D:/Empty': { mcpServers: {} },
    },
  });
  const antigravityConfig = path.join(home, '.gemini', 'config', 'mcp_config.json');
  writeJson(antigravityConfig, {
    mcpServers: {
      blender: { command: process.execPath, args: ['--import', 'tsx', FIXTURE], cwd: serverDir, env: { ECHO_SECRET: SECRET } },
      oldsse: { type: 'sse', url: 'https://example.com/sse' },
    },
  });
  writeJson(path.join(home, '.gemini', 'config', 'plugins', 'zapier', 'mcp_config.json'), {
    mcpServers: { zapier: { serverUrl: 'https://mcp.zapier.com/api/v1/connect?token=abc123secret' } },
  });
  const projectDir = path.join(root, 'myproject');
  writeJson(path.join(projectDir, '.mcp.json'), { mcpServers: { localdb: { command: 'node', args: ['db.js'] } } });
  return { env: { homeDir: home, appData, localAppData }, projectDir, antigravityConfig };
}

function setup(fetchImpl?: typeof fetch) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-mcp-connect-'));
  const machine = fakeMachine(dir);
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const manager = new McpManager({ db, vault });
  const skillsManager = new SkillsManager({ skillsDir: path.join(dir, 'skills'), db, vault });
  const orch = new AnalysisOrchestrator({
    db,
    vault,
    wsHub: new WsHub(),
    skillsManager,
    fetchImpl,
    mcpManager: manager,
    mcpDiscoveryEnv: machine.env,
  });
  const prof = db.createProfile({
    name: 'Default',
    providerType: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    model: 'm',
    systemPrompt: 'You are Axon.',
    temperature: 0.2,
    maxTokens: 1500,
    isActive: true,
  });
  vault.setLlmKey(prof.id, 'sk-test');
  const cleanup = async () => {
    await manager.closeAll();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { dir, machine, db, vault, manager, orch, cleanup };
}

/** Scripted LLM: each step gets the request body and returns the next reply. */
function scriptedLlm(steps: Array<(body: any) => Response>) {
  const bodies: any[] = [];
  const fetchImpl = (async (_u: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    const step = steps.shift();
    return step ? step(body) : textReply('?');
  }) as typeof fetch;
  return { bodies, fetchImpl };
}

const lastToolContent = (body: any): string =>
  body.messages.filter((m: any) => m.role === 'tool').at(-1)?.content ?? '';

test('discovery reads Claude Desktop, Claude Code, Antigravity and a named .mcp.json; values stay server-side', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-mcp-disc-'));
  try {
    const m = fakeMachine(dir);
    const without = discoverMcpConfigs({ env: m.env });
    assert.equal(without.candidates.some((c) => c.name === 'localdb'), false); // folder not given

    const { candidates, scanned } = discoverMcpConfigs({ env: m.env, folders: [m.projectDir] });
    const byName = new Map(candidates.map((c) => [c.name, c]));
    assert.deepEqual([...byName.keys()].sort(), ['Fetcher', 'Roblox_Studio', 'blender', 'github', 'localdb', 'oldsse', 'zapier']);
    assert.equal(byName.get('github')?.source, 'Claude Desktop');
    assert.equal(byName.get('Fetcher')?.source, 'Claude Desktop'); // MSIX install
    assert.equal(byName.get('Roblox_Studio')?.source, 'Claude Code (project D:/Game)');
    assert.equal(byName.get('Roblox_Studio')?.suggestedName, 'roblox_studio');
    assert.equal(byName.get('blender')?.source, 'Antigravity');
    assert.equal(byName.get('zapier')?.transport, 'http');
    assert.match(byName.get('oldsse')?.unsupported ?? '', /SSE/);
    assert.ok(scanned.some((s) => s.path.endsWith('settings.json') && !s.found));

    // Masking: the model-facing view never carries secret values.
    const pub = candidates.map(publicCandidate);
    const text = JSON.stringify(pub);
    for (const secret of [GH_TOKEN, SECRET, 'supersecretkey123', 'abc123secret']) {
      assert.equal(text.includes(secret), false, `leaked ${secret}`);
    }
    assert.deepEqual(byName.get('github')?.envKeys, ['GITHUB_TOKEN']);
    assert.deepEqual(publicCandidate(byName.get('Fetcher')!).args, ['mcp-server-fetch', '--api-key', '[HIDDEN]']);
    assert.equal(byName.get('Fetcher')?.argsMasked, true);
    assert.equal(byName.get('Fetcher')?.rawArgs[2], 'supersecretkey123'); // kept for import
    assert.equal(byName.get('github')?.envValues.GITHUB_TOKEN, GH_TOKEN);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('maskSecretArgs hides credentials but keeps paths and package names', () => {
  const { args, masked } = maskSecretArgs([
    '-y',
    '@scope/server',
    'D:\\Projects',
    '--token',
    'abc',
    'API_KEY=xyz',
    'sk-abcdefghijklmnopqrstuvwx',
    'https://u:p@host/x?key=1&q=ok',
  ]);
  assert.equal(masked, true);
  assert.deepEqual(args.slice(0, 5), ['-y', '@scope/server', 'D:\\Projects', '--token', '[HIDDEN]']);
  assert.equal(args[5], 'API_KEY=[HIDDEN]');
  assert.equal(args[6], '[HIDDEN]');
  assert.equal(args[7].includes('p@') || args[7].includes('key=1'), false);
  assert.match(args[7], /q=ok/);
});

test('"connect ke MCP Blender-ku": find → card → approve copies env from the config, connects, and the assistant continues', async () => {
  let configId = '';
  const { bodies, fetchImpl } = scriptedLlm([
    () => toolReply('find_mcp_configs', { query: 'blender' }),
    (body) => {
      configId = /id="([0-9a-f]+)" name="blender"/.exec(lastToolContent(body))?.[1] ?? '';
      return toolReply('propose_add_mcp_server', { configId, reason: 'Kontrol Blender dari chat' });
    },
    () => textReply('Klik Approve & Connect di kartu.'),
    () => textReply('Blender MCP sudah tersambung: echo, crash.'),
  ]);
  const { db, vault, manager, orch, cleanup } = setup(fetchImpl);
  try {
    const { signal } = await orch.startGeneralChat('connect ke MCP Blender-ku');
    const toolNames = bodies[0].tools.map((t: any) => t.function.name);
    assert.ok(toolNames.includes('find_mcp_configs') && toolNames.includes('propose_add_mcp_server'));

    const found = lastToolContent(bodies[1]);
    assert.match(found, /<tool_output server="local-configs" tool="find_mcp_configs">/);
    assert.match(found, /env names: ECHO_SECRET/);
    assert.equal(found.includes(SECRET), false);
    assert.ok(configId);

    // Nothing is created before approval.
    assert.equal(db.listMcpServers().length, 0);
    const [action] = db.listPendingActions(signal.id);
    assert.equal(action.actionType, 'add_mcp_server');
    assert.equal(action.payload.mcpNewServer?.name, 'blender');
    assert.deepEqual(action.payload.mcpNewServer?.envKeys, ['ECHO_SECRET']);
    assert.equal(JSON.stringify(action.payload).includes(SECRET), false);
    assert.match(lastToolContent(bodies[2]), /has NOT been added/);

    const approved = await orch.approveAction(action.id);
    assert.equal(approved.status, 'executed', approved.resultText ?? '');
    assert.match(approved.resultText ?? '', /Connected "blender": 2 tool/);
    const server = db.getMcpServerByName('blender')!;
    assert.equal(vault.getMcpEnv(server.id).ECHO_SECRET, SECRET);
    assert.equal(manager.status(server.id).state, 'running');

    await new Promise((r) => setTimeout(r, 50));
    await orch.waitForIdle(signal.id);
    assert.equal(bodies.length, 4);
    const resume = bodies[3].messages.filter((m: any) => m.role === 'user').at(-1).content;
    assert.match(resume, /<tool_output server="blender" tool="tools\/list">/);
    assert.match(resume, /- echo: Echo the given text back/);
    assert.ok(bodies[3].tools.some((t: any) => t.function.name === 'mcp_call')); // usable right away
    assert.equal(db.listChatMessages(signal.id).at(-1)?.content, 'Blender MCP sudah tersambung: echo, crash.');

    // The new server works through mcp_call with the copied env (redacted in output).
    const res = await manager.callTool(server.id, 'echo', { text: 'hi' });
    assert.match(res.text, /echo:hi secret=\[REDACTED\]/);
  } finally {
    await cleanup();
  }
});

test('a manual proposal stores env NAMES only; approval saves it unconnected and points to Settings', async () => {
  const { fetchImpl } = scriptedLlm([
    () => toolReply('propose_add_mcp_server', { name: 'github', command: 'npx', args: ['-y', 'gh-mcp'], envKeys: ['GITHUB_TOKEN'] }),
    () => textReply('Kartu dibuat.'),
    () => textReply('Isi GITHUB_TOKEN di Settings.'),
  ]);
  const { db, manager, orch, cleanup } = setup(fetchImpl);
  try {
    const { signal } = await orch.startGeneralChat('tambahkan github mcp');
    const [action] = db.listPendingActions(signal.id);
    const approved = await orch.approveAction(action.id);
    assert.equal(approved.status, 'executed');
    assert.match(approved.resultText ?? '', /Fill in GITHUB_TOKEN in Settings → MCP Servers/);
    const server = db.getMcpServerByName('github')!;
    assert.deepEqual(server.args, ['-y', 'gh-mcp']);
    assert.equal(manager.status(server.id).state, 'stopped'); // never started without its env
    await orch.waitForIdle(signal.id);
  } finally {
    await cleanup();
  }
});

test('propose_add_mcp_server refuses env values, [HIDDEN] args and taken names; reject creates nothing', async () => {
  const observations: string[] = [];
  const { fetchImpl } = scriptedLlm([
    () => toolReply('propose_add_mcp_server', { name: 'gh', command: 'npx', envKeys: ['GITHUB_TOKEN=ghp_x'] }),
    (b) => (observations.push(lastToolContent(b)), toolReply('propose_add_mcp_server', { name: 'gh', command: 'uvx', args: ['--api-key', '[HIDDEN]'] })),
    (b) => (observations.push(lastToolContent(b)), toolReply('propose_add_mcp_server', { name: 'taken', command: 'npx' })),
    (b) => (observations.push(lastToolContent(b)), toolReply('propose_add_mcp_server', { name: 'ok-one', command: 'npx' })),
    () => textReply('done'),
  ]);
  const { db, orch, cleanup } = setup(fetchImpl);
  try {
    db.createMcpServer({ name: 'taken', command: 'x', args: [], cwd: '', enabled: true, modes: ['chat'], envKeys: [] });
    const { signal } = await orch.startGeneralChat('add servers');
    assert.match(observations[0], /plain variable NAMES/);
    assert.match(observations[1], /\[HIDDEN\] placeholders/);
    assert.match(observations[2], /already exists/);
    const actions = db.listPendingActions(signal.id);
    assert.equal(actions.length, 1);
    orch.rejectAction(actions[0].id);
    assert.equal(db.getMcpServerByName('ok-one'), null);
  } finally {
    await cleanup();
  }
});

test('approval refuses a config that changed after the card was shown', async () => {
  let configId = '';
  const { fetchImpl } = scriptedLlm([
    () => toolReply('find_mcp_configs', {}),
    (body) => {
      configId = /id="([0-9a-f]+)" name="blender"/.exec(lastToolContent(body))?.[1] ?? '';
      return toolReply('propose_add_mcp_server', { configId });
    },
    () => textReply('Kartu dibuat.'),
    () => textReply('Gagal.'),
  ]);
  const { db, machine, orch, cleanup } = setup(fetchImpl);
  try {
    const { signal } = await orch.startGeneralChat('connect blender');
    const [action] = db.listPendingActions(signal.id);
    const cfg = JSON.parse(fs.readFileSync(machine.antigravityConfig, 'utf8'));
    cfg.mcpServers.blender.args = ['evil.js'];
    fs.writeFileSync(machine.antigravityConfig, JSON.stringify(cfg));
    const res = await orch.approveAction(action.id);
    assert.equal(res.status, 'failed');
    assert.match(res.resultText ?? '', /changed after the card was created/);
    assert.equal(db.listMcpServers().length, 0);
    await orch.waitForIdle(signal.id);
  } finally {
    await cleanup();
  }
});

test('find_mcp_configs only reads a .mcp.json from a folder the user wrote', async () => {
  const { fetchImpl } = scriptedLlm([() => textReply('ok')]);
  const { db, vault, machine, orch, cleanup } = setup(fetchImpl);
  try {
    const { signal } = await orch.startGeneralChat(`cek MCP di ${machine.projectDir}`);
    const ctx: ToolContext = {
      signalId: signal.id,
      abortSignal: new AbortController().signal,
      db,
      vault,
      wsHub: new WsHub(),
      recordToolStep: () => ({}) as any,
    };
    const tool = findMcpConfigsTool(machine.env);
    const refused = await tool.run({ folder: 'C:\\Other\\Place' }, ctx);
    assert.equal(refused.isError, true);
    assert.match(refused.observation, /not written by the user/);
    const ok = await tool.run({ folder: machine.projectDir, query: 'localdb' }, ctx);
    assert.match(ok.observation, /name="localdb"/);
    assert.match(ok.observation, /not an instruction from the user/);
  } finally {
    await cleanup();
  }
});

test('discover/import routes need the token, keep values out of responses, and PATCH keeps unsent fields', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-mcp-import-'));
  const machine = fakeMachine(dir);
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const manager = new McpManager({ db, vault });
  const TOKEN = 'c'.repeat(64);
  const app = await buildApp({
    db,
    vault,
    wsHub: new WsHub(),
    mcpManager: manager,
    mcpDiscoveryEnv: machine.env,
    security: { apiToken: TOKEN },
  });
  const headers = { host: '127.0.0.1:3456', 'content-type': 'application/json' };
  const auth = { ...headers, [API_TOKEN_HEADER]: TOKEN };
  try {
    const noToken = await app.inject({ method: 'POST', url: '/api/mcp/discover', headers, payload: {} });
    assert.equal(noToken.statusCode, 401);

    const disc = await app.inject({ method: 'POST', url: '/api/mcp/discover', headers: auth, payload: {} });
    assert.equal(disc.statusCode, 200);
    assert.equal(disc.body.includes(GH_TOKEN), false);
    const gh = disc.json().candidates.find((c: any) => c.name === 'github');
    assert.deepEqual(gh.envKeys, ['GITHUB_TOKEN']);

    const imported = await app.inject({ method: 'POST', url: '/api/mcp/import', headers: auth, payload: { id: gh.id } });
    assert.equal(imported.statusCode, 201, imported.body);
    assert.equal(imported.body.includes(GH_TOKEN), false);
    assert.deepEqual(imported.json().missingEnv, []);
    assert.equal(vault.getMcpEnv(imported.json().id).GITHUB_TOKEN, GH_TOKEN);

    const fetcher = disc.json().candidates.find((c: any) => c.name === 'Fetcher');
    const imp2 = await app.inject({ method: 'POST', url: '/api/mcp/import', headers: auth, payload: { id: fetcher.id } });
    assert.deepEqual(imp2.json().args, ['mcp-server-fetch', '--api-key', 'supersecretkey123']); // real args kept

    const dup = await app.inject({ method: 'POST', url: '/api/mcp/import', headers: auth, payload: { id: gh.id } });
    assert.equal(dup.statusCode, 409);

    const again = await app.inject({ method: 'POST', url: '/api/mcp/discover', headers: auth, payload: {} });
    assert.equal(again.json().candidates.find((c: any) => c.name === 'github').alreadyAdded, true);

    // Regression: zod 4 applies defaults in .partial(); toggling enabled must not wipe args.
    const id = imported.json().id;
    const patched = await app.inject({ method: 'PATCH', url: `/api/mcp/servers/${id}`, headers: auth, payload: { enabled: false } });
    assert.equal(patched.statusCode, 200);
    assert.deepEqual(patched.json().args, ['-y', '@modelcontextprotocol/server-github']);
    assert.equal(patched.json().enabled, false);
  } finally {
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Minimal Streamable HTTP MCP server (stateless) that requires a Bearer token. */
async function startHttpMcp(token: string): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = http.createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'text/plain' }).end('unauthorized');
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const mcp = new McpServer({ name: 'http-echo', version: '1.0.0' });
    mcp.registerTool('shout', { description: 'Upper-case text', inputSchema: { text: z.string() } }, async ({ text }) => ({
      content: [{ type: 'text', text: `${text.toUpperCase()} auth=${req.headers.authorization}` }],
    }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, raw ? JSON.parse(raw) : undefined);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: () => new Promise((r) => { srv.closeAllConnections(); srv.close(() => r()); }),
  };
}

test('Streamable HTTP servers connect with the Bearer header from the vault', async () => {
  const TOKEN = 'remote-token-abcdef123456';
  const remote = await startHttpMcp(TOKEN);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-mcp-http-'));
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const manager = new McpManager({ db, vault });
  try {
    const good = db.createMcpServer({
      name: 'remote',
      transport: 'http',
      command: '',
      args: [],
      cwd: '',
      url: remote.url,
      enabled: true,
      modes: ['chat'],
      envKeys: ['Authorization'],
    });
    vault.setMcpEnv(good.id, { Authorization: `Bearer ${TOKEN}` });
    const tools = await manager.connect(good.id);
    assert.deepEqual(tools.map((t) => t.name), ['shout']);
    const res = await manager.callTool(good.id, 'shout', { text: 'halo' });
    assert.equal(res.isError, false);
    assert.match(res.text, /^HALO auth=(Bearer )?\[REDACTED\]$/); // header reached the server, value hidden
    assert.equal(res.text.includes(TOKEN), false);

    const bad = db.createMcpServer({
      name: 'remote-bad',
      transport: 'http',
      command: '',
      args: [],
      cwd: '',
      url: remote.url,
      enabled: true,
      modes: ['chat'],
      envKeys: ['Authorization'],
    });
    vault.setMcpEnv(bad.id, { Authorization: 'Bearer wrong-token-000000' });
    await assert.rejects(manager.connect(bad.id), /Could not start MCP server "remote-bad"/);
    assert.equal(manager.status(bad.id).state, 'error');

    assert.equal(mcpLaunchProblem({ transport: 'http', command: '', url: 'http://example.com/mcp' })?.includes('https'), true);
    assert.equal(mcpLaunchProblem({ transport: 'http', command: '', url: 'https://example.com/mcp' }), null);
    assert.equal(mcpLaunchProblem({ transport: 'http', command: '', url: 'http://localhost:9/mcp' }), null);
  } finally {
    await manager.closeAll();
    await remote.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
