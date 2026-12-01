import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppDatabase } from '../src/storage/db.js';
import { SecretVault } from '../src/storage/vault.js';
import { WsHub } from '../src/ws/hub.js';
import { SkillsManager } from '../src/skills/manager.js';
import { buildApp } from '../src/app.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentapp-skills-'));
}

test('SkillsManager seeds starter skills, rejects traversal slugs, and builds active system prompt', () => {
  const dir = makeTempDir();
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);

  try {
    const manager = new SkillsManager({
      skillsDir: path.join(dir, 'skills'),
      db,
      vault,
    });
    manager.seedDefaults();

    const initial = manager.listSkills();
    assert.equal(initial.length, 5);
    assert.ok(initial.some((s) => s.slug === 'memecoin-momentum'));
    assert.ok(initial.some((s) => s.slug === 'rug-risk-checklist'));
    assert.ok(initial.some((s) => s.slug === 'youtube-viral-clipper'));
    assert.ok(initial.some((s) => s.slug === 'bgm-sfx-generator'));
    assert.ok(initial.some((s) => s.slug === 'short-form-editor'));

    assert.throws(() =>
      manager.saveSkill({
        slug: '../evil',
        rawMarkdown: '---\nname: Evil\ndescription: Bad\n---\nBody',
        source: 'local',
      })
    );

    manager.setEnabled('memecoin-momentum', false);
    const prompt = manager.buildSystemPrompt('Base prompt');
    assert.ok(prompt.includes('Base prompt'));
    assert.ok(prompt.includes('## Active Skills'));
    assert.equal(prompt.includes('Memecoin Momentum'), false);
    assert.ok(prompt.includes('Rug Risk Checklist'));
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SkillsManager importFromUrl rejects non-HTTPS and >100KB responses', async () => {
  const dir = makeTempDir();
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);

  try {
    const manager = new SkillsManager({
      skillsDir: path.join(dir, 'skills'),
      db,
      vault,
    });

    await assert.rejects(() =>
      manager.importFromUrl('http://example.com/SKILL.md')
    );

    const oversized = 'a'.repeat(101 * 1024);
    await assert.rejects(() =>
      manager.importFromUrl('https://example.com/SKILL.md', async () => new Response(oversized, { status: 200 }))
    );

    const validMd = `---
name: whale-flow
description: Track large buy pressure
---

Check 1h buys vs sells.`;
    const saved = await manager.importFromUrl(
      'https://raw.githubusercontent.com/org/repo/main/whale-flow/SKILL.md',
      async () => new Response(validMd, { status: 200, headers: { 'content-type': 'text/plain' } })
    );
    assert.equal(saved.slug, 'whale-flow');
    assert.equal(saved.source, 'imported');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Skills REST routes support CRUD, toggle, URL import, and AI draft preview', async () => {
  const dir = makeTempDir();
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const wsHub = new WsHub();
  const skillsManager = new SkillsManager({
    skillsDir: path.join(dir, 'skills'),
    db,
    vault,
    fetchImpl: async () =>
      new Response(
        'data: {"choices":[{"delta":{"content":"---\\nname: sniper-guard\\ndescription: Guard fresh launches\\n---\\n\\nCheck LP lock."}}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } }
      ),
  });
  skillsManager.seedDefaults();

  const app = await buildApp({ security: false, db, vault, wsHub, skillsManager });
  try {
    const p = db.createProfile({
      name: 'Active',
      providerType: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      systemPrompt: 'Base',
      temperature: 0.2,
      maxTokens: 1000,
      isActive: true,
    });
    vault.setLlmKey(p.id, 'sk-test');

    const draftRes = await app.inject({
      method: 'POST',
      url: '/api/skills/draft',
      payload: { prompt: 'Check fresh launch LP lock and sniper risk' },
    });
    assert.equal(draftRes.statusCode, 200);
    const draft = draftRes.json();
    assert.ok(draft.rawMarkdown.includes('sniper-guard'));

    // Draft is NOT auto-saved until POST /api/skills
    const listBefore = await app.inject({ method: 'GET', url: '/api/skills' });
    assert.equal(listBefore.json().length, 5);

    const saveRes = await app.inject({
      method: 'POST',
      url: '/api/skills',
      payload: {
        slug: 'sniper-guard',
        rawMarkdown: draft.rawMarkdown,
        source: 'ai_drafted',
      },
    });
    assert.equal(saveRes.statusCode, 201);

    const toggleRes = await app.inject({
      method: 'PATCH',
      url: '/api/skills/sniper-guard',
      payload: { enabled: false },
    });
    assert.equal(toggleRes.statusCode, 200);
    assert.equal(toggleRes.json().enabled, false);

    // Missing YAML frontmatter must fail with 400 on POST /api/skills and import-url
    const noFmRes = await app.inject({
      method: 'POST',
      url: '/api/skills',
      payload: {
        slug: 'plain-text',
        rawMarkdown: 'Just plain markdown without frontmatter',
      },
    });
    assert.equal(noFmRes.statusCode, 400);
  } finally {
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SkillsManager importFromUrl rejects missing frontmatter, non-HTTPS redirects, and streaming >100KB', async () => {
  const dir = makeTempDir();
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);

  try {
    const manager = new SkillsManager({
      skillsDir: path.join(dir, 'skills'),
      db,
      vault,
    });

    // Reject missing frontmatter
    await assert.rejects(
      () =>
        manager.importFromUrl(
          'https://example.com/no-fm.md',
          async () => new Response('# Heading\nNo frontmatter', { status: 200 })
        ),
      /frontmatter/i
    );

    // Reject redirect to non-HTTPS URL
    await assert.rejects(
      () =>
        manager.importFromUrl('https://example.com/redirect.md', async () =>
          new Response('', {
            status: 302,
            headers: { location: 'http://127.0.0.1:8080/secret' },
          })
        ),
      /HTTPS/i
    );

    // Abort oversized streaming body >100KB
    const bigStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new Uint8Array(40 * 1024).fill(97);
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    });
    await assert.rejects(
      () =>
        manager.importFromUrl(
          'https://example.com/huge.md',
          async () => new Response(bigStream, { status: 200 })
        ),
      /100KB/i
    );
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
