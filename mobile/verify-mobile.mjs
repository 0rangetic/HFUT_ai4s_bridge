import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BRIDGE_SCRIPT = path.join(__dirname, 'hfut-mobile-bridge.mjs');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitForHealth(url, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${url}/health`);
      if (r.ok) return await r.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Bridge health check timeout');
}

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfut-mobile-test-'));
  const envFile = path.join(tmpDir, '.env');
  const cookieFile = path.join(tmpDir, '.webvpn_cookie');

  let mockMode = 'normal';
  const receivedRequests = [];

  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      receivedRequests.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization || '',
        cookie: req.headers.cookie || '',
        body,
      });

      if (mockMode === 'redirect_login') {
        res.writeHead(302, { Location: 'https://webvpn.hfut.edu.cn/login' });
        res.end();
        return;
      }

      if (req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(body || '{}');
        if (parsed.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          res.write('data: {"id":"1","choices":[{"delta":{"content":"你好"}}]}\n\n');
          setTimeout(() => {
            res.write('data: {"id":"1","choices":[{"delta":{"content":"世界"}}]}\n\n');
            res.write('data: [DONE]\n\n');
            res.end();
          }, 30);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'chatcmpl-1', choices: [{ message: { content: 'ok' } }] }));
        return;
      }

      if (req.url === '/v1/responses') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write(
          'event: response.output_item.done\ndata: ' +
            JSON.stringify({
              type: 'response.output_item.done',
              item: { id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hi' }] },
            }) +
            '\n\n'
        );
        // 故意截断 response.completed 帧
        res.write('event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_123","usage":{"input_tokens":10,"output_tokens":5');
        res.end();
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    });
  });

  const upstreamPort = await getFreePort();
  const bridgePort = await getFreePort();
  const adminPort = await getFreePort();

  await new Promise((resolve) => mockUpstream.listen(upstreamPort, '127.0.0.1', resolve));

  const TEST_AI4S_KEY = 'mock-upstream-secret-key';
  const TEST_BRIDGE_TOKEN = 'br-local-client-token';
  const TEST_ADMIN_TOKEN = 'adm-mobile-test-token-123456';

  fs.writeFileSync(cookieFile, 'wengine_vpn_ticketwebvpn_hfut_edu_cn=initial_ticket_123\n', 'utf8');
  fs.writeFileSync(
    envFile,
    [
      'BRIDGE_HOST=127.0.0.1',
      `BRIDGE_PORT=${bridgePort}`,
      'ADMIN_HOST=127.0.0.1',
      `ADMIN_PORT=${adminPort}`,
      `ADMIN_TOKEN=${TEST_ADMIN_TOKEN}`,
      `UPSTREAM_BASE_URL=http://127.0.0.1:${upstreamPort}`,
      `AI4S_API_KEY=${TEST_AI4S_KEY}`,
      `BRIDGE_TOKEN=${TEST_BRIDGE_TOKEN}`,
      `WEBVPN_COOKIE_FILE=${cookieFile}`,
      'WEBVPN_KEEPALIVE_MINUTES=0',
      'ALLOW_X_API_KEY=true',
    ].join('\n'),
    'utf8'
  );

  const child = spawn(process.execPath, [BRIDGE_SCRIPT], {
    env: {
      ...process.env,
      ENV_FILE: envFile,
      COOKIE_FILE: cookieFile,
      DISABLE_STARTUP_KEEPALIVE: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += d.toString();
  });

  const bridgeUrl = `http://127.0.0.1:${bridgePort}`;
  const adminUrl = `http://127.0.0.1:${adminPort}`;

  try {
    // 1. /health
    const health = await waitForHealth(bridgeUrl);
    assert.equal(health.ok, true);
    console.log('PASS 1: GET /health');

    // 2. /v1/models 401 & 200
    const noAuthModels = await fetch(`${bridgeUrl}/v1/models`);
    assert.equal(noAuthModels.status, 401);

    const authModels = await fetch(`${bridgeUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${TEST_BRIDGE_TOKEN}` },
    });
    assert.equal(authModels.status, 200);
    const modelsJson = await authModels.json();
    const modelIds = modelsJson.data.map((m) => m.id);
    assert.deepEqual(modelIds, ['DeepSeek-V4.1-Flash', 'GLM-5.3', 'GLM-5.3-Flash', 'Qwen3.8-Flash']);
    console.log('PASS 2: GET /v1/models auth & model list');

    // 3. /v1/chat/completions SSE stream + credential swap
    const chatRes = await fetch(`${bridgeUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TEST_BRIDGE_TOKEN}`,
      },
      body: JSON.stringify({ model: 'DeepSeek-V4.1-Flash', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(chatRes.status, 200);
    const chatText = await chatRes.text();
    assert.ok(chatText.includes('你好'));
    assert.ok(chatText.includes('世界'));
    assert.ok(chatText.includes('[DONE]'));
    const lastReq = receivedRequests.at(-1);
    assert.equal(lastReq.authorization, `Bearer ${TEST_AI4S_KEY}`);
    assert.equal(lastReq.cookie, 'wengine_vpn_ticketwebvpn_hfut_edu_cn=initial_ticket_123');
    console.log('PASS 3: POST /v1/chat/completions SSE & credential isolation');

    // 4. /v1/responses tail repair
    const respRes = await fetch(`${bridgeUrl}/v1/responses`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TEST_BRIDGE_TOKEN}`,
      },
      body: JSON.stringify({ model: 'GLM-5.3-Flash', stream: true, input: 'hi' }),
    });
    assert.equal(respRes.status, 200);
    const respText = await respRes.text();
    assert.ok(respText.includes('event: response.completed'));
    const completedDataLine = respText
      .split(/\r?\n/)
      .find((l) => l.startsWith('data:') && l.includes('"type":"response.completed"'));
    assert.ok(completedDataLine, 'Should synthesize valid response.completed frame');
    const completedJson = JSON.parse(completedDataLine.slice(5).trim());
    assert.equal(completedJson.response.status, 'completed');
    assert.equal(completedJson.response.output.length, 1);
    console.log('PASS 4: POST /v1/responses tail repair');

    // 5. 302 login redirect interception
    mockMode = 'redirect_login';
    const expiredRes = await fetch(`${bridgeUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TEST_BRIDGE_TOKEN}`,
      },
      body: JSON.stringify({ model: 'DeepSeek-V4.1-Flash', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(expiredRes.status, 502);
    const expiredJson = await expiredRes.json();
    assert.equal(expiredJson.error.type, 'webvpn_session_expired');
    console.log('PASS 5: WebVPN 302 login redirect intercepted as 502');

    // 6. Admin console HTML + auth/CSRF protection + hot cookie update
    mockMode = 'normal';
    const adminHtmlRes = await fetch(`${adminUrl}/`);
    assert.equal(adminHtmlRes.status, 200);
    const adminHtml = await adminHtmlRes.text();
    assert.ok(adminHtml.includes('合工大 AI4S 手机保活桥'));

    const unauthStatus = await fetch(`${adminUrl}/api/status`);
    assert.equal(unauthStatus.status, 401);

    const unauthConfig = await fetch(`${adminUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rawCookieOrCurl: 'hack_ticket', checkNow: false }),
    });
    assert.equal(unauthConfig.status, 401);

    const crossPortStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        `${adminUrl}/api/config`,
        {
          method: 'POST',
          headers: {
            Host: `127.0.0.1:${adminPort}`,
            Origin: 'http://localhost:3000',
            'Content-Type': 'application/json',
            'X-Admin-Token': TEST_ADMIN_TOKEN,
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        }
      );
      req.on('error', reject);
      req.end(JSON.stringify({ rawCookieOrCurl: 'hack_ticket' }));
    });
    assert.equal(crossPortStatus, 403);

    const badContentType = await fetch(`${adminUrl}/api/config`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain',
        'X-Admin-Token': TEST_ADMIN_TOKEN,
      },
      body: JSON.stringify({ rawCookieOrCurl: 'hack_ticket' }),
    });
    assert.equal(badContentType.status, 415);

    const loginRes = await fetch(`${adminUrl}/?token=${TEST_ADMIN_TOKEN}`, { redirect: 'manual' });
    assert.equal(loginRes.status, 302);
    const setCookieHeader = loginRes.headers.get('set-cookie') || '';
    assert.ok(setCookieHeader.includes('HttpOnly'));
    assert.ok(setCookieHeader.includes('SameSite=Strict'));
    const sessionCookie = setCookieHeader.split(';')[0];

    const updateRes = await fetch(`${adminUrl}/api/config`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: sessionCookie,
      },
      body: JSON.stringify({ rawCookieOrCurl: 'new_ticket_999', checkNow: false }),
    });
    assert.equal(updateRes.status, 200);

    const afterUpdateRes = await fetch(`${bridgeUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TEST_BRIDGE_TOKEN}`,
      },
      body: JSON.stringify({ model: 'DeepSeek-V4.1-Flash', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(afterUpdateRes.status, 200);
    assert.equal(receivedRequests.at(-1).cookie, 'wengine_vpn_ticketwebvpn_hfut_edu_cn=new_ticket_999');
    console.log('PASS 6: Admin HTML, auth/CSRF hardening & hot cookie update');

    if (stderr) {
      throw new Error(`Unexpected stderr: ${stderr}`);
    }
    console.log('ALL 6 MOBILE BRIDGE TESTS PASSED');
  } finally {
    child.kill('SIGTERM');
    mockUpstream.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
