import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const BRIDGE_PORT = 29533;
const ADMIN_PORT = 29534;
const MOCK_PORT = 29535;

const API_KEY = 'sk-quota-test-key-123456';
const BRIDGE_TOKEN = 'ai4s-quota-test-token-123456';
const ADMIN_TOKEN = 'adm-quota-test-token-123456';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfut-quota-test-'));
const tmpEnv = path.join(tmpDir, '.env');
const tmpCookie = path.join(tmpDir, '.webvpn_cookie');
const tmpPool = path.join(tmpDir, '.pool.json');
const tmpQuota = path.join(tmpDir, '.quota.json');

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
    `AI4S_API_KEY=${API_KEY}`,
    `BRIDGE_TOKEN=${BRIDGE_TOKEN}`,
    `WEBVPN_COOKIE_FILE=${tmpCookie}`,
    `POOL_FILE=${tmpPool}`,
    `QUOTA_FILE=${tmpQuota}`,
    'WEBVPN_KEEPALIVE_MINUTES=0',
    'UPSTREAM_TIMEOUT_MS=5000',
    '',
  ].join('\n'),
  'utf8'
);

const KEY_A = 'sk-pool-quota-aaaa1111';
const KEY_B = 'sk-pool-quota-bbbb2222';
const keyBalanceMap = new Map([
  [API_KEY, 12.5],
  [KEY_A, 0.5],
  [KEY_B, 10.0],
]);
let mockChatCalls = 0;
const seenChatKeys = [];
let mockChatDelayMs = 0;
let mockChatStatus = 200;
let mockChatStreamMode = false;

const mockServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const auth = req.headers.authorization || '';
    const bearer = auth.replace(/^Bearer\s+/i, '').trim();

    if (reqUrl.pathname === '/api/user/balance') {
      const bal = keyBalanceMap.has(bearer) ? keyBalanceMap.get(bearer) : 12.5;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: { remaining: bal } }));
    }

    if (reqUrl.pathname === '/v1/chat/completions') {
      mockChatCalls += 1;
      seenChatKeys.push(bearer);

      if (mockChatStatus !== 200) {
        res.writeHead(mockChatStatus, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: `mock error ${mockChatStatus}` } }));
      }

      if (mockChatStreamMode) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        if (typeof res.flushHeaders === 'function') res.flushHeaders();
        let sent = 0;
        const timer = setInterval(() => {
          if (res.writableEnded || res.destroyed) {
            clearInterval(timer);
            return;
          }
          sent += 1;
          res.write(`data: ${JSON.stringify({ id: 'chatcmpl-sse', choices: [{ index: 0, delta: { content: '你'.repeat(5) } }] })}\n\n`);
          if (sent >= 20) {
            clearInterval(timer);
            res.write('data: [DONE]\n\n');
            res.end();
          }
        }, 60);
        res.on('close', () => {
          if (!res.writableEnded) clearInterval(timer);
        });
        return;
      }

      const sendOk = () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-quota',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 20,
              total_tokens: 30,
            },
          })
        );
      };
      if (mockChatDelayMs > 0) {
        return setTimeout(sendOk, mockChatDelayMs);
      }
      return sendOk();
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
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
    env: { ...process.env, ENV_FILE: tmpEnv, POOL_FILE: tmpPool, QUOTA_FILE: tmpQuota, NO_OPEN_BROWSER: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  await waitForReady();

  // 1. 启用额度保护并配置上游余额接口（余额 12.5 > 阈值 1.0）
  const cfgRes = await httpReq({
    port: ADMIN_PORT,
    method: 'POST',
    path: '/api/quota/config',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      enabled: true,
      action: 'circuit_break',
      balanceUrl: '/api/user/balance',
      balanceMethod: 'GET',
      balanceJsonPath: '',
      minRemainingBalance: 1.0,
      pollIntervalSec: 0,
      maxDailyTokens: 50,
      maxTotalTokens: 0,
    }),
  });
  assert.equal(cfgRes.status, 200);
  assert.equal(cfgRes.json.ok, true);

  // 2. 手动查询余额（12.5），未触发熔断
  const check1 = await httpReq({
    port: ADMIN_PORT,
    method: 'POST',
    path: '/api/quota/check',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(check1.status, 200);
  assert.equal(check1.json.ok, true);
  assert.equal(check1.json.balance, 12.5);
  assert.equal(check1.json.quota.runtime.tripped, false);

  // 3. 发起第1次对话请求：正常 200，且回写 30 tokens
  const chat1 = await httpReq({
    port: BRIDGE_PORT,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${BRIDGE_TOKEN}`,
    },
    body: JSON.stringify({ model: 'Qwen3.8-Flash', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(chat1.status, 200);
  assert.equal(mockChatCalls, 1);

  const qAfterChat1 = await httpReq({ port: ADMIN_PORT, path: '/api/quota' });
  assert.equal(qAfterChat1.json.runtime.dailyTokens, 30);
  assert.equal(qAfterChat1.json.runtime.tripped, false);

  // 4. 模拟上游余额降到 0.5（<= 阈值 1.0），触发熔断
  keyBalanceMap.set(API_KEY, 0.5);
  const check2 = await httpReq({
    port: ADMIN_PORT,
    method: 'POST',
    path: '/api/quota/check',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(check2.status, 200);
  assert.equal(check2.json.quota.runtime.tripped, true);

  // 5. 熔断后发请求应直接返回 429，且上游 mockChatCalls 保持为 1（绝不请求上游）
  const chatBlocked = await httpReq({
    port: BRIDGE_PORT,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${BRIDGE_TOKEN}`,
    },
    body: JSON.stringify({ model: 'Qwen3.8-Flash', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(chatBlocked.status, 429);
  assert.equal(chatBlocked.json.error.type, 'quota_exceeded');
  assert.equal(mockChatCalls, 1);

  // 6. 恢复余额并解除熔断，再测试本地每日 Token 上限 (50) 触发熔断
  keyBalanceMap.set(API_KEY, 20);
  const resetRes = await httpReq({
    port: ADMIN_PORT,
    method: 'POST',
    path: '/api/quota/reset',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ untrip: true }),
  });
  assert.equal(resetRes.status, 200);
  assert.equal(resetRes.json.quota.runtime.tripped, false);
  assert.equal(resetRes.json.quota.runtime.dailyTokens, 0);

  // 发 2 次请求（每次 30 tokens，第 2 次后累计 60 >= 50 触发熔断）
  const chat2 = await httpReq({
    port: BRIDGE_PORT,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${BRIDGE_TOKEN}`,
    },
    body: JSON.stringify({ model: 'Qwen3.8-Flash', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(chat2.status, 200);

  const chat3 = await httpReq({
    port: BRIDGE_PORT,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${BRIDGE_TOKEN}`,
    },
    body: JSON.stringify({ model: 'Qwen3.8-Flash', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(chat3.status, 200);
  assert.equal(mockChatCalls, 3);

  // 第 4 次应因本地 dailyTokens (60 >= 50) 已触发熔断而被 429 拦截
  const chat4 = await httpReq({
    port: BRIDGE_PORT,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${BRIDGE_TOKEN}`,
    },
    body: JSON.stringify({ model: 'Qwen3.8-Flash', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(chat4.status, 429);
  assert.equal(mockChatCalls, 3);

  // 7. 多人轮询池独立额度熔断：添加 Key A (余额0.5 <= 1.0) 与 Key B (余额10.0 > 1.0)
  await httpReq({
    port: ADMIN_PORT,
    method: 'POST',
    path: '/api/quota/config',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ maxDailyTokens: 0 }),
  });
  await httpReq({
    port: ADMIN_PORT,
    method: 'POST',
    path: '/api/quota/reset',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ untrip: true }),
  });

  const addA = await httpReq({
    port: ADMIN_PORT,
    method: 'POST',
    path: '/api/pool/keys',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '成员A', apiKey: KEY_A }),
  });
  assert.equal(addA.status, 200);
  const addB = await httpReq({
    port: ADMIN_PORT,
    method: 'POST',
    path: '/api/pool/keys',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '成员B', apiKey: KEY_B }),
  });
  assert.equal(addB.status, 200);

  const keyAId = addB.json.pool.keys.find((k) => k.name === '成员A').id;
  const keyBId = addB.json.pool.keys.find((k) => k.name === '成员B').id;

  const poolCheck1 = await httpReq({
    port: ADMIN_PORT,
    method: 'POST',
    path: '/api/quota/check',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(poolCheck1.status, 200);
  assert.equal(poolCheck1.json.quota.runtime.tripped, false);
  assert.equal(poolCheck1.json.quota.runtime.keyStates[keyAId].tripped, true);
  assert.equal(poolCheck1.json.quota.runtime.keyStates[keyBId].tripped, false);

  // 连续发 2 次请求，应全部只走成员B（自动跳过已熔断的成员A）
  seenChatKeys.length = 0;
  for (let i = 0; i < 2; i += 1) {
    const r = await httpReq({
      port: BRIDGE_PORT,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${BRIDGE_TOKEN}`,
      },
      body: JSON.stringify({ model: 'Qwen3.8-Flash', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r.status, 200);
  }
  assert.deepEqual(seenChatKeys, [KEY_B, KEY_B]);

  // 8. 成员B 余额也降到 0.2 <= 1.0，再次查询后池内全部熔断，后续请求返回 429
  keyBalanceMap.set(KEY_B, 0.2);
  const poolCheck2 = await httpReq({
    port: ADMIN_PORT,
    method: 'POST',
    path: '/api/quota/check',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(poolCheck2.status, 200);
  assert.equal(poolCheck2.json.quota.runtime.keyStates[keyBId].tripped, true);
  assert.equal(poolCheck2.json.quota.runtime.tripped, true);

  const callsBeforeAllTripped = mockChatCalls;
  const blockedAll = await httpReq({
    port: BRIDGE_PORT,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${BRIDGE_TOKEN}`,
    },
    body: JSON.stringify({ model: 'Qwen3.8-Flash', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(blockedAll.status, 429);
  assert.equal(mockChatCalls, callsBeforeAllTripped);

  // 9. 并发突发（显式 max_tokens=40，maxDailyTokens=100）：仅放行 2 个，其余 3 个立即 429
  keyBalanceMap.set(KEY_A, 20);
  keyBalanceMap.set(KEY_B, 20);
  await httpReq({
    port: ADMIN_PORT,
    method: 'POST',
    path: '/api/quota/config',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ maxDailyTokens: 100, maxTotalTokens: 0 }),
  });
  await httpReq({
    port: ADMIN_PORT,
    method: 'POST',
    path: '/api/quota/reset',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ untrip: true }),
  });

  mockChatStatus = 200;
  mockChatStreamMode = false;
  mockChatDelayMs = 200;
  const callsBeforeS9 = mockChatCalls;
  const burst9 = await Promise.all(
    Array.from({ length: 5 }, () =>
      httpReq({
        port: BRIDGE_PORT,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${BRIDGE_TOKEN}`,
        },
        body: JSON.stringify({
          model: 'Qwen3.8-Flash',
          messages: [{ role: 'user', content: 'hi' }],
          max_tokens: 40,
        }),
      })
    )
  );
  mockChatDelayMs = 0;
  assert.equal(burst9.filter((r) => r.status === 200).length, 2);
  assert.equal(burst9.filter((r) => r.status === 429).length, 3);
  assert.equal(mockChatCalls - callsBeforeS9, 2);
  const qAfterS9 = await httpReq({ port: ADMIN_PORT, path: '/api/quota' });
  assert.equal(qAfterS9.json.runtime.reservedTokens, 0);
  assert.equal(qAfterS9.json.runtime.inFlightCount, 0);

  // 10. 并发突发（未指定 max_tokens，小预算 maxDailyTokens=50）：仅放行 1 个，其余 4 个 429
  await httpReq({
    port: ADMIN_PORT,
    method: 'POST',
    path: '/api/quota/config',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ maxDailyTokens: 50, maxTotalTokens: 0 }),
  });
  await httpReq({
    port: ADMIN_PORT,
    method: 'POST',
    path: '/api/quota/reset',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ untrip: true }),
  });

  mockChatDelayMs = 200;
  const callsBeforeS10 = mockChatCalls;
  const burst10 = await Promise.all(
    Array.from({ length: 5 }, () =>
      httpReq({
        port: BRIDGE_PORT,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${BRIDGE_TOKEN}`,
        },
        body: JSON.stringify({
          model: 'Qwen3.8-Flash',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      })
    )
  );
  mockChatDelayMs = 0;
  assert.equal(burst10.filter((r) => r.status === 200).length, 1);
  assert.equal(burst10.filter((r) => r.status === 429).length, 4);
  assert.equal(mockChatCalls - callsBeforeS10, 1);
  const qAfterS10 = await httpReq({ port: ADMIN_PORT, path: '/api/quota' });
  assert.equal(qAfterS10.json.runtime.reservedTokens, 0);
  assert.equal(qAfterS10.json.runtime.inFlightCount, 0);

  // 11. 上游返回 400 / 500 失败回滚：预留释放且不累计 dailyTokens
  await httpReq({
    port: ADMIN_PORT,
    method: 'POST',
    path: '/api/quota/config',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ maxDailyTokens: 500, maxTotalTokens: 0 }),
  });
  await httpReq({
    port: ADMIN_PORT,
    method: 'POST',
    path: '/api/quota/reset',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ untrip: true }),
  });
  // Ensure pool keys are healthy (reset both)
  const poolState11 = await httpReq({ port: ADMIN_PORT, path: '/api/pool' });
  for (const k of poolState11.json.keys) {
    await httpReq({
      port: ADMIN_PORT,
      method: 'POST',
      path: '/api/pool/keys/reset',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: k.id }),
    });
  }

  for (const errStatus of [400, 500]) {
    mockChatStatus = errStatus;
    const errRes = await httpReq({
      port: BRIDGE_PORT,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${BRIDGE_TOKEN}`,
      },
      body: JSON.stringify({
        model: 'Qwen3.8-Flash',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 40,
      }),
    });
    assert.equal(errRes.status, errStatus);
    const qAfterErr = await httpReq({ port: ADMIN_PORT, path: '/api/quota' });
    assert.equal(qAfterErr.json.runtime.reservedTokens, 0);
    assert.equal(qAfterErr.json.runtime.inFlightCount, 0);
    assert.equal(qAfterErr.json.runtime.dailyTokens, 0);
  }
  mockChatStatus = 200;

  // Reset pool keys after 500 put them in cooldown
  const poolAfter500 = await httpReq({ port: ADMIN_PORT, path: '/api/pool' });
  for (const k of poolAfter500.json.keys) {
    await httpReq({
      port: ADMIN_PORT,
      method: 'POST',
      path: '/api/pool/keys/reset',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: k.id }),
    });
  }

  // 12. 客户端 SSE 中途断连：释放预留并结算已产生/输入 Token（而非 0）
  await httpReq({
    port: ADMIN_PORT,
    method: 'POST',
    path: '/api/quota/reset',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ untrip: true }),
  });
  mockChatStreamMode = true;
  await new Promise((resolve) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: BRIDGE_PORT,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${BRIDGE_TOKEN}`,
        },
      },
      (res) => {
        let chunksSeen = 0;
        res.on('data', () => {
          chunksSeen += 1;
          if (chunksSeen >= 2) {
            req.destroy();
            setTimeout(resolve, 250);
          }
        });
      }
    );
    req.on('error', () => {});
    req.end(
      JSON.stringify({
        model: 'Qwen3.8-Flash',
        messages: [{ role: 'user', content: '请写一段很长的代码解释' }],
        stream: true,
        max_tokens: 200,
      })
    );
  });
  mockChatStreamMode = false;
  const qAfterAbort = await httpReq({ port: ADMIN_PORT, path: '/api/quota' });
  assert.equal(qAfterAbort.json.runtime.reservedTokens, 0);
  assert.equal(qAfterAbort.json.runtime.inFlightCount, 0);
  assert.ok(qAfterAbort.json.runtime.dailyTokens > 0, `Expected partial tokens > 0 after SSE abort, got ${qAfterAbort.json.runtime.dailyTokens}`);

  console.log('ALL QUOTA GUARD TESTS PASSED (12/12)');
} finally {
  if (bridgeProc) {
    bridgeProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
  }
  await new Promise((resolve) => mockServer.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
