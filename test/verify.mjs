import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const BRIDGE_PORT = 28433;
const ADMIN_PORT = 28434;
const MOCK_PORT = 28435;

const TEST_AI4S_KEY = 'mock-upstream-secret-999999';
const TEST_BRIDGE_TOKEN = 'ai4s_mock_bridge_token_888888';
const TEST_ADMIN_TOKEN = 'adm_mock_admin_token_777777';
const INITIAL_COOKIE = 'wengine_vpn_ticketwebvpn_hfut_edu_cn=ticket_alpha_111';
const UPDATED_COOKIE = 'wengine_vpn_ticketwebvpn_hfut_edu_cn=ticket_beta_222';
const SECRET_PROMPT = 'SUPER_SECRET_USER_PROMPT_XYZ';
const SECRET_REPLY = 'SUPER_SECRET_MODEL_REPLY_ABC';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfut-bridge-test-'));
const tmpEnv = path.join(tmpDir, '.env');
const tmpCookie = path.join(tmpDir, '.webvpn_cookie');

fs.writeFileSync(tmpCookie, INITIAL_COOKIE + '\n', 'utf8');
fs.writeFileSync(
  tmpEnv,
  [
    'BRIDGE_HOST=127.0.0.1',
    `BRIDGE_PORT=${BRIDGE_PORT}`,
    'ADMIN_HOST=127.0.0.1',
    `ADMIN_PORT=${ADMIN_PORT}`,
    `ADMIN_TOKEN=${TEST_ADMIN_TOKEN}`,
    `UPSTREAM_BASE_URL=http://127.0.0.1:${MOCK_PORT}`,
    `AI4S_API_KEY=${TEST_AI4S_KEY}`,
    `BRIDGE_TOKEN=${TEST_BRIDGE_TOKEN}`,
    `WEBVPN_COOKIE_FILE=${tmpCookie}`,
    'WEBVPN_KEEPALIVE_MINUTES=0',
    'UPSTREAM_TIMEOUT_MS=5000',
    'ALLOW_X_API_KEY=true',
    '',
  ].join('\n'),
  'utf8'
);

let mockMode = 'normal'; // normal | expired_302 | expired_html | abort_watch
let lastUpstreamRequest = null;
let abortedCount = 0;

const mockServer = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('aborted', () => {
    abortedCount += 1;
  });
  req.on('end', () => {
    const bodyText = Buffer.concat(chunks).toString('utf8');
    lastUpstreamRequest = {
      method: req.method,
      path: url.pathname,
      headers: req.headers,
      bodyText,
    };

    if (url.pathname === '/' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end('webvpn ok');
    }

    if (mockMode === 'expired_302') {
      res.writeHead(302, { Location: 'https://webvpn.hfut.edu.cn/login' });
      return res.end();
    }

    if (mockMode === 'expired_html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<html><body>统一身份认证 cas/login</body></html>');
    }

    let parsed = {};
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      // ignore
    }

    if (url.pathname === '/v1/chat/completions' && parsed.stream === true) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      if (typeof res.flushHeaders === 'function') res.flushHeaders();

      const parts = ['你', '好', '，', '测', '试'];
      let idx = 0;
      const timer = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          clearInterval(timer);
          return;
        }
        if (idx < parts.length) {
          const delta =
            idx === 0
              ? { content: '', reasoning_content: parts[idx] }
              : { content: parts[idx] };
          const frame = {
            id: 'chatcmpl-mock',
            choices: [{ index: 0, delta }],
          };
          res.write(`data: ${JSON.stringify(frame)}\n\n`);
          idx += 1;
        } else {
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-mock',
              choices: [{ index: 0, delta: {} }],
              usage: { prompt_tokens: 10, completion_tokens: 25, total_tokens: 35 },
            })}\n\n`
          );
          res.write('data: [DONE]\n\n');
          res.end();
          clearInterval(timer);
        }
      }, 90);

      res.on('close', () => {
        if (!res.writableEnded) {
          abortedCount += 1;
          clearInterval(timer);
        }
      });
      return;
    }

    if (url.pathname === '/v1/messages') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          id: 'msg_mock',
          type: 'message',
          content: [{ type: 'text', text: SECRET_REPLY }],
        })
      );
    }

    if (url.pathname === '/v1/responses') {
      if (parsed.stream === true) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.write(
          `event: response.created\ndata: ${JSON.stringify({
            type: 'response.created',
            response: { id: 'resp_trunc', model: 'DeepSeek-V4.1-Flash', status: 'in_progress' },
          })}\n\n`
        );
        res.write(
          `event: response.output_text.delta\ndata: ${JSON.stringify({
            type: 'response.output_text.delta',
            delta: 'OK',
          })}\n\n`
        );
        res.write(
          `event: response.output_item.done\ndata: ${JSON.stringify({
            type: 'response.output_item.done',
            item: {
              id: 'msg_1',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'OK' }],
            },
          })}\n\n`
        );
        // 模拟 WebVPN 截断末尾 response.completed 帧
        res.write(
          'event: response.completed\ndata: {"response":{"id":"resp_trunc","usage":{"input_tokens":12,"output_tokens":5,"total_tokens":17'
        );
        return res.end();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ id: 'resp_mock', output_text: SECRET_REPLY }));
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-mock',
        choices: [{ message: { role: 'assistant', content: SECRET_REPLY } }],
      })
    );
  });
});

function httpCall({ port, method = 'GET', path: reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      `http://127.0.0.1:${port}${reqPath}`,
      { method, headers, timeout: 10000 },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function waitForBridgeReady() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const r = await httpCall({ port: BRIDGE_PORT, path: '/health' });
      if (r.status === 200) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Bridge did not become ready in time');
}

