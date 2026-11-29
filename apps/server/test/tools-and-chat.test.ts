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
import { AnalysisOrchestrator, parseToolCallFromLlm } from '../src/pipeline/orchestrator.js';
import {
  extractAndStripMemoryTags,
  extractDirectMemoryFromUserMessage,
} from '../src/pipeline/memory.js';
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
