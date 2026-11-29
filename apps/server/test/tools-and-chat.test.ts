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
  extractFallbackTerminalCommand,
  parseToolCallDetails,
  parseToolCallFromLlm,
  sanitizeLeakedToolCallText,
} from '../src/pipeline/orchestrator.js';
import {
  computeMemoryOverlap,
  extractAndStripMemoryTags,
  extractDirectMemoryFromUserMessage,
  selectRelevantMemories,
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
    security: false,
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

    // Direct user statements are saved immediately; model-emitted [[MEMORY]] tags wait for approval
    const beforeApproval = (await app.inject({ method: 'GET', url: '/api/memories' })).json();
    assert.ok(beforeApproval.some((m: { content: string }) => m.content.includes('Asta')));
    assert.equal(
      beforeApproval.some((m: { content: string }) => m.content.includes('Selalu jawab santai')),
      false
    );
    const teachDetail = (
      await app.inject({ method: 'GET', url: `/api/signals/${teachRes.json().signal.id}` })
    ).json();
    const memAction = teachDetail.pendingActions.find(
      (a: { actionType: string }) => a.actionType === 'save_memory'
    );
    assert.ok(memAction);
    assert.equal(memAction.payload.memoryContent, 'Selalu jawab santai');
    const approveMemRes = await app.inject({
      method: 'POST',
      url: `/api/actions/${memAction.id}/approve`,
    });
    assert.equal(approveMemRes.statusCode, 200);
    assert.equal(approveMemRes.json().status, 'executed');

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
    security: false,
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

  const hallucinatedCard =
    'Command sudah disiapkan di kartu Terminal Approval:\n```powershell\nyt-dlp --version\nffmpeg -version\n```\nKlik "Approve & Run".';
  assert.equal(
    extractFallbackTerminalCommand(hallucinatedCard),
    'yt-dlp --version\nffmpeg -version'
  );
  assert.equal(
    extractFallbackTerminalCommand('Contoh kode biasa:\n```powershell\nGet-Date\n```'),
    null
  );
});

