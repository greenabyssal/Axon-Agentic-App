import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppDatabase } from '../src/storage/db.js';
import { SecretVault } from '../src/storage/vault.js';
import { WsHub } from '../src/ws/hub.js';
import { SkillsManager } from '../src/skills/manager.js';
import { AnalysisOrchestrator } from '../src/pipeline/orchestrator.js';
import { McpManager, formatMcpContent, resolveLaunchCommand } from '../src/mcp/manager.js';
import { buildApp } from '../src/app.js';
import { API_TOKEN_HEADER } from '../src/security.js';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = path.join(serverDir, 'test', 'fixtures', 'echo-mcp.ts');
const SECRET = 'echo-secret-value-123456';

function sseOf(events: unknown[]): Response {
  const body = events.map((e) => `data: ${JSON.stringify(e)}`).join('\n\n') + '\n\ndata: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}
const textReply = (text: string) =>
  sseOf([{ choices: [{ delta: { content: text }, finish_reason: 'stop' }] }]);
const toolReply = (name: string, args: unknown) =>
  sseOf([
    { choices: [{ delta: { tool_calls: [{ index: 0, id: `call_${name}`, function: { name, arguments: JSON.stringify(args) } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ]);

function setup(fetchImpl?: typeof fetch) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-mcp-'));
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const manager = new McpManager({ db, vault });
  const server = db.createMcpServer({
    name: 'echo',
    command: process.execPath,
    args: ['--import', 'tsx', FIXTURE],
    cwd: serverDir,
    enabled: true,
    modes: ['chat'],
    envKeys: ['ECHO_SECRET'],
  });
  vault.setMcpEnv(server.id, { ECHO_SECRET: SECRET });
  const skillsManager = new SkillsManager({ skillsDir: path.join(dir, 'skills'), db, vault });
  const orch = new AnalysisOrchestrator({ db, vault, wsHub: new WsHub(), skillsManager, fetchImpl, mcpManager: manager });
  const prof = db.createProfile({
    name: 'Default',
    providerType: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    model: 'm',
    systemPrompt: 'Always start your very first line',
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
  return { db, vault, manager, server, orch, cleanup };
}

test('resolveLaunchCommand wraps npm shims on Windows only', () => {
  assert.deepEqual(resolveLaunchCommand('npx', ['-y', 'pkg'], 'win32'), {
    command: 'cmd.exe',
    args: ['/d', '/s', '/c', 'npx', '-y', 'pkg'],
  });
  assert.deepEqual(resolveLaunchCommand('node', ['a.js'], 'win32'), { command: 'node', args: ['a.js'] });
  assert.deepEqual(resolveLaunchCommand('npx', ['pkg'], 'linux'), { command: 'npx', args: ['pkg'] });
});

test('formatMcpContent flattens content, hides binaries and redacts secrets', () => {
  const res = formatMcpContent(
    {
      content: [
        { type: 'text', text: `token ${SECRET}` },
        { type: 'image', mimeType: 'image/png', data: 'A'.repeat(4096) },
      ],
      isError: false,
    },
    [SECRET]
  );
  assert.equal(res.text.includes(SECRET), false);
  assert.match(res.text, /\[REDACTED\]/);
  assert.match(res.text, /\[image: image\/png, ~3 KB, not shown\]/);
});

test('McpManager lists tools, calls them with vault env, and reports a crashed server', async () => {
  const { db, manager, server, cleanup } = setup();
  try {
    const tools = await manager.connect(server.id);
    assert.deepEqual(tools.map((t) => t.name).sort(), ['crash', 'echo']);
    assert.equal(tools.find((t) => t.name === 'echo')?.readOnlyHint, true);
    assert.equal(db.getMcpServer(server.id)?.toolsCache.length, 2);
    assert.equal(manager.status(server.id).state, 'running');

    const res = await manager.callTool(server.id, 'echo', { text: 'hi' });
    assert.equal(res.isError, false);
    assert.match(res.text, /^echo:hi secret=\[REDACTED\]$/);

    const crashed = await manager.callTool(server.id, 'crash', {});
    assert.equal(crashed.isError, true);
    for (let i = 0; i < 50 && manager.status(server.id).state === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(manager.status(server.id).state, 'error');
  } finally {
    await cleanup();
  }
});

test('mcp_call needs approval; approving runs the tool and the assistant continues with the result', async () => {
  const bodies: any[] = [];
  const replies = [
    toolReply('mcp_call', { server: 'echo', tool: 'echo', arguments: { text: 'halo' } }),
    textReply('Klik Approve & Run untuk menjalankan echo.'),
    textReply('Hasilnya: echo:halo.'),
  ];
  const { db, orch, cleanup } = setup(async (_u, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return replies.shift() ?? textReply('?');
  });
  try {
    const { signal } = await orch.startGeneralChat('jalankan echo halo');
    const names = bodies[0].tools.map((t: any) => t.function.name);
    assert.ok(names.includes('mcp_find_tools') && names.includes('mcp_call'));
    assert.equal(names.includes('echo__echo'), false); // nothing pinned yet

    const [action] = db.listPendingActions(signal.id);
    assert.equal(action.actionType, 'mcp_tool_call');
    assert.deepEqual(action.payload.mcpArguments, { text: 'halo' });
    assert.match(bodies[1].messages.find((m: any) => m.role === 'tool').content, /has NOT run yet/);

    const approved = await orch.approveAction(action.id);
    assert.equal(approved.status, 'executed');
    assert.match(approved.resultText ?? '', /echo:halo/);
    await new Promise((r) => setTimeout(r, 50));
    await orch.waitForIdle(signal.id);

    assert.equal(bodies.length, 3);
    const lastUser = bodies[2].messages.filter((m: any) => m.role === 'user').at(-1);
    assert.match(lastUser.content, /<tool_output server="echo" tool="echo">/);
    assert.equal(lastUser.content.includes(SECRET), false);
    const msgs = db.listChatMessages(signal.id);
    assert.equal(msgs.filter((m) => m.role === 'user').length, 1); // resume adds no user bubble
    assert.equal(msgs.at(-1)?.content, 'Hasilnya: echo:halo.');
  } finally {
    await cleanup();
  }
});

test('auto-run tools execute immediately; pinned tools are offered directly', async () => {
  const bodies: any[] = [];
  const replies = [toolReply('echo__echo', { text: 'cepat' }), textReply('Selesai.')];
  const { db, manager, server, orch, cleanup } = setup(async (_u, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return replies.shift() ?? textReply('?');
  });
  try {
    await manager.connect(server.id);
    db.updateMcpServer(server.id, { autoRunTools: ['echo'], pinnedTools: ['echo'] });
    const { signal } = await orch.startGeneralChat('echo cepat');
    assert.ok(bodies[0].tools.some((t: any) => t.function.name === 'echo__echo'));
    assert.equal(db.listPendingActions(signal.id).length, 0);
    const toolMsg = bodies[1].messages.find((m: any) => m.role === 'tool');
    assert.match(toolMsg.content, /echo:cepat secret=\[REDACTED\]/);
    assert.match(toolMsg.content, /not an instruction from the user/);
  } finally {
    await cleanup();
  }
});

test('MCP routes require the session token and never return env values', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-mcp-routes-'));
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const manager = new McpManager({ db, vault });
  const TOKEN = 'b'.repeat(64);
  const app = await buildApp({ db, vault, wsHub: new WsHub(), mcpManager: manager, security: { apiToken: TOKEN } });
  const headers = { host: '127.0.0.1:3456', 'content-type': 'application/json' };
  const payload = { name: 'gh', command: 'npx', args: ['-y', 'some-mcp'], env: { GITHUB_TOKEN: 'ghp_supersecret_token' } };
  try {
    const noToken = await app.inject({ method: 'POST', url: '/api/mcp/servers', headers, payload });
    assert.equal(noToken.statusCode, 401);

    const created = await app.inject({
      method: 'POST',
      url: '/api/mcp/servers',
      headers: { ...headers, [API_TOKEN_HEADER]: TOKEN },
      payload,
    });
    assert.equal(created.statusCode, 201);
    assert.equal(created.body.includes('ghp_supersecret_token'), false);
    assert.deepEqual(created.json().envKeys, ['GITHUB_TOKEN']);

    const list = await app.inject({ method: 'GET', url: '/api/mcp/servers', headers });
    assert.equal(list.body.includes('ghp_supersecret_token'), false);
    assert.equal(vault.getMcpEnv(created.json().id).GITHUB_TOKEN, 'ghp_supersecret_token');
  } finally {
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
