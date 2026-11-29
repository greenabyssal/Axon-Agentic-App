import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppDatabase } from '../src/storage/db.js';
import { SecretVault } from '../src/storage/vault.js';
import { WsHub } from '../src/ws/hub.js';
import { buildApp } from '../src/app.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentapp-routes-'));
}

test('GET /api/health returns ok', async () => {
  const dir = makeTempDir();
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const wsHub = new WsHub();
  const app = await buildApp({ security: false, db, vault, wsHub });

  try {
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { ok: true });
  } finally {
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('LLM profile routes store key in vault and never expose raw apiKey', async () => {
  const dir = makeTempDir();
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const wsHub = new WsHub();
  const app = await buildApp({ security: false, db, vault, wsHub });

  try {
    const rawKey = 'sk-test-secret-12345678';
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/llm-profiles',
      payload: {
        name: 'Primary OpenRouter',
        providerType: 'openai-compatible',
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'deepseek/deepseek-chat',
        apiKey: rawKey,
        isActive: true,
      },
    });
    assert.equal(createRes.statusCode, 201);
    assert.equal(createRes.body.includes(rawKey), false);
    const created = createRes.json();
    assert.equal(created.hasApiKey, true);
    assert.equal(created.apiKeyPreview, 'sk-t••••5678');
    assert.equal(vault.getLlmKey(created.id), rawKey);

    const listRes = await app.inject({ method: 'GET', url: '/api/llm-profiles' });
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.body.includes(rawKey), false);
    const profiles = listRes.json();
    assert.equal(profiles.length, 1);
    assert.equal(profiles[0].apiKeyPreview, 'sk-t••••5678');

    // Updating without apiKey keeps existing secret
    const updateRes = await app.inject({
      method: 'PUT',
      url: `/api/llm-profiles/${created.id}`,
      payload: {
        name: 'Renamed OpenRouter',
        providerType: 'openai-compatible',
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'deepseek/deepseek-chat',
        isActive: true,
      },
    });
    assert.equal(updateRes.statusCode, 200);
    assert.equal(vault.getLlmKey(created.id), rawKey);
    assert.equal(updateRes.json().name, 'Renamed OpenRouter');
    assert.equal(updateRes.json().hasApiKey, true);

    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/llm-profiles/${created.id}`,
    });
    assert.equal(delRes.statusCode, 200);
    assert.equal(vault.getLlmKey(created.id), undefined);
  } finally {
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Filter routes read and persist filter thresholds', async () => {
  const dir = makeTempDir();
  const db = new AppDatabase(path.join(dir, 'agentapp.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const wsHub = new WsHub();
  const app = await buildApp({ security: false, db, vault, wsHub });

  try {
    const putRes = await app.inject({
      method: 'PUT',
      url: '/api/filters',
      payload: {
        autoAnalyze: false,
        dedupeMinutes: 30,
        minLiquidityUsd: 15000,
        minVolume24hUsd: 50000,
        maxPairAgeHours: 72,
      },
    });
    assert.equal(putRes.statusCode, 200);
    assert.equal(putRes.json().autoAnalyze, false);
    assert.equal(putRes.json().minLiquidityUsd, 15000);

    const getRes = await app.inject({ method: 'GET', url: '/api/filters' });
    assert.equal(getRes.statusCode, 200);
    assert.equal(getRes.json().dedupeMinutes, 30);
    assert.equal(getRes.json().maxPairAgeHours, 72);
  } finally {
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
