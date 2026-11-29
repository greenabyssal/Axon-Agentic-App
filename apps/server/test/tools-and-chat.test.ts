import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppDatabase } from '../src/storage/db.js';
import { SecretVault } from '../src/storage/vault.js';
import { WsHub } from '../src/ws/hub.js';
import { SkillsManager } from '../src/skills/manager.js';
import { MediaRunner } from '../src/media/runner.js';
import {
  AnalysisOrchestrator,
  parseToolCallDetails,
  parseToolCallFromLlm,
  sanitizeLeakedToolCallText,
} from '../src/pipeline/orchestrator.js';
import {
  extractAndStripMemoryTags,
  extractDirectMemoryFromUserMessage,
} from '../src/pipeline/memory.js';
import {
  parseGithubSkillsTarget,
  searchGithubSkills,
} from '../src/tools/builtinChatTools.js';
import { buildApp } from '../src/app.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentapp-tools-'));
}

test('parseToolCallFromLlm extracts valid toolCall payloads and ignores normal text', () => {
  assert.equal(parseToolCallFromLlm('Just a regular answer'), null);
  const parsed = parseToolCallFromLlm(
    '```json\n{"toolCall":{"name":"project_helper","args":["--mode","fast"]}}\n```'
  );
  assert.deepEqual(parsed, { name: 'project_helper', args: ['--mode', 'fast'] });

  const nickMem = extractDirectMemoryFromUserMessage('Nama panggilanmu sekarang Asta ya');
  assert.equal(nickMem?.category, 'persona');
  assert.ok(nickMem?.content.includes('Asta'));

  const kamuMem = extractDirectMemoryFromUserMessage('Oke, sekarang nama panggilan kamu Nova');
  assert.equal(kamuMem?.category, 'persona');
  assert.ok(kamuMem?.content.includes('Nova'));

  assert.equal(extractDirectMemoryFromUserMessage('Nama kamu siapa?'), null);

  const userMem = extractDirectMemoryFromUserMessage('Panggil aku Budi');
  assert.equal(userMem?.category, 'fact');
  assert.ok(userMem?.content.includes('Budi'));

  const tagParsed = extractAndStripMemoryTags(
    'Oke siap! [[MEMORY:preference|Gunakan bahasa santai]]'
  );
  assert.equal(tagParsed.cleanText, 'Oke siap!');
  assert.equal(tagParsed.extracted.length, 1);
  assert.equal(tagParsed.extracted[0].content, 'Gunakan bahasa santai');

  const repoTarget = parseGithubSkillsTarget('https://github.com/octo/skills-repo/tree/main/skills');
  assert.deepEqual(repoTarget, {
    kind: 'repo',
    owner: 'octo',
    repo: 'skills-repo',
    branch: 'main',
    subpath: 'skills',
  });
  assert.throws(() => parseGithubSkillsTarget('http://github.com/octo/skills-repo'));
  assert.throws(() => parseGithubSkillsTarget('https://evil.example.com/a/b'));
});

test('Tools registry routes and General Chat can execute whitelisted external Node scripts', async () => {
  const dir = makeTempDir();
  const externalDir = path.join(dir, 'other-project');
  fs.mkdirSync(externalDir, { recursive: true });
  const scriptPath = path.join(externalDir, 'hello-tool.mjs');
  fs.writeFileSync(
    scriptPath,
    `console.log(JSON.stringify({ ok: true, cwd: process.cwd(), args: process.argv.slice(2), secret: 'sk-llm-secret-123' }));`,
    'utf8'
  );

  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const wsHub = new WsHub();

  let callCount = 0;
  const observedPrompts: string[] = [];
  const observedSystemPrompts: string[] = [];
  const mockFetch: typeof fetch = async (_url, init) => {
    callCount += 1;
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const sysMsg = messages.find((m: { role: string }) => m.role === 'system')?.content ?? '';
    const lastUser = [...messages].reverse().find((m: { role: string }) => m.role === 'user')?.content ?? '';
    observedSystemPrompts.push(sysMsg);
    observedPrompts.push(lastUser);

    if (callCount === 1) {
      return new Response(
        'data: {"choices":[{"delta":{"content":"```json\\n{\\"toolCall\\":{\\"name\\":\\"hello_tool\\",\\"args\\":[\\"alpha\\"]}}\\n```"}}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      );
    }
    if (callCount === 2) {
      return new Response(
        'data: {"choices":[{"delta":{"content":"Tool finished cleanly and printed args [alpha]."}}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      );
    }
    return new Response(
      'data: {"choices":[{"delta":{"content":"Halo! Aku Asta. [[MEMORY:preference|Selalu jawab santai]]"}}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
    );
  };

  const skillsManager = new SkillsManager({
    skillsDir: path.join(dir, 'skills'),
    db,
    vault,
    fetchImpl: mockFetch,
  });
  skillsManager.seedDefaults();

  const mediaRunner = new MediaRunner(async (cmd) => ({
    stdout: `${cmd} 1.0`,
    stderr: '',
  }));

  const orchestrator = new AnalysisOrchestrator({
    db,
    vault,
    wsHub,
    skillsManager,
    runner: mediaRunner,
    fetchImpl: mockFetch,
  });

  const app = await buildApp({
    db,
    vault,
    wsHub,
    skillsManager,
    orchestrator,
    mediaRunner,
    fetchImpl: mockFetch,
  });

  try {
    const prof = db.createProfile({
      name: 'OpenAI',
      providerType: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      systemPrompt: 'Always start your very first line with VERDICT: BULLISH',
      temperature: 0.2,
      maxTokens: 1200,
      isActive: true,
    });
    vault.setLlmKey(prof.id, 'sk-llm-secret-123');

    // 1. Register tool from external project directory
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/tools',
      payload: {
        name: 'hello_tool',
        description: 'Echoes args from another project directory',
        runner: 'node',
        scriptPath,
        workingDir: externalDir,
        defaultArgs: ['--fixed'],
      },
    });
    assert.equal(createRes.statusCode, 201);
    const createdTool = createRes.json();

    // 2. Test endpoint runs script and redacts any matching vault secret
    const testRes = await app.inject({
      method: 'POST',
      url: `/api/tools/${createdTool.id}/test`,
      payload: { args: ['ping'] },
    });
    assert.equal(testRes.statusCode, 200);
    const testBody = testRes.json();
    assert.equal(testBody.ok, true);
    assert.equal(testBody.stdout.includes('sk-llm-secret-123'), false);
    assert.ok(testBody.stdout.includes('[REDACTED]'));
    assert.ok(testBody.stdout.includes('--fixed'));
    assert.ok(testBody.stdout.includes('ping'));

    // 3. Capabilities endpoint reports tools, skills, and binaries
    const capRes = await app.inject({ method: 'GET', url: '/api/capabilities' });
    assert.equal(capRes.statusCode, 200);
    assert.equal(capRes.json().registeredTools.length, 1);
    assert.equal(capRes.json().binaries.ffmpeg, true);

    // 4. General Chat invokes registered tool and summarizes output cleanly
    const chatRes = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { message: 'Run hello_tool with alpha' },
    });
    assert.equal(chatRes.statusCode, 201);
    const chatBody = chatRes.json();
    assert.equal(chatBody.signal.agentType, 'chat');
    assert.equal(chatBody.message.content, 'Tool finished cleanly and printed args [alpha].');
    assert.equal(observedSystemPrompts[0]?.includes('VERDICT: BULLISH'), false);
    assert.equal(observedSystemPrompts[0]?.includes('### Skill:'), false);
    assert.ok(observedPrompts[1]?.includes('hello_tool'));
    assert.ok(observedPrompts[1]?.includes('[REDACTED]'));

    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/signals/${chatBody.signal.id}`,
    });
    assert.equal(detailRes.statusCode, 200);
    const toolRuns = detailRes.json().toolRuns;
    assert.equal(toolRuns.length, 1);
    assert.equal(toolRuns[0].stepName, 'chat_tool');
    assert.equal(toolRuns[0].status, 'success');

    // 5. Auto-learns nickname ("Asta") + [[MEMORY:...]] tag across sessions
    const teachRes = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { message: 'Nama panggilanmu sekarang Asta ya' },
    });
    assert.equal(teachRes.statusCode, 201);
    assert.equal(teachRes.json().message.content, 'Halo! Aku Asta.');

    const memListRes = await app.inject({ method: 'GET', url: '/api/memories' });
    assert.equal(memListRes.statusCode, 200);
    const memories = memListRes.json();
    assert.ok(memories.some((m: { content: string }) => m.content.includes('Asta')));
    assert.ok(memories.some((m: { content: string }) => m.content.includes('Selalu jawab santai')));

    // New independent chat session automatically receives learned memory
    const nextChatRes = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { message: 'Halo' },
    });
    assert.equal(nextChatRes.statusCode, 201);
    assert.ok(observedSystemPrompts.at(-1)?.includes('Asta'));
    assert.ok(observedSystemPrompts.at(-1)?.includes('Selalu jawab santai'));

    // Manual delete works
    const delMemRes = await app.inject({
      method: 'DELETE',
      url: `/api/memories/${memories[0].id}`,
    });
    assert.equal(delMemRes.statusCode, 200);
  } finally {
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('General Chat supports browse_github_skills, propose_install_skill, and approval-gated terminal commands', async () => {
  const dir = makeTempDir();
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const wsHub = new WsHub();

  let step = 0;
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('api.github.com/repos/octo/my-skills/git/trees/')) {
      return new Response(
        JSON.stringify({
          tree: [
            { path: 'skills/video-hook/SKILL.md', type: 'blob', size: 180 },
            { path: 'README.md', type: 'blob', size: 120 },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('api.github.com/repos/octo/my-skills')) {
      return new Response(JSON.stringify({ default_branch: 'main' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('raw.githubusercontent.com/octo/my-skills/main/skills/video-hook/SKILL.md')) {
      return new Response(
        '---\nname: Video Hook Master\ndescription: Craft ultra-catchy 3s video hooks\n---\n\nAlways open with a curiosity gap.',
        { status: 200, headers: { 'Content-Type': 'text/plain' } }
      );
    }

    step += 1;
    if (step === 1) {
      return new Response(
        'data: {"choices":[{"delta":{"content":"```json\\n{\\"toolCall\\":{\\"name\\":\\"browse_github_skills\\",\\"url\\":\\"https://github.com/octo/my-skills\\"}}\\n```"}}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      );
    }
    if (step === 2) {
      return new Response(
        'data: {"choices":[{"delta":{"content":"```json\\n{\\"toolCall\\":{\\"name\\":\\"propose_install_skill\\",\\"url\\":\\"https://raw.githubusercontent.com/octo/my-skills/main/skills/video-hook/SKILL.md\\",\\"slug\\":\\"video-hook\\",\\"reason\\":\\"Matches Clipper workflow\\"}}\\n```"}}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      );
    }
    if (step === 3) {
      return new Response(
        'data: {"choices":[{"delta":{"content":"Skill Video Hook Master siap di-install—klik Approve & Install di kartu."}}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      );
    }
    if (step === 4) {
      return new Response(
        'data: {"choices":[{"delta":{"content":"```json\\n{\\"toolCall\\":{\\"name\\":\\"propose_run_command\\",\\"command\\":\\"node -e \\\\\\"console.log(\x27TERMINAL_OK\x27)\\\\\\"\\",\\"reason\\":\\"Check Node runtime\\"}}\\n```"}}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      );
    }
    return new Response(
      'data: {"choices":[{"delta":{"content":"Klik Approve & Run di kartu terminal untuk menjalankan command."}}]}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
    );
  };

  const skillsManager = new SkillsManager({
    skillsDir: path.join(dir, 'skills'),
    db,
    vault,
    fetchImpl: mockFetch,
  });
  skillsManager.seedDefaults();

  const orchestrator = new AnalysisOrchestrator({
    db,
    vault,
    wsHub,
    skillsManager,
    fetchImpl: mockFetch,
  });

  const app = await buildApp({
    db,
    vault,
    wsHub,
    skillsManager,
    orchestrator,
    fetchImpl: mockFetch,
  });

  try {
    const prof = db.createProfile({
      name: 'OpenAI',
      providerType: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      systemPrompt: 'Helpful',
      temperature: 0.2,
      maxTokens: 1200,
      isActive: true,
    });
    vault.setLlmKey(prof.id, 'sk-secret-gh');

    // 1. Inspect GitHub repo & propose skill install
    const ghChat = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { message: 'Cek https://github.com/octo/my-skills dan ajukan skill yang cocok' },
    });
    assert.equal(ghChat.statusCode, 201);
    const signalId = ghChat.json().signal.id;

    const detail1 = await app.inject({ method: 'GET', url: `/api/signals/${signalId}` });
    const actions1 = detail1.json().pendingActions;
    assert.equal(actions1.length, 1);
    assert.equal(actions1[0].actionType, 'install_skill');
    assert.equal(actions1[0].status, 'pending');

    // Skill is NOT installed until user approves
    assert.equal(skillsManager.listSkills().some((s) => s.slug === 'video-hook-master'), false);

    const approveSkill = await app.inject({
      method: 'POST',
      url: `/api/actions/${actions1[0].id}/approve`,
    });
    assert.equal(approveSkill.statusCode, 200);
    assert.equal(approveSkill.json().status, 'executed');
    assert.ok(skillsManager.listSkills().some((s) => s.slug === 'video-hook-master'));

    // 2. Propose terminal command & approve execution
    const termChat = await app.inject({
      method: 'POST',
      url: `/api/signals/${signalId}/chat`,
      payload: { message: 'Cek node runtime lewat terminal' },
    });
    assert.equal(termChat.statusCode, 200);

    const detail2 = await app.inject({ method: 'GET', url: `/api/signals/${signalId}` });
    const actions2 = detail2.json().pendingActions;
    assert.equal(actions2.length, 2);
    const cmdAction = actions2[1];
    assert.equal(cmdAction.actionType, 'run_command');
    assert.equal(cmdAction.status, 'pending');

    const approveCmd = await app.inject({
      method: 'POST',
      url: `/api/actions/${cmdAction.id}/approve`,
    });
    assert.equal(approveCmd.statusCode, 200);
    assert.equal(approveCmd.json().status, 'executed');
    assert.ok(approveCmd.json().resultText.includes('TERMINAL_OK'));

    // 3. Dismiss action card & delete chat session cleanly
    const delActionRes = await app.inject({
      method: 'DELETE',
      url: `/api/actions/${cmdAction.id}`,
    });
    assert.equal(delActionRes.statusCode, 200);
    const detail3 = await app.inject({ method: 'GET', url: `/api/signals/${signalId}` });
    assert.equal(detail3.json().pendingActions.length, 1);

    const delSessionRes = await app.inject({
      method: 'DELETE',
      url: `/api/signals/${signalId}`,
    });
    assert.equal(delSessionRes.statusCode, 200);
    const detail4 = await app.inject({ method: 'GET', url: `/api/signals/${signalId}` });
    assert.equal(detail4.statusCode, 404);
  } finally {
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('searchGithubSkills searches skill repos and falls back to general keyword search', async () => {
  const seenUrls: string[] = [];
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    seenUrls.push(url);
    if (seenUrls.length === 1) {
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(
      JSON.stringify({
        items: [
          {
            full_name: 'WyattBlue/auto-editor',
            html_url: 'https://github.com/WyattBlue/auto-editor',
            description: 'Command line application for automatically editing video and audio.',
            stargazers_count: 3400,
            language: 'Python',
            topics: ['ffmpeg', 'video-editing'],
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const res = await searchGithubSkills({ query: 'video editing ffmpeg', fetchImpl: fakeFetch });
  assert.equal(seenUrls.length, 2);
  assert.ok(seenUrls[0].includes('SKILL.md'));
  assert.equal(res.repos.length, 1);
  assert.equal(res.repos[0].fullName, 'WyattBlue/auto-editor');
  assert.equal(res.repos[0].stars, 3400);
});

test('parseToolCallDetails and sanitizeLeakedToolCallText handle MiniMax/XML tool_call wrappers', () => {
  const wrapped =
    ']<>]minimax[>][<tool_call>\n{"toolCall":{"name":"search_github_skills","query":"video clip"}}';
  const parsed = parseToolCallDetails(wrapped);
  assert.deepEqual(parsed, {
    name: 'search_github_skills',
    args: [],
    params: { query: 'video clip' },
  });

  const truncated = ']<>]minimax[>][<tool_call>\n```json\n{"toolCall":{"name';
  assert.equal(parseToolCallDetails(truncated), null);
  const sanitized = sanitizeLeakedToolCallText(truncated);
  assert.equal(sanitized.hadTruncatedToolCall, true);
  assert.equal(sanitized.cleaned, '');

  const normal = sanitizeLeakedToolCallText('Halo, ini saran tool buat video clip.');
  assert.equal(normal.hadTruncatedToolCall, false);
  assert.equal(normal.cleaned, 'Halo, ini saran tool buat video clip.');
});
