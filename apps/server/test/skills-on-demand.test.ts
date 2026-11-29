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
import { resetLanguageMemory } from '../src/pipeline/replyLanguage.js';

function sseOf(events: unknown[]): Response {
  const body = events.map((e) => `data: ${JSON.stringify(e)}`).join('\n\n') + '\n\ndata: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}
const toolCall = (name: string, args: unknown, id: string) =>
  sseOf([
    { choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ]);
const textReply = (content: string) => sseOf([{ choices: [{ delta: { content }, finish_reason: 'stop' }] }]);

function setup(replies: Array<() => Response>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-skills-'));
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const bodies: any[] = [];
  const fetchImpl: typeof fetch = async (_u, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return (replies[bodies.length - 1] ?? (() => textReply('ok')))();
  };
  const skillsManager = new SkillsManager({ skillsDir: path.join(dir, 'skills'), db, vault, fetchImpl });
  skillsManager.seedDefaults();
  const orch = new AnalysisOrchestrator({ db, vault, wsHub: new WsHub(), skillsManager, fetchImpl });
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
    skillsManager,
    bodies,
    skillsDir: path.join(dir, 'skills'),
    toolResults: () => bodies.flatMap((b) => b.messages).filter((m: any) => m.role === 'tool').map((m: any) => m.content as string),
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const systemOf = (body: any): string => body.messages.find((m: any) => m.role === 'system')?.content ?? '';

test('chat lists skills by name only and loads the full SKILL.md through use_skill', async () => {
  const s = setup([
    () => toolCall('use_skill', { slug: 'youtube-viral-clipper' }, 'c1'),
    () => textReply('Pakai skill clipper.'),
  ]);
  try {
    const skill = s.skillsManager.getSkill('youtube-viral-clipper')!;
    const { signal } = await s.orch.startGeneralChat('gimana cara cari hook viral?');
    const sys = systemOf(s.bodies[0]);
    assert.match(sys, /## Available Skills\nOnly names and descriptions are listed\. Before doing a task/);
    assert.ok(sys.includes('(`youtube-viral-clipper`)'));
    assert.equal(sys.includes(skill.body.slice(0, 60)), false, 'body is not preloaded in chat');
    assert.ok(s.bodies[0].tools.some((t: any) => t.function.name === 'use_skill'));

    const result = s.toolResults()[0];
    assert.match(result, /<skill slug="youtube-viral-clipper"/);
    assert.ok(result.includes(skill.body.slice(0, 60)));
    assert.equal(s.db.listToolRuns(signal.id).find((r) => r.stepName === 'skill_use')?.status, 'success');
  } finally {
    s.cleanup();
  }
});

test('use_skill lists extra files, loads them, and refuses paths outside the skill folder', async () => {
  const s = setup([
    () => toolCall('use_skill', { slug: 'youtube-viral-clipper' }, 'c1'),
    () => toolCall('use_skill', { slug: 'youtube-viral-clipper', file: 'references/hooks.md' }, 'c2'),
    () => toolCall('use_skill', { slug: 'youtube-viral-clipper', file: '../memecoin-momentum/SKILL.md' }, 'c3'),
    () => textReply('done'),
  ]);
  try {
    const refDir = path.join(s.skillsDir, 'youtube-viral-clipper', 'references');
    fs.mkdirSync(refDir, { recursive: true });
    fs.writeFileSync(path.join(refDir, 'hooks.md'), '# Hook list\n- pertanyaan berani');
    await s.orch.startGeneralChat('pakai skill clipper lengkap');
    const [first, second, third] = s.toolResults().slice(-3);
    assert.match(first, /Other files in this skill .*: references\/hooks\.md/);
    assert.match(second, /<skill_file slug="youtube-viral-clipper" path="references\/hooks\.md">\n# Hook list/);
    assert.match(third, /must stay inside the skill folder/);
  } finally {
    s.cleanup();
  }
});

test('/slug runs the skill: its full instructions go into this turn', async () => {
  const s = setup([() => textReply('Siap, 3 hook.')]);
  try {
    const skill = s.skillsManager.getSkill('youtube-viral-clipper')!;
    const { signal } = await s.orch.startGeneralChat('/youtube-viral-clipper cari 3 hook dari ide ini');
    const sys = systemOf(s.bodies[0]);
    assert.match(sys, /## Skill run by the user: \/youtube-viral-clipper\nThe user typed \/youtube-viral-clipper to run this skill now/);
    assert.ok(sys.includes(skill.body.slice(0, 60)));
    const msgs = s.db.listChatMessages(signal.id);
    assert.equal(msgs[0].content, '/youtube-viral-clipper cari 3 hook dari ide ini');
    assert.equal(msgs.at(-1)?.content, 'Siap, 3 hook.');
    const step = s.db.listToolRuns(signal.id).find((r) => r.stepName === 'skill_use');
    assert.equal(JSON.parse(step!.inputJson!).via, 'slash');
  } finally {
    s.cleanup();
  }
});

test('unknown or disabled /commands answer directly without calling the model; paths are not commands', async () => {
  const s = setup([() => textReply('ffmpeg ada di PATH?')]);
  try {
    // A bare /command has no words to detect; with no earlier language it answers in English.
    resetLanguageMemory();
    const { signal } = await s.orch.startGeneralChat('/tidak-ada-skill');
    assert.equal(s.bodies.length, 0);
    assert.match(s.db.listChatMessages(signal.id).at(-1)!.content, /There is no skill `\/tidak-ada-skill`\. Enabled skills: .*`\/youtube-viral-clipper`/);

    s.skillsManager.setEnabled('memecoin-momentum', false);
    await s.orch.sendFollowUpChat(signal.id, '/memecoin-momentum');
    assert.equal(s.bodies.length, 0);
    assert.match(s.db.listChatMessages(signal.id).at(-1)!.content, /is disabled\. Enable it in \*\*Settings → Skills\*\*/);

    await s.orch.sendFollowUpChat(signal.id, '/usr/bin/ffmpeg kenapa error?');
    assert.equal(s.bodies.length, 1);
  } finally {
    s.cleanup();
  }
});

test('use_skill refuses disabled skills', async () => {
  const s = setup([() => toolCall('use_skill', { slug: 'memecoin-momentum' }, 'c1'), () => textReply('ok')]);
  try {
    s.skillsManager.setEnabled('memecoin-momentum', false);
    await s.orch.startGeneralChat('analisa momentum');
    assert.match(s.toolResults()[0], /installed but disabled/);
  } finally {
    s.cleanup();
  }
});
