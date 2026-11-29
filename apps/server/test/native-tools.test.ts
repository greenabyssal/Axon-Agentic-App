import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppDatabase } from '../src/storage/db.js';
import { SecretVault } from '../src/storage/vault.js';
import { WsHub } from '../src/ws/hub.js';
import { SkillsManager } from '../src/skills/manager.js';
import { AnalysisOrchestrator } from '../src/pipeline/orchestrator.js';
import { streamCompletion } from '../src/llm/client.js';
import { buildAdapterRequest } from '../src/llm/adapters.js';
import { validateToolArgs } from '../src/tools/registry.js';
import type { ToolSpec } from '../src/llm/toolTypes.js';

const SPEC: ToolSpec = {
  name: 'lookup',
  description: 'Look something up',
  inputSchema: {
    type: 'object',
    properties: { query: { type: 'string' }, limit: { type: 'integer' } },
    required: ['query'],
  },
};

function sseOf(events: unknown[]): Response {
  const body = events.map((e) => `data: ${JSON.stringify(e)}`).join('\n\n') + '\n\ndata: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function profileOf(providerType: 'openai-compatible' | 'anthropic' | 'google-gemini') {
  return {
    id: 'p',
    name: 'p',
    providerType,
    baseUrl: providerType === 'openai-compatible' ? 'https://api.example.com/v1' : '',
    model: 'm',
    systemPrompt: '',
    temperature: 0,
    maxTokens: 256,
    toolMode: 'auto' as const,
    isActive: true,
    createdAt: '',
    updatedAt: '',
  };
}

test('OpenAI-compatible: tool call arguments split across deltas are reassembled', async () => {
  let sentBody: any = null;
  const res = await streamCompletion({
    profile: profileOf('openai-compatible'),
    apiKey: 'k',
    systemPrompt: 's',
    messages: [{ role: 'user', content: 'find cats' }],
    tools: [SPEC],
    onChunk: () => {},
    fetchImpl: async (_u, init) => {
      sentBody = JSON.parse(String(init?.body));
      return sseOf([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'lookup', arguments: '{"que' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ry":"cats","limit":3}' } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      ]);
    },
  });
  assert.equal(sentBody.tools[0].function.name, 'lookup');
  assert.deepEqual(res.toolCalls, [{ id: 'call_1', name: 'lookup', arguments: { query: 'cats', limit: 3 } }]);
});

test('Anthropic: tool_use block with input_json_delta becomes a tool call', async () => {
  const res = await streamCompletion({
    profile: profileOf('anthropic'),
    apiKey: 'k',
    systemPrompt: 's',
    messages: [{ role: 'user', content: 'find cats' }],
    tools: [SPEC],
    onChunk: () => {},
    fetchImpl: async () =>
      sseOf([
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Checking. ' } },
        { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu_1', name: 'lookup', input: {} } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"query":' } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"cats"}' } },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
      ]),
  });
  assert.equal(res.fullText, 'Checking. ');
  assert.deepEqual(res.toolCalls, [{ id: 'tu_1', name: 'lookup', arguments: { query: 'cats' } }]);
});

test('Gemini: functionCall parts become tool calls', async () => {
  let sentBody: any = null;
  const res = await streamCompletion({
    profile: profileOf('google-gemini'),
    apiKey: 'k',
    systemPrompt: 's',
    messages: [{ role: 'user', content: 'find cats' }],
    tools: [{ ...SPEC, inputSchema: { ...SPEC.inputSchema, additionalProperties: false } }],
    onChunk: () => {},
    fetchImpl: async (_u, init) => {
      sentBody = JSON.parse(String(init?.body));
      return sseOf([
        { candidates: [{ content: { parts: [{ functionCall: { name: 'lookup', args: { query: 'cats' } } }] }, finishReason: 'STOP' }] },
      ]);
    },
  });
  const decl = sentBody.tools[0].functionDeclarations[0];
  assert.equal(decl.name, 'lookup');
  assert.equal('additionalProperties' in decl.parameters, false);
  assert.equal(res.toolCalls.length, 1);
  assert.deepEqual(res.toolCalls[0].arguments, { query: 'cats' });
});

test('tool-call history is mapped to each provider format', () => {
  const messages = [
    { role: 'user' as const, content: 'find cats' },
    {
      role: 'assistant' as const,
      content: '',
      toolCalls: [{ id: 'c1', name: 'lookup', arguments: { query: 'cats' } }],
    },
    { role: 'tool' as const, content: '3 cats', toolCallId: 'c1', toolName: 'lookup' },
  ];
  const base = { baseUrl: 'https://api.example.com/v1', model: 'm', apiKey: 'k', systemPrompt: 's', messages, temperature: 0, maxTokens: 64, tools: [SPEC] };

  const oa = JSON.parse(buildAdapterRequest({ ...base, providerType: 'openai-compatible' }).body);
  assert.equal(oa.messages[2].tool_calls[0].function.arguments, '{"query":"cats"}');
  assert.deepEqual(oa.messages[3], { role: 'tool', tool_call_id: 'c1', content: '3 cats' });

  const an = JSON.parse(buildAdapterRequest({ ...base, providerType: 'anthropic' }).body);
  assert.equal(an.messages[1].content[0].type, 'tool_use');
  assert.deepEqual(an.messages[2].content[0], { type: 'tool_result', tool_use_id: 'c1', content: '3 cats' });

  const ge = JSON.parse(buildAdapterRequest({ ...base, providerType: 'google-gemini' }).body);
  assert.deepEqual(ge.contents[1].parts[0], { functionCall: { name: 'lookup', args: { query: 'cats' } } });
  assert.equal(ge.contents[2].parts[0].functionResponse.name, 'lookup');
});

test('validateToolArgs reports missing and mistyped fields', () => {
  assert.equal(validateToolArgs(SPEC.inputSchema, { query: 'x', limit: 2 }), null);
  assert.match(validateToolArgs(SPEC.inputSchema, {}) ?? '', /missing required field arguments\.query/);
  assert.match(validateToolArgs(SPEC.inputSchema, { query: 'x', limit: 'a' }) ?? '', /arguments\.limit must be integer/);
});

function setupChat(fetchImpl: typeof fetch) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-native-'));
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const skillsManager = new SkillsManager({ skillsDir: path.join(dir, 'skills'), db, vault });
  const orch = new AnalysisOrchestrator({ db, vault, wsHub: new WsHub(), skillsManager, fetchImpl });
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
  const cleanup = () => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { db, orch, prof, cleanup };
}