let bridgeProc = null;
let capturedStdout = '';

async function main() {
  await new Promise((resolve) => mockServer.listen(MOCK_PORT, '127.0.0.1', resolve));

  bridgeProc = spawn(process.execPath, [path.join(rootDir, 'bridge.mjs')], {
    cwd: rootDir,
    env: {
      ...process.env,
      ENV_FILE: tmpEnv,
      COOKIE_FILE: tmpCookie,
      NO_OPEN_BROWSER: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  bridgeProc.stdout.on('data', (d) => {
    capturedStdout += d.toString('utf8');
  });
  bridgeProc.stderr.on('data', (d) => {
    capturedStdout += d.toString('utf8');
  });

  await waitForBridgeReady();

  // 1. GET /health
  const health = await httpCall({ port: BRIDGE_PORT, path: '/health' });
  assert.equal(health.status, 200);
  assert.deepEqual(JSON.parse(health.text), { ok: true });
  console.log('[PASS] 1. GET /health -> 200 {"ok":true}');

  // 2. Missing / wrong token -> 401
  const noAuth = await httpCall({
    port: BRIDGE_PORT,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'Qwen3.8-Flash', messages: [{ role: 'user', content: SECRET_PROMPT }] }),
  });
  assert.equal(noAuth.status, 401);

  const badAuth = await httpCall({
    port: BRIDGE_PORT,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer wrong-token',
    },
    body: JSON.stringify({ model: 'Qwen3.8-Flash', messages: [{ role: 'user', content: SECRET_PROMPT }] }),
  });
  assert.equal(badAuth.status, 401);
  console.log('[PASS] 2. Missing/wrong token rejected with 401');

  // 3. Unopened paths -> 404
  for (const [m, p] of [
    ['GET', '/'],
    ['GET', '/v1/models'],
    ['POST', '/v1/embeddings'],
    ['GET', '/v1/chat/completions'],
    ['GET', '/api/status'],
  ]) {
    const r = await httpCall({
      port: BRIDGE_PORT,
      method: m,
      path: p,
      headers: { Authorization: `Bearer ${TEST_BRIDGE_TOKEN}` },
    });
    assert.equal(r.status, 404, `Expected 404 for ${m} ${p}, got ${r.status}`);
  }
  console.log('[PASS] 3. Unopened paths/methods rejected with 404');

  // 4. Non-streaming /v1/chat/completions exact passthrough & header isolation
  const chatPayload = JSON.stringify({
    model: 'Qwen3.8-Flash',
    messages: [{ role: 'user', content: SECRET_PROMPT }],
    stream: false,
  });
  const chatRes = await httpCall({
    port: BRIDGE_PORT,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TEST_BRIDGE_TOKEN}`,
    },
    body: chatPayload,
  });
  assert.equal(chatRes.status, 200);
  assert.equal(lastUpstreamRequest.bodyText, chatPayload);
  assert.equal(lastUpstreamRequest.headers.authorization, `Bearer ${TEST_AI4S_KEY}`);
  assert.equal(lastUpstreamRequest.headers.cookie, INITIAL_COOKIE);
  assert.equal(lastUpstreamRequest.headers['accept-encoding'], 'identity');
  console.log('[PASS] 4. /v1/chat/completions passthrough + key/cookie/identity headers verified');

  // 5. /v1/messages Bearer + x-api-key + anthropic-version
  for (const authHeaders of [
    { Authorization: `Bearer ${TEST_BRIDGE_TOKEN}` },
    { 'x-api-key': TEST_BRIDGE_TOKEN },
  ]) {
    const msgRes = await httpCall({
      port: BRIDGE_PORT,
      method: 'POST',
      path: '/v1/messages',
      headers: {
        'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01',
        ...authHeaders,
      },
      body: JSON.stringify({ model: 'GLM-5.3', messages: [{ role: 'user', content: SECRET_PROMPT }] }),
    });
    assert.equal(msgRes.status, 200);
    assert.equal(lastUpstreamRequest.headers['anthropic-version'], '2023-06-01');
    assert.equal(lastUpstreamRequest.headers.authorization, `Bearer ${TEST_AI4S_KEY}`);
  }
  console.log('[PASS] 5. /v1/messages supports Bearer & x-api-key and preserves anthropic-version');

  // 6. /v1/responses (non-stream + truncated SSE tail repair)
  const respRes = await httpCall({
    port: BRIDGE_PORT,
    method: 'POST',
    path: '/v1/responses',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TEST_BRIDGE_TOKEN}`,
    },
    body: JSON.stringify({ model: 'DeepSeek-V4.1-Flash', input: SECRET_PROMPT }),
  });
  assert.equal(respRes.status, 200);

  const respStream = await httpCall({
    port: BRIDGE_PORT,
    method: 'POST',
    path: '/v1/responses',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TEST_BRIDGE_TOKEN}`,
    },
    body: JSON.stringify({ model: 'DeepSeek-V4.1-Flash', input: SECRET_PROMPT, stream: true }),
  });
  assert.equal(respStream.status, 200);
  const respFrames = respStream.text.split(/\r?\n\r?\n/).filter(Boolean);
  const completedFrame = respFrames.find((f) => f.includes('event: response.completed'));
  assert.ok(completedFrame, 'Expected repaired event: response.completed frame');
  const completedJson = JSON.parse(
    completedFrame
      .split(/\r?\n/)
      .find((l) => l.startsWith('data:'))
      .slice(5)
      .trim()
  );
  assert.equal(completedJson.response.status, 'completed');
  assert.equal(completedJson.response.usage.total_tokens, 17);
  console.log('[PASS] 6. /v1/responses JSON + truncated SSE tail-repair verified');

  // 7. True non-buffered SSE streaming
  const streamMetrics = await new Promise((resolve, reject) => {
    const req = http.request(
      `http://127.0.0.1:${BRIDGE_PORT}/v1/chat/completions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${TEST_BRIDGE_TOKEN}`,
        },
      },
      (res) => {
        assert.equal(res.statusCode, 200);
        const times = [];
        let full = '';
        res.on('data', (c) => {
          times.push(Date.now());
          full += c.toString('utf8');
        });
        res.on('end', () => resolve({ times, full }));
      }
    );
    req.on('error', reject);
    req.end(
      JSON.stringify({
        model: 'Qwen3.8-Flash',
        messages: [{ role: 'user', content: SECRET_PROMPT }],
        stream: true,
      })
    );
  });
  assert.ok(streamMetrics.times.length >= 4, `Expected >=4 chunks, got ${streamMetrics.times.length}`);
  const spread = streamMetrics.times[streamMetrics.times.length - 1] - streamMetrics.times[0];
  assert.ok(spread >= 200, `Expected incremental SSE arrival spread >= 200ms, got ${spread}ms`);
  assert.ok(streamMetrics.full.includes('[DONE]'));
  console.log(`[PASS] 7. True incremental SSE streaming verified (spread=${spread}ms across ${streamMetrics.times.length} chunks)`);

  // 8. WebVPN expiry detection (302 & text/html)
  mockMode = 'expired_302';
  const exp302 = await httpCall({
    port: BRIDGE_PORT,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TEST_BRIDGE_TOKEN}`,
    },
    body: chatPayload,
  });
  assert.equal(exp302.status, 502);
  assert.equal(JSON.parse(exp302.text).error.type, 'webvpn_session_expired');

  mockMode = 'expired_html';
  const expHtml = await httpCall({
    port: BRIDGE_PORT,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TEST_BRIDGE_TOKEN}`,
    },
    body: chatPayload,
  });
  assert.equal(expHtml.status, 502);
  assert.equal(JSON.parse(expHtml.text).error.type, 'webvpn_session_expired');
  mockMode = 'normal';
  console.log('[PASS] 8. WebVPN 302 & HTML login page intercepted as 502 webvpn_session_expired');

  // 9. Cookie hot-reload without restart
  await new Promise((r) => setTimeout(r, 30));
  fs.writeFileSync(tmpCookie, UPDATED_COOKIE + '\n', 'utf8');
  const hotRes = await httpCall({
    port: BRIDGE_PORT,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TEST_BRIDGE_TOKEN}`,
    },
    body: chatPayload,
  });
  assert.equal(hotRes.status, 200);
  assert.equal(lastUpstreamRequest.headers.cookie, UPDATED_COOKIE);
  console.log('[PASS] 9. Cookie hot-reload without restart verified');

  // 10. Client disconnect aborts upstream mid-stream
  const prevAborts = abortedCount;
  await new Promise((resolve, reject) => {
    const req = http.request(
      `http://127.0.0.1:${BRIDGE_PORT}/v1/chat/completions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${TEST_BRIDGE_TOKEN}`,
        },
      },
      (res) => {
        res.once('data', () => {
          req.destroy();
          setTimeout(resolve, 250);
        });
      }
    );
    req.on('error', () => {});
    req.end(
      JSON.stringify({
        model: 'Qwen3.8-Flash',
        messages: [{ role: 'user', content: SECRET_PROMPT }],
        stream: true,
      })
    );
  });
  assert.ok(abortedCount > prevAborts, 'Expected upstream request to abort when client disconnected');
  console.log('[PASS] 10. Client disconnect aborted upstream stream promptly');

  // 11. Admin port security & APIs (Auth gate, Host/Origin/Sec-Fetch-Site/Content-Type, Cookie login, status masking, cURL parser, benchmark, traversal)
  for (const [m, p, body] of [
    ['GET', '/api/status', null],
    ['GET', '/api/logs', null],
    ['GET', '/api/events', null],
    ['POST', '/api/config', JSON.stringify({ keepaliveMinutes: 5 })],
    ['POST', '/api/generate-token', JSON.stringify({ save: false })],
    ['POST', '/api/pool/clients', JSON.stringify({ name: 'Eve' })],
  ]) {
    const r = await httpCall({
      port: ADMIN_PORT,
      method: m,
      path: p,
      headers: {
        Host: `127.0.0.1:${ADMIN_PORT}`,
        ...(m === 'POST' ? { 'Content-Type': 'application/json' } : {}),
      },
      body,
    });
    assert.equal(r.status, 401, `Expected 401 for unauth ${m} ${p}, got ${r.status}`);
  }

  for (const badHost of ['evil.com', '127.0.0.1:9999']) {
    const r = await httpCall({
      port: ADMIN_PORT,
      path: '/api/status',
      headers: { Host: badHost, 'X-Admin-Token': TEST_ADMIN_TOKEN },
    });
    assert.equal(r.status, 403, `Expected 403 for Host ${badHost}, got ${r.status}`);
  }

  const ipv6HostRes = await httpCall({
    port: ADMIN_PORT,
    path: '/api/status',
    headers: { Host: `[::1]:${ADMIN_PORT}`, 'X-Admin-Token': TEST_ADMIN_TOKEN },
  });
  assert.equal(ipv6HostRes.status, 200, `Expected 200 for IPv6 loopback Host, got ${ipv6HostRes.status}`);

  for (const badOrigin of ['http://localhost:3000', 'null']) {
    const r = await httpCall({
      port: ADMIN_PORT,
      method: 'POST',
      path: '/api/config',
      headers: {
        Host: `127.0.0.1:${ADMIN_PORT}`,
        Origin: badOrigin,
        'Content-Type': 'application/json',
        'X-Admin-Token': TEST_ADMIN_TOKEN,
      },
      body: JSON.stringify({ keepaliveMinutes: 5 }),
    });
    assert.equal(r.status, 403, `Expected 403 for Origin ${badOrigin}, got ${r.status}`);
  }

  for (const badFetchSite of ['cross-site', 'same-site']) {
    const r = await httpCall({
      port: ADMIN_PORT,
      method: 'POST',
      path: '/api/config',
      headers: {
        Host: `127.0.0.1:${ADMIN_PORT}`,
        'Sec-Fetch-Site': badFetchSite,
        'Content-Type': 'application/json',
        'X-Admin-Token': TEST_ADMIN_TOKEN,
      },
      body: JSON.stringify({ keepaliveMinutes: 5 }),
    });
    assert.equal(r.status, 403, `Expected 403 for Sec-Fetch-Site ${badFetchSite}, got ${r.status}`);
  }

  const badCt = await httpCall({
    port: ADMIN_PORT,
    method: 'POST',
    path: '/api/config',
    headers: {
      Host: `127.0.0.1:${ADMIN_PORT}`,
      'Content-Type': 'text/plain',
      'X-Admin-Token': TEST_ADMIN_TOKEN,
    },
    body: JSON.stringify({ keepaliveMinutes: 5 }),
  });
  assert.equal(badCt.status, 415);

  // One-click /?token= login -> 302 with HttpOnly SameSite=Strict cookie
  const redirectLogin = await httpCall({
    port: ADMIN_PORT,
    path: `/?token=${TEST_ADMIN_TOKEN}`,
    headers: { Host: `127.0.0.1:${ADMIN_PORT}` },
  });
  assert.equal(redirectLogin.status, 302);
  assert.equal(redirectLogin.headers.location, '/');
  const setCookies = redirectLogin.headers['set-cookie'] || [];
  const sessionSetCookie = Array.isArray(setCookies) ? setCookies[0] : setCookies;
  assert.ok(sessionSetCookie && sessionSetCookie.includes('HttpOnly'));
  assert.ok(sessionSetCookie.includes('SameSite=Strict'));
  const sessionCookie = sessionSetCookie.split(';')[0];

  // Cookie authenticates /api/status and /api/events
  const adminStatus = await httpCall({
    port: ADMIN_PORT,
    path: '/api/status',
    headers: { Host: `127.0.0.1:${ADMIN_PORT}`, Cookie: sessionCookie },
  });
  assert.equal(adminStatus.status, 200);
  assert.ok(!adminStatus.text.includes(TEST_AI4S_KEY));
  assert.ok(!adminStatus.text.includes(TEST_BRIDGE_TOKEN));
  assert.ok(!adminStatus.text.includes(TEST_ADMIN_TOKEN));
  assert.ok(!adminStatus.text.includes(UPDATED_COOKIE));

  const sseStatusCode = await new Promise((resolve, reject) => {
    const req = http.request(
      `http://127.0.0.1:${ADMIN_PORT}/api/events`,
      { headers: { Host: `127.0.0.1:${ADMIN_PORT}`, Cookie: sessionCookie } },
      (res) => {
        const code = res.statusCode;
        res.destroy();
        resolve(code);
      }
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(sseStatusCode, 200);

  // /api/auth/login bad vs valid
  const badLogin = await httpCall({
    port: ADMIN_PORT,
    method: 'POST',
    path: '/api/auth/login',
    headers: { Host: `127.0.0.1:${ADMIN_PORT}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'wrong-admin-token' }),
  });
  assert.equal(badLogin.status, 401);

  const goodLogin = await httpCall({
    port: ADMIN_PORT,
    method: 'POST',
    path: '/api/auth/login',
    headers: { Host: `127.0.0.1:${ADMIN_PORT}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: TEST_ADMIN_TOKEN }),
  });
  assert.equal(goodLogin.status, 200);

  // POST /api/config preserves configured ADMIN_TOKEN in .env
  const saveCfg = await httpCall({
    port: ADMIN_PORT,
    method: 'POST',
    path: '/api/config',
    headers: {
      Host: `127.0.0.1:${ADMIN_PORT}`,
      'Content-Type': 'application/json',
      'X-Admin-Token': TEST_ADMIN_TOKEN,
    },
    body: JSON.stringify({ keepaliveMinutes: 0 }),
  });
  assert.equal(saveCfg.status, 200);
  const envAfterSave = fs.readFileSync(tmpEnv, 'utf8');
  assert.ok(envAfterSave.includes(`ADMIN_TOKEN=${TEST_ADMIN_TOKEN}`), 'ADMIN_TOKEN must be preserved in .env');

  // Path traversal rejected
  const traversal = await httpCall({
    port: ADMIN_PORT,
    path: '/../package.json',
    headers: { Host: `127.0.0.1:${ADMIN_PORT}` },
  });
  assert.ok(traversal.status === 403 || traversal.status === 404, `Expected 403/404 for traversal, got ${traversal.status}`);

  const curlSample = `curl 'https://webvpn.hfut.edu.cn/http/77726476706e69737468656265737421a1a2a3/v1/chat/completions' -H 'cookie: wengine_vpn_ticketwebvpn_hfut_edu_cn=parsed_ticket_777'`;
  const parsedCurl = await httpCall({
    port: ADMIN_PORT,
    method: 'POST',
    path: '/api/parse-curl',
    headers: {
      Host: `127.0.0.1:${ADMIN_PORT}`,
      'Content-Type': 'application/json',
      'X-Admin-Token': TEST_ADMIN_TOKEN,
    },
    body: JSON.stringify({ curl: curlSample }),
  });
  assert.equal(parsedCurl.status, 200);
  const parsedJson = JSON.parse(parsedCurl.text);
  assert.equal(parsedJson.upstreamBaseUrl, 'https://webvpn.hfut.edu.cn/http/77726476706e69737468656265737421a1a2a3');
  assert.equal(parsedJson.webvpnCookie, 'wengine_vpn_ticketwebvpn_hfut_edu_cn=parsed_ticket_777');

  const homeCurlSample = `curl 'https://webvpn.hfut.edu.cn/' -H 'cookie: wengine_vpn_ticketwebvpn_hfut_edu_cn=home_ticket_888'`;
  const parsedHomeCurl = await httpCall({
    port: ADMIN_PORT,
    method: 'POST',
    path: '/api/parse-curl',
    headers: {
      Host: `127.0.0.1:${ADMIN_PORT}`,
      'Content-Type': 'application/json',
      'X-Admin-Token': TEST_ADMIN_TOKEN,
    },
    body: JSON.stringify({ curl: homeCurlSample }),
  });
  assert.equal(parsedHomeCurl.status, 200);
  const parsedHomeJson = JSON.parse(parsedHomeCurl.text);
  assert.equal(parsedHomeJson.upstreamBaseUrl, '');
  assert.equal(parsedHomeJson.hasUrl, false);
  assert.equal(parsedHomeJson.webvpnCookie, 'wengine_vpn_ticketwebvpn_hfut_edu_cn=home_ticket_888');

  const badUpstreamRes = await httpCall({
    port: ADMIN_PORT,
    method: 'POST',
    path: '/api/config',
    headers: {
      Host: `127.0.0.1:${ADMIN_PORT}`,
      Origin: `http://127.0.0.1:${ADMIN_PORT}`,
      'Content-Type': 'application/json',
      'X-Admin-Token': TEST_ADMIN_TOKEN,
    },
    body: JSON.stringify({ upstreamBaseUrl: 'https://webvpn.hfut.edu.cn' }),
  });
  assert.equal(badUpstreamRes.status, 400);
  const badUpstreamJson = JSON.parse(badUpstreamRes.text);
  assert.ok(badUpstreamJson.error, 'Expected error message for bare WebVPN upstreamBaseUrl');

  const benchRes = await httpCall({
    port: ADMIN_PORT,
    method: 'POST',
    path: '/api/test/benchmark',
    headers: {
      Host: `127.0.0.1:${ADMIN_PORT}`,
      'Content-Type': 'application/json',
      'X-Admin-Token': TEST_ADMIN_TOKEN,
    },
    body: JSON.stringify({ model: 'Qwen3.8-Flash' }),
  });
  assert.equal(benchRes.status, 200);
  const benchJson = JSON.parse(benchRes.text);
  assert.equal(benchJson.ok, true);
  assert.equal(benchJson.completionTokens, 25);
  assert.equal(benchJson.tokensEstimated, false);
  assert.ok(benchJson.genTps > 0 && benchJson.overallTps > 0);
  console.log('[PASS] 11. Admin security (auth/CSRF/Content-Type/cookie/traversal), masking, cURL parser, and TPS benchmark API verified');

  // 11b. Ephemeral admin token mode (no ADMIN_TOKEN configured)
  const ephDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfut-eph-admin-'));
  const ephEnv = path.join(ephDir, '.env');
  const ephTokenFile = path.join(ephDir, '.admin_token');
  fs.writeFileSync(
    ephEnv,
    [
      'BRIDGE_HOST=127.0.0.1',
      `BRIDGE_PORT=${BRIDGE_PORT + 20}`,
      'ADMIN_HOST=127.0.0.1',
      `ADMIN_PORT=${ADMIN_PORT + 20}`,
      `UPSTREAM_BASE_URL=http://127.0.0.1:${MOCK_PORT}`,
      'WEBVPN_KEEPALIVE_MINUTES=0',
      '',
    ].join('\n'),
    'utf8'
  );
  let ephOut = '';
  const ephProc = spawn(process.execPath, [path.join(rootDir, 'bridge.mjs')], {
    cwd: rootDir,
    env: { ...process.env, ENV_FILE: ephEnv, ADMIN_TOKEN_FILE: ephTokenFile, NO_OPEN_BROWSER: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  ephProc.stdout.on('data', (d) => {
    ephOut += d.toString('utf8');
  });
  try {
    for (let i = 0; i < 40; i += 1) {
      try {
        const r = await httpCall({ port: BRIDGE_PORT + 20, path: '/health' });
        if (r.status === 200) break;
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(fs.existsSync(ephTokenFile), 'Expected ephemeral .admin_token file');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(ephTokenFile).mode & 0o777, 0o600);
    }
    const ephTok = fs.readFileSync(ephTokenFile, 'utf8').trim();
    assert.ok(ephTok.startsWith('adm_'));
    assert.ok(ephOut.includes(`Admin Login URL: http://127.0.0.1:${ADMIN_PORT + 20}/?token=${ephTok}`));

    const ephStatus = await httpCall({
      port: ADMIN_PORT + 20,
      path: '/api/status',
      headers: { Host: `127.0.0.1:${ADMIN_PORT + 20}`, 'X-Admin-Token': ephTok },
    });
    assert.equal(ephStatus.status, 200);
    console.log('[PASS] 11b. Ephemeral admin token generation (0600), login URL & auth verified');
  } finally {
    ephProc.kill('SIGTERM');
    await new Promise((r) => ephProc.once('exit', r));
    fs.rmSync(ephDir, { recursive: true, force: true });
  }

  // 12. Upstream unreachable -> 502 without crashing
  await new Promise((resolve) => mockServer.close(resolve));
  const downRes = await httpCall({
    port: BRIDGE_PORT,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TEST_BRIDGE_TOKEN}`,
    },
    body: chatPayload,
  });
  assert.equal(downRes.status, 502);
  const healthAfter = await httpCall({ port: BRIDGE_PORT, path: '/health' });
  assert.equal(healthAfter.status, 200);
  console.log('[PASS] 12. Upstream unreachable returns 502 and bridge remains healthy');

  // 13. Zero secret/body leakage in logs
  const adminLogs = await httpCall({
    port: ADMIN_PORT,
    path: '/api/logs',
    headers: { Host: `127.0.0.1:${ADMIN_PORT}`, 'X-Admin-Token': TEST_ADMIN_TOKEN },
  });
  const combinedLogs = capturedStdout + '\n' + adminLogs.text;
  for (const forbidden of [
    TEST_AI4S_KEY,
    TEST_BRIDGE_TOKEN,
    TEST_ADMIN_TOKEN,
    INITIAL_COOKIE,
    UPDATED_COOKIE,
    SECRET_PROMPT,
    SECRET_REPLY,
  ]) {
    assert.ok(!combinedLogs.includes(forbidden), `Leak detected for: ${forbidden}`);
  }
  console.log('[PASS] 13. Zero secret or body leakage verified in stdout and /api/logs');
}

main()
  .catch((err) => {
    console.error('[FAIL]', err);
    console.error('--- BRIDGE STDOUT ---\n' + capturedStdout);
    process.exitCode = 1;
  })
  .finally(() => {
    if (bridgeProc) bridgeProc.kill('SIGTERM');
    try {
      mockServer.close();
    } catch {
      // ignore
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });
