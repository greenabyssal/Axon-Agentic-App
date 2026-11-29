import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { AppDatabase } from '../src/storage/db.js';
import { SecretVault } from '../src/storage/vault.js';
import { WsHub } from '../src/ws/hub.js';
import { buildApp } from '../src/app.js';
import {
  API_TOKEN_HEADER,
  isAllowedHostHeader,
  isAllowedOrigin,
  parseAllowedHostnamesEnv,
  tokensMatch,
} from '../src/security.js';

const TOKEN = 'a'.repeat(64);
const LOCAL = { host: '127.0.0.1:3456' };

async function setup(extraAllowedHostnames?: string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-sec-'));
  const db = new AppDatabase(path.join(dir, 'test.db'));
  db.migrate();
  const vault = new SecretVault(dir);
  const app = await buildApp({
    db,
    vault,
    wsHub: new WsHub(),
    security: { apiToken: TOKEN, extraAllowedHostnames },
  });
  const cleanup = async () => {
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { app, cleanup };
}

test('host/origin helpers accept local names only', () => {
  const allowed = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
  assert.equal(isAllowedHostHeader('127.0.0.1:3456', allowed), true);
  assert.equal(isAllowedHostHeader('localhost', allowed), true);
  assert.equal(isAllowedHostHeader('[::1]:3456', allowed), true);
  assert.equal(isAllowedHostHeader('evil.com:3456', allowed), false);
  assert.equal(isAllowedHostHeader('127.0.0.1.evil.com', allowed), false);
  assert.equal(isAllowedHostHeader(undefined, allowed), false);

  assert.equal(isAllowedOrigin(undefined, allowed), true);
  assert.equal(isAllowedOrigin('http://localhost:5173', allowed), true);
  assert.equal(isAllowedOrigin('https://evil.com', allowed), false);
  assert.equal(isAllowedOrigin('null', allowed), false);
  assert.equal(isAllowedOrigin('file://', allowed), false);

  assert.equal(tokensMatch(TOKEN, TOKEN), true);
  assert.equal(tokensMatch(TOKEN, 'b'.repeat(64)), false);
  assert.equal(tokensMatch(TOKEN, 'short'), false);
  assert.equal(tokensMatch(TOKEN, undefined), false);

  assert.deepEqual(parseAllowedHostnamesEnv(' MyPC.local , ,lan-box '), ['mypc.local', 'lan-box']);
});

test('rejects DNS-rebinding hosts and foreign origins before any route runs', async () => {
  const { app, cleanup } = await setup();
  try {
    const rebound = await app.inject({
      method: 'GET',
      url: '/api/session-token',
      headers: { host: 'attacker.example:3456' },
    });
    assert.equal(rebound.statusCode, 403);

    const foreign = await app.inject({
      method: 'POST',
      url: '/api/actions/some-id/approve',
      headers: { ...LOCAL, origin: 'https://evil.example', [API_TOKEN_HEADER]: TOKEN },
    });
    assert.equal(foreign.statusCode, 403);

    const nullOrigin = await app.inject({
      method: 'GET',
      url: '/api/llm-profiles',
      headers: { ...LOCAL, origin: 'null' },
    });
    assert.equal(nullOrigin.statusCode, 403);

    const wsForeign = await app.inject({
      method: 'GET',
      url: `/ws?token=${TOKEN}`,
      headers: { ...LOCAL, origin: 'https://evil.example' },
    });
    assert.equal(wsForeign.statusCode, 403);
  } finally {
    await cleanup();
  }
});

test('mutating API calls and /ws require the session token; reads do not', async () => {
  const { app, cleanup } = await setup();
  try {
    const tokenRes = await app.inject({ method: 'GET', url: '/api/session-token', headers: LOCAL });
    assert.equal(tokenRes.statusCode, 200);
    assert.equal(tokenRes.json().token, TOKEN);
    assert.equal(tokenRes.headers['access-control-allow-origin'], undefined);

    const read = await app.inject({ method: 'GET', url: '/api/llm-profiles', headers: LOCAL });
    assert.equal(read.statusCode, 200);

    // Body-less POST is exactly what a cross-site page can send without a CORS preflight
    const noToken = await app.inject({
      method: 'POST',
      url: '/api/actions/some-id/approve',
      headers: LOCAL,
    });
    assert.equal(noToken.statusCode, 401);

    const wrongToken = await app.inject({
      method: 'DELETE',
      url: '/api/llm-profiles/some-id',
      headers: { ...LOCAL, [API_TOKEN_HEADER]: 'b'.repeat(64) },
    });
    assert.equal(wrongToken.statusCode, 401);

    const createTool = await app.inject({
      method: 'POST',
      url: '/api/tools',
      headers: LOCAL,
      payload: { name: 'calc', runner: 'executable', executablePath: 'calc.exe' },
    });
    assert.equal(createTool.statusCode, 401);

    // Same request from the Vite dev proxy origin with a valid token reaches the route
    const withToken = await app.inject({
      method: 'DELETE',
      url: '/api/llm-profiles/some-id',
      headers: { ...LOCAL, origin: 'http://localhost:5173', [API_TOKEN_HEADER]: TOKEN },
    });
    assert.equal(withToken.statusCode, 404);

    const wsNoToken = await app.inject({ method: 'GET', url: '/ws', headers: LOCAL });
    assert.equal(wsNoToken.statusCode, 401);
  } finally {
    await cleanup();
  }
});

test('extra allowed hostnames can be opted into', async () => {
  const { app, cleanup } = await setup(['mypc.local']);
  try {
    const res = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { host: 'mypc.local:3456', origin: 'http://mypc.local:3456' },
    });
    assert.equal(res.statusCode, 200);
  } finally {
    await cleanup();
  }
});

test('real WebSocket upgrade succeeds only with the token', async () => {
  const { app, cleanup } = await setup();
  try {
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as AddressInfo;

    const tryConnect = (url: string) =>
      new Promise<'open' | 'error'>((resolve) => {
        const ws = new WebSocket(url);
        let opened = false;
        ws.onopen = () => {
          opened = true;
          ws.close();
        };
        // Resolve on close so no socket is left open when the server shuts down
        ws.onclose = () => resolve(opened ? 'open' : 'error');
      });

    assert.equal(await tryConnect(`ws://127.0.0.1:${port}/ws`), 'error');
    assert.equal(await tryConnect(`ws://127.0.0.1:${port}/ws?token=${'b'.repeat(64)}`), 'error');
    assert.equal(await tryConnect(`ws://127.0.0.1:${port}/ws?token=${TOKEN}`), 'open');
  } finally {
    await cleanup();
  }
});