test('chat runs a native tool call, answers with the tool result, and creates the approval card', async () => {
  const bodies: any[] = [];
  const { db, orch, cleanup } = setupChat(async (_u, init) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    if (bodies.length === 1) {
      return sseOf([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: 'call_cmd', function: { name: 'propose_run_command', arguments: '{"command":"yt-dlp --version","reason":"cek"}' } },
                ],
              },
            },
          ],
        },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      ]);
    }
    return sseOf([{ choices: [{ delta: { content: 'Klik Approve & Run di kartu.' }, finish_reason: 'stop' }] }]);
  });
  try {
    const { signal } = await orch.startGeneralChat('cek yt-dlp');
    assert.equal(bodies.length, 2);
    assert.ok(bodies[0].tools.some((t: any) => t.function.name === 'propose_run_command'));
    assert.equal(bodies[0].messages[0].content.includes('TOOLS (call ONLY'), false);
    const toolMsg = bodies[1].messages.find((m: any) => m.role === 'tool');
    assert.equal(toolMsg.tool_call_id, 'call_cmd');
    assert.match(toolMsg.content, /Terminal Approval Card/);
    const actions = db.listPendingActions(signal.id);
    assert.equal(actions.length, 1);
    assert.equal(actions[0].payload.command, 'yt-dlp --version');
    const last = db.listChatMessages(signal.id).at(-1);
    assert.equal(last?.content, 'Klik Approve & Run di kartu.');
  } finally {
    cleanup();
  }
});

test('auto mode falls back to the text protocol when the provider rejects tools, and remembers it', async () => {
  const bodies: any[] = [];
  const { db, orch, prof, cleanup } = setupChat(async (_u, init) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    if (body.tools) {
      return new Response('{"error":{"message":"tools is not supported for this model"}}', { status: 400 });
    }
    return sseOf([{ choices: [{ delta: { content: 'Halo!' }, finish_reason: 'stop' }] }]);
  });
  try {
    const { signal } = await orch.startGeneralChat('halo');
    assert.equal(bodies.length, 2);
    assert.equal(bodies[1].tools, undefined);
    assert.ok(bodies[1].messages[0].content.includes('TOOLS (call ONLY'));
    assert.equal(db.getProfile(prof.id)?.toolMode, 'text');
    assert.equal(db.listChatMessages(signal.id).at(-1)?.content, 'Halo!');
  } finally {
    cleanup();
  }
});

test('invalid tool arguments go back to the model instead of running, and repeats are stopped', async () => {
  const bodies: any[] = [];
  const badCall = {
    choices: [
      { delta: { tool_calls: [{ index: 0, id: 'c', function: { name: 'propose_run_command', arguments: '{}' } }] } },
    ],
  };
  const { db, orch, cleanup } = setupChat(async (_u, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    if (bodies.length <= 2) return sseOf([badCall, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] }]);
    return sseOf([{ choices: [{ delta: { content: 'Perintahnya belum jelas.' }, finish_reason: 'stop' }] }]);
  });
  try {
    const { signal } = await orch.startGeneralChat('jalankan sesuatu');
    const toolMsg = bodies[1].messages.find((m: any) => m.role === 'tool');
    assert.match(toolMsg.content, /missing required field arguments\.command/);
    assert.equal(db.listPendingActions(signal.id).length, 0);
    // Two identical failures -> third request is the final answer without further tool execution
    assert.equal(bodies.length, 3);
    assert.equal(db.listChatMessages(signal.id).at(-1)?.content, 'Perintahnya belum jelas.');
  } finally {
    cleanup();
  }
});
