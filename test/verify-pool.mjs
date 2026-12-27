import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const BRIDGE_PORT = 29433;
const ADMIN_PORT = 29434;
const MOCK_PORT = 29435;

const LEGACY_KEY = 'sk-legacy-key-000000';
const LEGACY_TOKEN = 'ai4s-legacy-token-000000';
const ADMIN_TOKEN = 'adm-pool-test-token-123456';
const KEY_A = 'sk-pool-key-aaaa1111';
const KEY_B = 'sk-pool-key-bbbb2222';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfut-pool-test-'));
const tmpEnv = path.join(tmpDir, '.env');
const tmpCookie = path.join(tmpDir, '.webvpn_cookie');
const tmpPool = path.join(tmpDir, '.pool.json');

fs.writeFileSync(tmpCookie, '', 'utf8');
fs.writeFileSync(
  tmpEnv,
  [
    'BRIDGE_HOST=127.0.0.1',
    `BRIDGE_PORT=${BRIDGE_PORT}`,
    'ADMIN_HOST=127.0.0.1',
    `ADMIN_PORT=${ADMIN_PORT}`,
    `ADMIN_TOKEN=${ADMIN_TOKEN}`,
    `UPSTREAM_BASE_URL=http://127.0.0.1:${MOCK_PORT}`,
    `AI4S_API_KEY=${LEGACY_KEY}`,
    `BRIDGE_TOKEN=${LEGACY_TOKEN}`,
    `WEBVPN_COOKIE_FILE=${tmpCookie}`,
    `POOL_FILE=${tmpPool}`,
    'WEBVPN_KEEPALIVE_MINUTES=0',
    'UPSTREAM_TIMEOUT_MS=5000',
    '',
  ].join('\n'),
  'utf8'
);

const keyBehavior = new Map(); // apiKey -> status code (default 200)
const seenAuthHeaders = [];

const mockServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const auth = req.headers.authorization || '';
    const bearer = auth.replace(/^Bearer\s+/i, '').trim();
    seenAuthHeaders.push(bearer);

    const status = keyBehavior.get(bearer) || 200;
    if (status !== 200) {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: `mock error ${status}` } }));
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-pool',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: `ok via ${bearer.slice(-4)}` } }],
      })
    );
  });
});

function httpReq({ port, method = 'GET', path: reqPath, headers = {}, body = null }) {
  const reqHeaders = { ...headers };
  if (port === ADMIN_PORT && !('X-Admin-Token' in reqHeaders) && !('x-admin-token' in reqHeaders)) {
    reqHeaders['X-Admin-Token'] = ADMIN_TOKEN;
  }
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, method, path: reqPath, headers: reqHeaders, timeout: 10000 },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // ignore
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function waitForReady() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const r = await httpReq({ port: BRIDGE_PORT, path: '/health' });
      if (r.status === 200) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Bridge did not become ready in time');
}

let bridgeProc = null;