test('self-learning memory extracts lessons, deduplicates near-duplicates, ranks by relevance, and promotes to SKILL.md', async () => {
  const directLesson = extractDirectMemoryFromUserMessage(
    'Lain kali jangan terlalu panjang kalau bikin ringkasan clip video'
  );
  assert.ok(directLesson);
  assert.equal(directLesson.category, 'lesson');

  const tagged = extractAndStripMemoryTags(
    'Siap! [[MEMORY:lesson|Untuk clip podcast YouTube, pakai durasi 35 detik dengan subtitle bold.]]'
  );
  assert.equal(tagged.cleanText, 'Siap!');
  assert.equal(tagged.extracted[0]?.category, 'lesson');
  assert.ok(computeMemoryOverlap('clip video subtitle bold', 'clip video subtitle bold besar') >= 0.65);

  const dir = makeTempDir();
  const db = new AppDatabase(path.join(dir, 'test.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const wsHub = new WsHub();
  const skillsManager = new SkillsManager({
    skillsDir: path.join(dir, 'skills'),
    db,
    vault,
  });
  skillsManager.seedDefaults();
  const runner = new MediaRunner();

  // Smart dedup in upsertMemory
  db.upsertMemory({ category: 'persona', content: 'AI assistant name is Nova', source: 'auto' });
  db.upsertMemory({ category: 'lesson', content: 'clip video podcast subtitle bold tengah', source: 'auto' });
  db.upsertMemory({ category: 'lesson', content: 'clip video podcast subtitle bold tengah rapi', source: 'auto' });
  const memsAfterDedup = db.listMemories(20);
  assert.equal(memsAfterDedup.filter((m) => m.category === 'lesson').length, 1);

  // Relevance ranking keeps persona pinned & boosts matching topic
  const distinctTopics = [
    'gardening tomatoes in backyard',
    'brewing espresso arabica beans',
    'hiking mountain trails in java',
    'baking sourdough bread crust',
    'fixing bicycle chain lubricant',
    'playing acoustic guitar chords',
    'reading sci-fi astronomy novels',
    'learning japanese kanji strokes',
    'painting watercolor landscapes',
    'running marathon pacing strategy',
  ];
  for (const topic of distinctTopics) {
    db.upsertMemory({ category: 'fact', content: `User enjoys ${topic}`, source: 'manual' });
  }
  const ranked = selectRelevantMemories({
    memories: db.listMemories(50),
    queryText: 'bantu rapihin subtitle clip video podcast',
    agentType: 'video_clip',
    limit: 5,
  });
  assert.equal(ranked.length, 5);
  assert.ok(ranked.some((m) => m.category === 'persona'));
  assert.ok(ranked.some((m) => m.category === 'lesson' && m.content.includes('subtitle')));

  // End-to-end propose_save_skill -> Approve & Save Skill
  let llmCalls = 0;
  const fakeFetch: typeof fetch = async () => {
    llmCalls++;
    const content =
      llmCalls === 1
        ? '```json\n{"toolCall":{"name":"propose_save_skill","slug":"podcast-clip-polish","skillName":"Podcast Clip Polish","description":"Apply user preferred 35s podcast clip & bold subtitle rules","body":"## Steps\\n1. Pick 35s hook\\n2. Burn bold centered subtitles","reason":"Promote winning clip recipe to permanent skill"}}\n```'
        : 'Sudah aku siapkan kartu Approve & Save Skill untuk `podcast-clip-polish`!';
    const body = `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`;
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };

  const orchestrator = new AnalysisOrchestrator({
    db,
    vault,
    wsHub,
    skillsManager,
    runner,
    fetchImpl: fakeFetch,
  });
  const app = await buildApp({
    security: false,
    db,
    vault,
    wsHub,
    skillsManager,
    orchestrator,
    telegramService: {
      getStatus: () => ({ state: 'disconnected', phoneMasked: null, watchedCount: 0, error: null }),
    } as never,
    mediaDir: path.join(dir, 'media'),
    mediaRunner: runner,
    webDistDir: path.join(dir, 'no-web'),
  });

  try {
    const prof = db.createProfile({
      name: 'OpenAI',
      providerType: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      systemPrompt: 'Helpful assistant',
      temperature: 0.2,
      maxTokens: 800,
      isActive: true,
    });
    vault.setLlmKey(prof.id, 'sk-test');

    const chatRes = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { message: 'Simpan resep clip podcast tadi jadi skill permanen dong' },
    });
    assert.equal(chatRes.statusCode, 201);
    const signalId = chatRes.json().signal.id as string;

    const detail = await app.inject({ method: 'GET', url: `/api/signals/${signalId}` });
    const actions = detail.json().pendingActions;
    assert.equal(actions.length, 1);
    assert.equal(actions[0].actionType, 'save_skill');
    assert.equal(actions[0].payload.skillSlug, 'podcast-clip-polish');

    assert.equal(skillsManager.listSkills().some((s) => s.slug === 'podcast-clip-polish'), false);
    const approveRes = await app.inject({
      method: 'POST',
      url: `/api/actions/${actions[0].id}/approve`,
    });
    assert.equal(approveRes.statusCode, 200);
    assert.equal(approveRes.json().status, 'executed');
    const savedSkill = skillsManager.listSkills().find((s) => s.slug === 'podcast-clip-polish');
    assert.ok(savedSkill);
    assert.equal(savedSkill.enabled, true);
    assert.equal(savedSkill.source, 'ai_drafted');

    // Test /compact and /handoff (spawnNewChat: true)
    const compactRes = await app.inject({
      method: 'POST',
      url: `/api/signals/${signalId}/compact`,
      payload: {},
    });
    assert.equal(compactRes.statusCode, 200);
    assert.ok(compactRes.json().removedCount >= 2);
    assert.ok(compactRes.json().message.content.includes('Compacted Session Summary'));
    const afterCompact = await app.inject({ method: 'GET', url: `/api/signals/${signalId}` });
    assert.equal(afterCompact.json().chatMessages.length, 1);

    const handoffRes = await app.inject({
      method: 'POST',
      url: `/api/signals/${signalId}/handoff`,
      payload: { spawnNewChat: true },
    });
    assert.equal(handoffRes.statusCode, 200);
    const spawnedId = handoffRes.json().newSignal?.id as string;
    assert.ok(spawnedId);
    assert.ok(handoffRes.json().newSignal.title.startsWith('Handoff:'));
    const spawnedDetail = await app.inject({ method: 'GET', url: `/api/signals/${spawnedId}` });
    assert.equal(spawnedDetail.statusCode, 200);
    assert.equal(spawnedDetail.json().chatMessages.length, 1);
    assert.ok(spawnedDetail.json().chatMessages[0].content.includes('Session Handoff'));

    // Rename session
    const renameRes = await app.inject({
      method: 'PATCH',
      url: `/api/signals/${spawnedId}`,
      payload: { title: 'Podcast Clipper Sprint' },
    });
    assert.equal(renameRes.statusCode, 200);
    assert.equal(renameRes.json().title, 'Podcast Clipper Sprint');
  } finally {
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
