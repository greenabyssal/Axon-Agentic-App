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
import { AttachmentStore, sniffImageType } from '../src/storage/attachments.js';
import { buildAdapterRequest } from '../src/llm/adapters.js';
import { buildApp } from '../src/app.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake-png-body')]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg')]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>');

test('image type comes from the file bytes; SVG and GIF are refused', () => {
  assert.equal(sniffImageType(PNG), 'image/png');
  assert.equal(sniffImageType(JPEG), 'image/jpeg');
  assert.equal(sniffImageType(WEBP), 'image/webp');
  assert.equal(sniffImageType(SVG), null);
  assert.equal(sniffImageType(Buffer.from('GIF89a....')), null);
});

function sseOf(events: unknown[]): Response {
  const body = events.map((e) => `data: ${JSON.stringify(e)}`).join('\n\n') + '\n\ndata: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}
const textReply = (content: string) => sseOf([{ choices: [{ delta: { content }, finish_reason: 'stop' }] }]);

function setup(reply: (body: any) => Response = () => textReply('Itu screenshot error.')) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-vision-'));
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const wsHub = new WsHub();
  const bodies: any[] = [];
  const fetchImpl: typeof fetch = async (_u, init) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    return reply(body);
  };
  const skillsManager = new SkillsManager({ skillsDir: path.join(dir, 'skills'), db, vault, fetchImpl });
  const attachments = new AttachmentStore(db, path.join(dir, 'media', 'attachments'));
  const orch = new AnalysisOrchestrator({ db, vault, wsHub, skillsManager, fetchImpl, attachments });
  const prof = db.createProfile({
    name: 'Default',
    providerType: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    model: 'vision-model',
    systemPrompt: 'Helpful assistant',
    temperature: 0.2,
    maxTokens: 1500,
    isActive: true,
  });
  vault.setLlmKey(prof.id, 'sk-test');
  return {
    dir,
    db,
    vault,
    wsHub,
    orch,
    attachments,
    prof,
    bodies,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function multipart(filename: string, buf: Buffer, contentType: string) {
  const boundary = '----axon-test-boundary';
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`),
    buf,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { payload, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

test('upload route stores real images only, enforces the size cap, and serves with nosniff', async () => {
  const s = setup();
  const app = await buildApp({ security: false, db: s.db, vault: s.vault, wsHub: s.wsHub, orchestrator: s.orch, attachments: s.attachments });
  try {
    const ok = await app.inject({ method: 'POST', url: '/api/attachments', ...multipart('shot.png', PNG, 'image/png') });
    assert.equal(ok.statusCode, 201);
    const meta = ok.json();
    assert.equal(meta.mimeType, 'image/png');
    assert.equal(meta.filename, 'shot.png');

    const svg = await app.inject({ method: 'POST', url: '/api/attachments', ...multipart('x.png', SVG, 'image/png') });
    assert.equal(svg.statusCode, 415);

    const big = Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]);
    const tooBig = await app.inject({ method: 'POST', url: '/api/attachments', ...multipart('big.png', big, 'image/png') });
    assert.equal(tooBig.statusCode, 413);

    const served = await app.inject({ method: 'GET', url: `/api/attachments/${meta.id}` });
    assert.equal(served.statusCode, 200);
    assert.equal(served.headers['content-type'], 'image/png');
    assert.equal(served.headers['x-content-type-options'], 'nosniff');
    assert.ok(served.rawPayload.equals(PNG));
    assert.equal((await app.inject({ method: 'GET', url: '/api/attachments/../../etc' })).statusCode, 404);
  } finally {
    await app.close();
    s.cleanup();
  }
});

test('images go to the model with the newest message only, always with a text note', async () => {
  const s = setup();
  try {
    const shot = s.attachments.save(PNG, 'error-shot.png');
    const { signal } = await s.orch.startGeneralChat('', { attachmentIds: [shot.id] });
    const first = s.bodies[0];
    const user = first.messages.at(-1);
    assert.equal(user.role, 'user');
    assert.deepEqual(user.content[0], { type: 'text', text: '[The user attached 1 image(s): error-shot.png]' });
    assert.equal(user.content[1].type, 'image_url');
    assert.equal(user.content[1].image_url.url, `data:image/png;base64,${PNG.toString('base64')}`);
    assert.match(first.messages[0].content, /IMAGES: The newest user message carries 1 image\(s\)\..*never guess/);

    const msgs = s.db.listChatMessages(signal.id);
    assert.equal(msgs[0].content, '');
    assert.deepEqual(msgs[0].attachments?.map((a) => a.id), [shot.id]);
    assert.equal(signal.title, 'Image chat');

    await s.orch.sendFollowUpChat(signal.id, 'terus solusinya?');
    const second = s.bodies[1];
    const firstUser = second.messages[1];
    assert.equal(typeof firstUser.content, 'string');
    assert.match(firstUser.content, /\[Earlier image\(s\), not resent: error-shot\.png\]/);
    assert.equal(JSON.stringify(second).includes('base64'), false);
    assert.equal(second.messages[0].content.includes('IMAGES:'), false);
  } finally {
    s.cleanup();
  }
});

test('attachment ids are single-use, capped per message, and cleaned up with the session', async () => {
  const s = setup();
  try {
    const a = s.attachments.save(PNG, 'a.png');
    const { signal } = await s.orch.startGeneralChat('lihat ini', { attachmentIds: [a.id] });
    await assert.rejects(s.orch.sendFollowUpChat(signal.id, 'lagi', { attachmentIds: [a.id] }), /unknown or already used/);
    const five = Array.from({ length: 5 }, (_, i) => s.attachments.save(PNG, `${i}.png`).id);
    await assert.rejects(s.orch.sendFollowUpChat(signal.id, 'banyak', { attachmentIds: five }), /At most 4 images/);
    await assert.rejects(s.orch.sendFollowUpChat(signal.id, '   '), /Message cannot be empty/);

    const file = path.join(s.attachments.dir, `${a.id}.png`);
    assert.ok(fs.existsSync(file));
    s.db.deleteSignal(signal.id);
    s.attachments.deleteForSignal(signal.id);
    assert.equal(fs.existsSync(file), false);
  } finally {
    s.cleanup();
  }
});

test('a model that rejects images gets a clear error and the profile stays on native tools', async () => {
  const s = setup(() => new Response('{"error":{"message":"image_url is not supported by this model"}}', { status: 400 }));
  try {
    const shot = s.attachments.save(PNG, 'x.png');
    const { message } = await s.orch.startGeneralChat('apa ini?', { attachmentIds: [shot.id] });
    assert.match(message.content, /Model `vision-model` menolak gambar/);
    assert.match(message.content, /Settings → LLM Providers/);
    assert.equal(s.db.getProfile(s.prof.id)?.toolMode, 'auto');
  } finally {
    s.cleanup();
  }
});

test('Anthropic and Gemini requests carry images in their own formats', () => {
  const messages = [{ role: 'user' as const, content: 'apa ini?', images: [{ mimeType: 'image/png', dataBase64: 'QUJD' }] }];
  const base = { baseUrl: '', model: 'm', apiKey: 'k', systemPrompt: 's', messages, temperature: 0, maxTokens: 64 };
  const an = JSON.parse(buildAdapterRequest({ ...base, providerType: 'anthropic' }).body);
  assert.deepEqual(an.messages[0].content[0], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } });
  assert.deepEqual(an.messages[0].content[1], { type: 'text', text: 'apa ini?' });
  const ge = JSON.parse(buildAdapterRequest({ ...base, providerType: 'google-gemini' }).body);
  assert.deepEqual(ge.contents[0].parts, [{ text: 'apa ini?' }, { inlineData: { mimeType: 'image/png', data: 'QUJD' } }]);
});