try {
  await new Promise((resolve) => mockServer.listen(MOCK_PORT, '127.0.0.1', resolve));

  bridgeProc = spawn(process.execPath, ['bridge.mjs'], {
    cwd: rootDir,
    env: { ...process.env, ENV_FILE: tmpEnv, POOL_FILE: tmpPool, NO_OPEN_BROWSER: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  await waitForReady();

  // 1. Empty pool falls back to legacy .env key and token
  {
    const r = await httpReq({
      port: BRIDGE_PORT,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${LEGACY_TOKEN}`,
      },
      body: JSON.stringify({ model: 'Qwen3.8-Flash', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r.status, 200);
    assert.equal(seenAuthHeaders.at(-1), LEGACY_KEY);
    console.log('[PASS] 1. Empty pool falls back to legacy .env key and token');
  }

  // 2. Add 2 keys and 2 independent clients via admin API
  let keyAId = '';
  let keyBId = '';
  let aliceToken = '';
  let bobId = '';
  let bobToken = '';
  {
    const r1 = await httpReq({
      port: ADMIN_PORT,
      method: 'POST',
      path: '/api/pool/keys',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '张三', apiKey: KEY_A }),
    });
    assert.equal(r1.status, 200);
    const r2 = await httpReq({
      port: ADMIN_PORT,
      method: 'POST',
      path: '/api/pool/keys',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '李四', apiKey: KEY_B }),
    });
    assert.equal(r2.status, 200);
    keyAId = r2.json.pool.keys[0].id;
    keyBId = r2.json.pool.keys[1].id;
    assert.ok(!JSON.stringify(r2.json).includes(KEY_A));
    assert.ok(!JSON.stringify(r2.json).includes(KEY_B));

    const c1 = await httpReq({
      port: ADMIN_PORT,
      method: 'POST',
      path: '/api/pool/clients',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Alice' }),
    });
    assert.equal(c1.status, 200);
    aliceToken = c1.json.token;
    assert.ok(aliceToken.startsWith('br_'));

    const c2 = await httpReq({
      port: ADMIN_PORT,
      method: 'POST',
      path: '/api/pool/clients',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Bob' }),
    });
    assert.equal(c2.status, 200);
    bobToken = c2.json.token;
    bobId = c2.json.pool.clients[1].id;
    console.log('[PASS] 2. Added 2 keys and 2 independent clients via admin API (secrets masked)');
  }

  // 3. Round-robin alternates between KEY_A and KEY_B
  {
    seenAuthHeaders.length = 0;
    for (let i = 0; i < 4; i += 1) {
      const tok = i % 2 === 0 ? aliceToken : bobToken;
      const r = await httpReq({
        port: BRIDGE_PORT,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tok}`,
        },
        body: JSON.stringify({ model: 'Qwen3.8-Flash', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(r.status, 200);
    }
    assert.deepEqual(seenAuthHeaders, [KEY_A, KEY_B, KEY_A, KEY_B]);
    console.log('[PASS] 3. Round-robin alternates evenly between KEY_A and KEY_B');
  }

  // 4. Disabled client token returns 401
  {
    const tog = await httpReq({
      port: ADMIN_PORT,
      method: 'POST',
      path: '/api/pool/clients/toggle',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: bobId, enabled: false }),
    });
    assert.equal(tog.status, 200);

    const r = await httpReq({
      port: BRIDGE_PORT,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bobToken}`,
      },
      body: JSON.stringify({ model: 'Qwen3.8-Flash', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r.status, 401);
    console.log('[PASS] 4. Disabled client token rejected with 401');
  }

  // 5. 429 on KEY_A transparently fails over to KEY_B and puts KEY_A in cooldown
  {
    seenAuthHeaders.length = 0;
    keyBehavior.set(KEY_A, 429);
    const r = await httpReq({
      port: BRIDGE_PORT,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${aliceToken}`,
      },
      body: JSON.stringify({ model: 'Qwen3.8-Flash', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r.status, 200);
    assert.deepEqual(seenAuthHeaders, [KEY_A, KEY_B]);

    const poolRes = await httpReq({ port: ADMIN_PORT, path: '/api/pool' });
    const kA = poolRes.json.keys.find((k) => k.id === keyAId);
    assert.equal(kA.status, 'cooldown');
    assert.ok(kA.cooldownRemainingSec > 0);
    console.log('[PASS] 5. 429 on KEY_A transparently failed over to KEY_B and marked KEY_A cooldown');
  }

  // 6. Reset KEY_A, then 401 marks it invalid and skips it on next request
  {
    const resetRes = await httpReq({
      port: ADMIN_PORT,
      method: 'POST',
      path: '/api/pool/keys/reset',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: keyAId }),
    });
    assert.equal(resetRes.status, 200);

    // Switch to failover so KEY_A is tried first
    await httpReq({
      port: ADMIN_PORT,
      method: 'POST',
      path: '/api/pool/strategy',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ strategy: 'failover' }),
    });

    keyBehavior.set(KEY_A, 401);
    seenAuthHeaders.length = 0;
    const r1 = await httpReq({
      port: BRIDGE_PORT,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${aliceToken}`,
      },
      body: JSON.stringify({ model: 'Qwen3.8-Flash', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r1.status, 200);
    assert.deepEqual(seenAuthHeaders, [KEY_A, KEY_B]);

    const poolRes = await httpReq({ port: ADMIN_PORT, path: '/api/pool' });
    const kA = poolRes.json.keys.find((k) => k.id === keyAId);
    assert.equal(kA.status, 'invalid');

    // Subsequent request skips invalid KEY_A directly
    seenAuthHeaders.length = 0;
    const r2 = await httpReq({
      port: BRIDGE_PORT,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${aliceToken}`,
      },
      body: JSON.stringify({ model: 'Qwen3.8-Flash', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r2.status, 200);
    assert.deepEqual(seenAuthHeaders, [KEY_B]);
    console.log('[PASS] 6. 401 marks KEY_A invalid and skips it on subsequent requests');
  }

  // 7. Logs and per-client stats check
  {
    const logsRes = await httpReq({ port: ADMIN_PORT, path: '/api/logs' });
    const logsText = JSON.stringify(logsRes.json.logs);
    assert.ok(!logsText.includes(KEY_A));
    assert.ok(!logsText.includes(KEY_B));
    assert.ok(!logsText.includes(aliceToken));
    const latest = logsRes.json.logs[0];
    assert.equal(latest.clientName, 'Alice');
    assert.equal(latest.keyName, '李四');

    const poolRes = await httpReq({ port: ADMIN_PORT, path: '/api/pool' });
    const alice = poolRes.json.clients.find((c) => c.name === 'Alice');
    assert.equal(alice.requestCount, 5);
    assert.equal(alice.successCount, 5);
    console.log('[PASS] 7. Per-client stats and sanitized logs (clientName + keyName) verified');
  }
} finally {
  if (bridgeProc) bridgeProc.kill('SIGTERM');
  mockServer.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
