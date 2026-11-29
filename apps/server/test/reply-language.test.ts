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
import { McpManager } from '../src/mcp/manager.js';
import {
  buildLanguageRule,
  detectTextLanguage,
  detectUserLanguage,
  isActionResultMessage,
  resetLanguageMemory,
} from '../src/pipeline/replyLanguage.js';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ECHO_MCP = path.join(serverDir, 'test', 'fixtures', 'echo-mcp.ts');

function sseOf(events: unknown[]): Response {
  const body = events.map((e) => `data: ${JSON.stringify(e)}`).join('\n\n') + '\n\ndata: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}
const textReply = (content: string) => sseOf([{ choices: [{ delta: { content }, finish_reason: 'stop' }] }]);
const toolReply = (name: string, args: unknown) =>
  sseOf([
    { choices: [{ delta: { tool_calls: [{ index: 0, id: `call_${name}`, function: { name, arguments: JSON.stringify(args) } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ]);

const INDONESIAN = 'The user writes in Indonesian; reply in Indonesian';
const ENGLISH = 'The user writes in English; reply in English';
const ENGLISH_OUTPUT = 'The command completed successfully. Everything is up to date and there is nothing to install.';

function setup(replies: Array<() => Response>, opts: { mcp?: boolean } = {}) {
  resetLanguageMemory();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-lang-'));
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const bodies: any[] = [];
  const fetchImpl: typeof fetch = async (_u, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return (replies[bodies.length - 1] ?? (() => textReply('ok')))();
  };
  const mcpManager = opts.mcp ? new McpManager({ db, vault }) : undefined;
  if (opts.mcp) {
    db.createMcpServer({
      name: 'echo',
      command: process.execPath,
      args: ['--import', 'tsx', ECHO_MCP],
      cwd: serverDir,
      enabled: true,
      modes: ['chat'],
      envKeys: [],
    });
  }
  const skillsManager = new SkillsManager({ skillsDir: path.join(dir, 'skills'), db, vault, fetchImpl });
  const orch = new AnalysisOrchestrator({ db, vault, wsHub: new WsHub(), skillsManager, fetchImpl, mcpManager });
  const prof = db.createProfile({
    name: 'Default',
    providerType: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    model: 'm',
    systemPrompt: 'Helpful assistant',
    temperature: 0.2,
    maxTokens: 1500,
    isActive: true,
  });
  vault.setLlmKey(prof.id, 'sk-test');
  return {
    db,
    orch,
    bodies,
    system: (i: number): string => bodies[i]?.messages.find((m: any) => m.role === 'system')?.content ?? '',
    cleanup: async () => {
      await mcpManager?.closeAll();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
      resetLanguageMemory();
    },
  };
}

test('detection reads the user\'s own words and ignores commands, paths, URLs and pasted logs', () => {
  const code = (t: string) => detectTextLanguage(t)?.language.code ?? null;
  assert.equal(code('tolong cek versi node yang terpasang di laptopku'), 'id');
  assert.equal(code('gimana cara install ffmpeg di windows?'), 'id');
  assert.equal(code('generate bgm random tema lofi dong'), 'id');
  assert.equal(code('Can you check which node version is installed on this machine?'), 'en');
  assert.equal(code('ok'), null);
  assert.equal(code('https://www.youtube.com/watch?v=abc123'), null);
  assert.equal(code('C:\\Users\\me\\Videos\\clip.mp4'), null);
  assert.equal(code('npm install -g yt-dlp'), null);
  assert.equal(code('```\nError: This is not the file you were looking for and it was not found\n```'), null);
  // An Indonesian question with an English log pasted under it stays Indonesian.
  assert.equal(
    code('kenapa error ini muncul terus?\nnpm ERR! code ENOENT\nnpm ERR! This is related to npm not being able to find a file.\nError: Cannot find module "x" and it is not there'),
    'id'
  );

  // Short/ambiguous latest messages fall back to earlier ones; result messages are skipped.
  assert.equal(detectUserLanguage(['tolong bikin clip dari video ini', 'ok', 'https://youtu.be/x'])?.code, 'id');
  const result = `Hasil eksekusi "Run Terminal Command" (executed):\nSTDOUT:\n${ENGLISH_OUTPUT}\n\nTolong review dan lanjutkan.`;
  assert.ok(isActionResultMessage(result));
  assert.ok(isActionResultMessage(`Result of "Run Terminal Command" (failed). Raw output (not my words):\n\n\`\`\`text\nx\n\`\`\``));
  assert.equal(detectUserLanguage(['tolong cek versi node yang terpasang', result])?.code, 'id');
  // Even an English-worded result message (all English words) is skipped, not counted.
  const englishResult = `Result of "Run Terminal Command" (executed). Raw output (not my words):\n\n\`\`\`text\n${ENGLISH_OUTPUT}\n\`\`\`\n\nPlease review it and continue.`;
  assert.equal(detectTextLanguage(englishResult)?.language.code, 'en');
  assert.equal(detectUserLanguage(['tolong cek versi node yang terpasang', englishResult])?.code, 'id');
  assert.equal(detectUserLanguage(['Please check the installed node version for me', 'lanjut'])?.code, 'en');
  assert.equal(detectUserLanguage(['ok', '/foo']), null);

  assert.match(buildLanguageRule({ code: 'id', name: 'Indonesian' }), new RegExp(INDONESIAN));
  assert.match(buildLanguageRule(null), /Reply in the language the user writes in their own typed messages/);
  assert.match(buildLanguageRule(null), /terminal STDOUT\/STDERR, MCP output/);
});

test('an Indonesian chat stays Indonesian after an English terminal result and "Send Result to Chat"', async () => {
  const command = `node -e "console.log('${ENGLISH_OUTPUT}')"`;
  const s = setup([
    () => toolReply('propose_run_command', { command, reason: 'cek versi' }),
    () => textReply('Klik Approve & Run ya.'),
    () => textReply('Sip, semuanya sudah terpasang.'),
    () => textReply('Oke.'),
    () => textReply('Masih aman.'),
  ]);
  try {
    const { signal } = await s.orch.startGeneralChat('tolong cek versi node yang terpasang di laptopku ya');
    assert.match(s.system(0), new RegExp(INDONESIAN));
    const toolMsg = s.bodies[1].messages.find((m: any) => m.role === 'tool');
    assert.match(toolMsg.content, /Reply to the user in Indonesian, even if the output above is in another language/);

    const [action] = s.db.listPendingActions(signal.id);
    assert.equal(action.actionType, 'run_command');
    const approved = await s.orch.approveAction(action.id);
    assert.equal(approved.status, 'executed');
    assert.ok(approved.resultText?.includes(ENGLISH_OUTPUT));

    // "Send Result to Chat": the server words it in Indonesian and fences the raw output.
    await s.orch.sendActionResultToChat(action.id);
    const sent = s.db.listChatMessages(signal.id).filter((m) => m.role === 'user').at(-1)!;
    assert.match(sent.content, /^Hasil eksekusi "Run Terminal Command" \(executed\)\. Output mentah/);
    assert.match(sent.content, /```text\nSTDOUT:\n[\s\S]*The command completed successfully[\s\S]*\n```/);
    assert.match(sent.content, /Tolong review dan lanjutkan\.$/);
    assert.match(s.system(2), new RegExp(INDONESIAN));

    // The old web-built wrapper (and a bare "ok") must not flip the language either.
    await s.orch.sendFollowUpChat(signal.id, `Hasil eksekusi "Run Terminal Command" (executed):\nSTDOUT:\n${ENGLISH_OUTPUT}\n\nTolong review dan lanjutkan.`);
    assert.match(s.system(3), new RegExp(INDONESIAN));
    await s.orch.sendFollowUpChat(signal.id, 'ok');
    assert.match(s.system(4), new RegExp(INDONESIAN));
    assert.equal(s.system(4).includes(ENGLISH), false);
  } finally {
    await s.cleanup();
  }
});

test('an Indonesian chat stays Indonesian when an approved MCP call resumes with English output', async () => {
  const s = setup(
    [
      () => toolReply('mcp_call', { server: 'echo', tool: 'echo', arguments: { text: ENGLISH_OUTPUT } }),
      () => textReply('Klik Approve & Run untuk menjalankan echo.'),
      () => textReply('Hasilnya sudah keluar.'),
    ],
    { mcp: true }
  );
  try {
    const { signal } = await s.orch.startGeneralChat('jalankan echo dong, aku mau lihat hasilnya');
    const [action] = s.db.listPendingActions(signal.id);
    assert.equal(action.actionType, 'mcp_tool_call');
    const approved = await s.orch.approveAction(action.id);
    assert.equal(approved.status, 'executed');
    await new Promise((r) => setTimeout(r, 50));
    await s.orch.waitForIdle(signal.id);

    assert.equal(s.bodies.length, 3);
    assert.match(s.system(2), new RegExp(INDONESIAN));
    const resumeUser = s.bodies[2].messages.filter((m: any) => m.role === 'user').at(-1);
    assert.ok(resumeUser.content.includes(ENGLISH_OUTPUT));
    assert.match(resumeUser.content, /Reply to the user in Indonesian, even if the output above is in another language\.$/);
  } finally {
    await s.cleanup();
  }
});

test('canned replies follow the user: English for an English user, Indonesian for an Indonesian one', async () => {
  const en = setup([() => textReply('Node 22 is installed.'), () => new Response('rate limit', { status: 429 })]);
  try {
    const { signal } = await en.orch.startGeneralChat('Can you check which node version is installed on this machine?');
    assert.match(en.system(0), new RegExp(ENGLISH));
    await en.orch.sendFollowUpChat(signal.id, '/nope');
    assert.match(en.db.listChatMessages(signal.id).at(-1)!.content, /^There is no skill `\/nope`\. Enabled skills:/);
    const failed = await en.orch.sendFollowUpChat(signal.id, 'Thanks, and what is the latest version?');
    assert.match(failed.content, /^⚠️ Chat failed: [\s\S]*\n\nFix: /);
  } finally {
    await en.cleanup();
  }

  const id = setup([() => textReply('Node 22 sudah terpasang.'), () => new Response('rate limit', { status: 429 })]);
  try {
    const { signal } = await id.orch.startGeneralChat('tolong cek versi node yang terpasang di laptopku');
    await id.orch.sendFollowUpChat(signal.id, '/nope');
    assert.match(id.db.listChatMessages(signal.id).at(-1)!.content, /^Skill `\/nope` tidak ada\. Skill aktif:/);
    const failed = await id.orch.sendFollowUpChat(signal.id, 'makasih, versi terbarunya berapa?');
    assert.match(failed.content, /^⚠️ Chat gagal: [\s\S]*\n\nSolusi: /);
  } finally {
    await id.cleanup();
  }
});

test('"Send Result to Chat" for an English user is worded in English', async () => {
  const s = setup([() => textReply('Looks good.')]);
  try {
    const { signal } = await s.orch.startGeneralChat('Please check the installed node version for me');
    const action = s.db.createPendingAction({
      signalId: signal.id,
      actionType: 'run_command',
      title: 'Run Terminal Command',
      description: 'test',
      payload: { command: 'node -v' },
    });
    s.db.updatePendingAction(action.id, { status: 'executed', resultText: 'STDOUT:\nv22.0.0\n```weird```' });
    await s.orch.sendActionResultToChat(action.id);
    const sent = s.db.listChatMessages(signal.id).filter((m) => m.role === 'user').at(-1)!;
    assert.match(sent.content, /^Result of "Run Terminal Command" \(executed\)\. Raw output \(not my words\):\n\n````text\n/);
    assert.match(sent.content, /\n````\n\nPlease review it and continue\.$/);

    const pending = s.db.createPendingAction({
      signalId: signal.id,
      actionType: 'run_command',
      title: 'Run Terminal Command',
      description: 'test',
      payload: { command: 'node -v' },
    });
    await assert.rejects(s.orch.sendActionResultToChat(pending.id), /Only executed or failed actions/);
  } finally {
    await s.cleanup();
  }
});
