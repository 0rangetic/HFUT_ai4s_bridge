import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const BRIDGE_PORT = 28633;
const ADMIN_PORT = 28634;
const MOCK_PORT = 28635;

const TEST_AI4S_KEY = 'mock-key-webvpn-12345';
const TEST_BRIDGE_TOKEN = 'ai4s_mock_webvpn_token_12345';
const TEST_ADMIN_TOKEN = 'adm_mock_webvpn_admin_12345';

const INITIAL_TICKET = 'ticket_init_secret_aaa';
const PROXY_ROTATED_TICKET = 'ticket_proxy_rotated_bbb';
const KEEPALIVE_ROTATED_TICKET = 'ticket_keepalive_rotated_ccc';
const GUEST_TICKET = 'ticket_guest_unauth_ddd';
const LOGIN_VALID_TICKET = 'ticket_login_valid_eee';
const SAME_TICKET = 'ticket_same_value_activated_fff';
const HEADLESS_TICKET = 'ticket_headless_activated_ggg';
const AI4S_SSO_SESSION = 'ai4s_sso_session_secret_hhh';
const TEST_CAS_USER = '2026000001';
const TEST_CAS_PASS = 'SuperSecretCasPass!9876';
const CHANNEL_PREFIX = '/http/77726476706e697374686562657374';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfut-webvpn-test-'));
const tmpEnv = path.join(tmpDir, '.env');
const tmpCookie = path.join(tmpDir, '.webvpn_cookie');
const tmpCreds = path.join(tmpDir, '.webvpn_creds.json');
const mockBrowserStateFile = path.join(tmpDir, 'mock-browser-state.json');
const mockActivatedFile = path.join(tmpDir, 'mock-ticket-activated.json');
const mockBrowserScript = path.join(tmpDir, 'mock-cdp-browser.mjs');

fs.writeFileSync(
  tmpCookie,
  `wengine_vpn_ticketwebvpn_hfut_edu_cn=${INITIAL_TICKET}\n`,
  'utf8'
);
fs.writeFileSync(
  mockBrowserStateFile,
  JSON.stringify({ mode: 'same_ticket_activate', polls: 0, closed: false, captchaSeq: 1, pageError: '' }),
  'utf8'
);
fs.writeFileSync(mockActivatedFile, JSON.stringify({ sameTicketActive: false, headlessActive: false }), 'utf8');

// Mock CDP browser implementing /json/version, /json/list + minimal RFC 6455 WebSocket server
fs.writeFileSync(
  mockBrowserScript,
  `import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';

const portArg = process.argv.find((a) => a.startsWith('--remote-debugging-port='));
const port = Number((portArg || '').split('=')[1]);
const stateFile = ${JSON.stringify(mockBrowserStateFile)};
const activatedFile = ${JSON.stringify(mockActivatedFile)};
const guestTicket = ${JSON.stringify(GUEST_TICKET)};
const sameTicket = ${JSON.stringify(SAME_TICKET)};
const headlessTicket = ${JSON.stringify(HEADLESS_TICKET)};
const ai4sSsoSession = ${JSON.stringify(AI4S_SSO_SESSION)};

function readState() {
  try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return { mode: 'same_ticket_activate', polls: 0 }; }
}
function writeState(s) {
  fs.writeFileSync(stateFile, JSON.stringify(s), 'utf8');
}
function readActivated() {
  try { return JSON.parse(fs.readFileSync(activatedFile, 'utf8')); } catch { return {}; }
}
function writeActivated(s) {
  fs.writeFileSync(activatedFile, JSON.stringify(s), 'utf8');
}

function encodeFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function decodeFrames(buf) {
  const messages = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const opcode = buf[offset] & 0x0f;
    const masked = (buf[offset + 1] & 0x80) !== 0;
    let len = buf[offset + 1] & 0x7f;
    let headerLen = 2;
    if (len === 126) {
      if (offset + 4 > buf.length) break;
      len = buf.readUInt16BE(offset + 2);
      headerLen = 4;
    } else if (len === 127) {
      if (offset + 10 > buf.length) break;
      len = Number(buf.readBigUInt64BE(offset + 2));
      headerLen = 10;
    }
    const maskLen = masked ? 4 : 0;
    if (offset + headerLen + maskLen + len > buf.length) break;
    const mask = masked ? buf.subarray(offset + headerLen, offset + headerLen + 4) : null;
    const data = Buffer.from(buf.subarray(offset + headerLen + maskLen, offset + headerLen + maskLen + len));
    if (mask) {
      for (let i = 0; i < data.length; i += 1) data[i] ^= mask[i % 4];
    }
    messages.push({ opcode, text: data.toString('utf8') });
    offset += headerLen + maskLen + len;
  }
  return { messages, remaining: buf.subarray(offset) };
}

const server = http.createServer((req, res) => {
  if (req.url === '/json/version') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ webSocketDebuggerUrl: \`ws://127.0.0.1:\${port}/devtools/browser/mock\` }));
  }
  if (req.url === '/json/list') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify([{ type: 'page', url: 'http://127.0.0.1/login', webSocketDebuggerUrl: \`ws://127.0.0.1:\${port}/devtools/page/mock\` }]));
  }
  res.writeHead(404);
  res.end();
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  const accept = crypto.createHash('sha1').update(String(key) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\\r\\n' +
    'Upgrade: websocket\\r\\n' +
    'Connection: Upgrade\\r\\n' +
    'Sec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n'
  );
  let buf = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    const decoded = decodeFrames(buf);
    buf = decoded.remaining;
    for (const frame of decoded.messages) {
      if (frame.opcode !== 1) continue;
      const msg = JSON.parse(frame.text);
      if (msg.method === 'Storage.getCookies') {
        const st = readState();
        st.polls = (st.polls || 0) + 1;
        let cookies = [];
        if (st.mode === 'same_ticket_activate') {
          // Return exact same ticket value; server activates it after first poll
          if (st.polls >= 2) {
            const act = readActivated();
            act.sameTicketActive = true;
            writeActivated(act);
          }
          cookies = [{ name: 'wengine_vpn_ticketwebvpn_hfut_edu_cn', value: sameTicket, domain: '127.0.0.1', expires: -1 }];
          if (st.ssoDone) {
            cookies.push({ name: 'session', value: ai4sSsoSession, domain: '127.0.0.1', expires: -1 });
          }
        } else if (st.mode === 'headless_captcha') {
          cookies = [{ name: 'wengine_vpn_ticketwebvpn_hfut_edu_cn', value: headlessTicket, domain: '127.0.0.1', expires: -1 }];
          if (st.ssoDone) {
            cookies.push({ name: 'session', value: ai4sSsoSession, domain: '127.0.0.1', expires: -1 });
          }
        } else if (st.mode === 'hang_guest') {
          cookies = [{ name: 'wengine_vpn_ticketwebvpn_hfut_edu_cn', value: guestTicket, domain: '127.0.0.1', expires: -1 }];
        }
        writeState(st);
        socket.write(encodeFrame(JSON.stringify({ id: msg.id, result: { cookies } })));
      } else if (msg.method === 'Page.navigate') {
        const navUrl = String(msg.params?.url || '');
        if (navUrl.includes('/auth/cas/login')) {
          const st = readState();
          st.ssoDone = true;
          writeState(st);
        }
        socket.write(encodeFrame(JSON.stringify({ id: msg.id, result: { frameId: 'mock' } })));
      } else if (msg.method === 'Runtime.evaluate') {
        const expr = String(msg.params?.expression || '');
        const st = readState();
        let value = null;
        if (expr.includes('toDataURL')) {
          value = { ok: true, dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=' + (st.captchaSeq > 1 ? '' : '') };
        } else if (expr.includes('changeCode')) {
          st.captchaSeq = (st.captchaSeq || 1) + 1;
          st.pageError = '';
          writeState(st);
          value = true;
        } else if (expr.includes('#sb2')) {
          const m = expr.match(/const data = (\\{[^\\n]+\\});/);
          const data = m ? JSON.parse(m[1]) : {};
          if (data.c === 'ABCD' && data.u && data.p) {
            const act = readActivated();
            act.headlessActive = true;
            writeActivated(act);
            st.pageError = '';
          } else {
            st.pageError = '验证码错误';
          }
          writeState(st);
          value = { ok: true };
        } else if (expr.includes('#errormsg')) {
          value = st.pageError || '';
        }
        socket.write(encodeFrame(JSON.stringify({ id: msg.id, result: { result: { value } } })));
      } else if (msg.method === 'Browser.close') {
        const st = readState();
        st.closed = true;
        writeState(st);
        socket.write(encodeFrame(JSON.stringify({ id: msg.id, result: {} })));
        setTimeout(() => {
          server.close(() => process.exit(0));
        }, 50);
      }
    }
  });
});

server.listen(port, '127.0.0.1');
process.on('SIGTERM', () => process.exit(0));
`,
  'utf8'
);

fs.writeFileSync(
  tmpEnv,
  [
    'BRIDGE_HOST=127.0.0.1',
    `BRIDGE_PORT=${BRIDGE_PORT}`,
    'ADMIN_HOST=127.0.0.1',
    `ADMIN_PORT=${ADMIN_PORT}`,
    `ADMIN_TOKEN=${TEST_ADMIN_TOKEN}`,
    `UPSTREAM_BASE_URL=http://127.0.0.1:${MOCK_PORT}${CHANNEL_PREFIX}`,
    `AI4S_API_KEY=${TEST_AI4S_KEY}`,
    `BRIDGE_TOKEN=${TEST_BRIDGE_TOKEN}`,
    `WEBVPN_COOKIE_FILE=${tmpCookie}`,
    `WEBVPN_CREDS_FILE=${tmpCreds}`,
    'WEBVPN_KEEPALIVE_MINUTES=0',
    'UPSTREAM_TIMEOUT_MS=5000',
    'ALLOW_X_API_KEY=true',
    '',
  ].join('\n'),
  'utf8'
);

let portalHits = 0;
let channelModelsHits = 0;
let lastProxyCookie = '';
let rotateNextProxy = true;
let rotateNextKeepalive = false;

const mockServer = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const cookieHeader = String(req.headers.cookie || '');
  req.resume();
  req.on('end', () => {
    if (url.pathname === '/' && req.method === 'GET') {
      portalHits += 1;
      const act = (() => {
        try { return JSON.parse(fs.readFileSync(mockActivatedFile, 'utf8')); } catch { return {}; }
      })();
      if (cookieHeader.includes(GUEST_TICKET)) {
        res.writeHead(302, { Location: 'https://webvpn.hfut.edu.cn/login' });
        return res.end();
      }
      if (cookieHeader.includes(SAME_TICKET) && !act.sameTicketActive) {
        res.writeHead(302, { Location: 'https://webvpn.hfut.edu.cn/login' });
        return res.end();
      }
      if (cookieHeader.includes(HEADLESS_TICKET) && !act.headlessActive) {
        res.writeHead(302, { Location: 'https://webvpn.hfut.edu.cn/login' });
        return res.end();
      }
      const headers = { 'Content-Type': 'text/html; charset=utf-8' };
      if (rotateNextKeepalive) {
        rotateNextKeepalive = false;
        headers['Set-Cookie'] = `wengine_vpn_ticketwebvpn_hfut_edu_cn=${KEEPALIVE_ROTATED_TICKET}; Path=/; HttpOnly`;
      }
      res.writeHead(200, headers);
      return res.end('<html><body>webvpn portal ok</body></html>');
    }

    if (url.pathname === `${CHANNEL_PREFIX}/v1/models` && req.method === 'GET') {
      channelModelsHits += 1;
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'api key required' }));
    }

    if (url.pathname === `${CHANNEL_PREFIX}/api/user/quota` && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ user_id: 478, quotas: [], total_cost: 0, updated_at: null, enforced: false }));
    }

    if (url.pathname === `${CHANNEL_PREFIX}/v1/chat/completions` && req.method === 'POST') {
      lastProxyCookie = cookieHeader;
      const headers = { 'Content-Type': 'application/json' };
      if (rotateNextProxy) {
        rotateNextProxy = false;
        headers['Set-Cookie'] = `wengine_vpn_ticketwebvpn_hfut_edu_cn=${PROXY_ROTATED_TICKET}; Path=/; HttpOnly`;
      }
      res.writeHead(200, headers);
      return res.end(JSON.stringify({ id: 'ok', choices: [{ message: { role: 'assistant', content: 'pong' } }] }));
    }

    res.writeHead(404);
    res.end();
  });
});

function httpReq(port, method, reqPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function waitForHealth() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const r = await httpReq(BRIDGE_PORT, 'GET', '/health');
      if (r.status === 200) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Bridge did not start in time');
}

function readJson(res) {
  return JSON.parse(res.text);
}

const adminHeaders = {
  'Content-Type': 'application/json',
  Authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
};

await new Promise((resolve) => mockServer.listen(MOCK_PORT, '127.0.0.1', resolve));

const bridgeStdout = [];
const bridge = spawn(process.execPath, [path.join(rootDir, 'bridge.mjs')], {
  env: {
    ...process.env,
    ENV_FILE: tmpEnv,
    COOKIE_FILE: tmpCookie,
    POOL_FILE: path.join(tmpDir, '.pool.json'),
    QUOTA_FILE: path.join(tmpDir, '.quota.json'),
    NO_OPEN_BROWSER: '1',
    WEBVPN_BROWSER_PATH: mockBrowserScript,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
bridge.stdout.on('data', (c) => bridgeStdout.push(c.toString('utf8')));
bridge.stderr.on('data', (c) => bridgeStdout.push(c.toString('utf8')));

try {
  await waitForHealth();

  // 1. Auth gate on new /api/webvpn/* endpoints
  for (const [m, p] of [
    ['GET', '/api/webvpn/status'],
    ['POST', '/api/webvpn/login/start'],
    ['POST', '/api/webvpn/login/cancel'],
  ]) {
    const r = await httpReq(ADMIN_PORT, m, p, { 'Content-Type': 'application/json' }, m === 'POST' ? '{}' : null);
    assert.equal(r.status, 401, `Expected 401 for unauth ${m} ${p}`);
  }
  console.log('[PASS] 1. Admin auth enforced on /api/webvpn/* endpoints');

  // 2. Proxy Set-Cookie auto-renewal
  const proxyRes1 = await httpReq(
    BRIDGE_PORT,
    'POST',
    '/v1/chat/completions',
    { 'Content-Type': 'application/json', Authorization: `Bearer ${TEST_BRIDGE_TOKEN}` },
    JSON.stringify({ model: 'DeepSeek-V4.1-Flash', messages: [{ role: 'user', content: 'ping' }] })
  );
  assert.equal(proxyRes1.status, 200);
  assert.ok(lastProxyCookie.includes(INITIAL_TICKET));
  const savedAfterProxy = fs.readFileSync(tmpCookie, 'utf8');
  assert.ok(savedAfterProxy.includes(PROXY_ROTATED_TICKET), 'Expected .webvpn_cookie to be updated from proxy Set-Cookie');

  const proxyRes2 = await httpReq(
    BRIDGE_PORT,
    'POST',
    '/v1/chat/completions',
    { 'Content-Type': 'application/json', Authorization: `Bearer ${TEST_BRIDGE_TOKEN}` },
    JSON.stringify({ model: 'DeepSeek-V4.1-Flash', messages: [{ role: 'user', content: 'ping2' }] })
  );
  assert.equal(proxyRes2.status, 200);
  assert.ok(lastProxyCookie.includes(PROXY_ROTATED_TICKET), 'Expected next proxy request to carry rotated cookie');

  const statusAfterProxy = readJson(await httpReq(ADMIN_PORT, 'GET', '/api/webvpn/status', adminHeaders));
  assert.equal(statusAfterProxy.cookieRenewCount, 1);
  console.log('[PASS] 2. Proxy Set-Cookie auto-renewal persisted & reused');

  // 3. Keepalive dual-path probe + Set-Cookie auto-renewal
  portalHits = 0;
  channelModelsHits = 0;
  rotateNextKeepalive = true;
  const keepaliveRes = readJson(await httpReq(ADMIN_PORT, 'POST', '/api/keepalive', adminHeaders, '{}'));
  assert.equal(keepaliveRes.ok, true);
  assert.equal(keepaliveRes.webvpn.status, 'online');
  assert.equal(keepaliveRes.webvpn.portalOk, true);
  assert.equal(keepaliveRes.webvpn.channelOk, true);
  assert.ok(portalHits >= 1, 'Expected portal probe');
  assert.ok(channelModelsHits >= 1, 'Expected channel /v1/models probe');
  const savedAfterKeepalive = fs.readFileSync(tmpCookie, 'utf8');
  assert.ok(savedAfterKeepalive.includes(KEEPALIVE_ROTATED_TICKET), 'Expected .webvpn_cookie updated by keepalive Set-Cookie');
  console.log('[PASS] 3. Keepalive dual-path probe & Set-Cookie renewal verified');

  // 4. Interactive CDP login lifecycle (same-ticket activated -> auto saved & browser closed)
  const startRes = readJson(
    await httpReq(
      ADMIN_PORT,
      'POST',
      '/api/webvpn/login/start',
      adminHeaders,
      JSON.stringify({ loginUrl: `http://127.0.0.1:${MOCK_PORT}/`, mode: 'visible', timeoutMs: 20000 })
    )
  );
  assert.equal(startRes.ok, true);

  let finalLoginStatus = null;
  let lastPolledSt = null;
  for (let i = 0; i < 40; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
    const st = readJson(await httpReq(ADMIN_PORT, 'GET', '/api/webvpn/status', adminHeaders));
    lastPolledSt = st;
    if (st.login?.status === 'success' || st.login?.status === 'error') {
      finalLoginStatus = st;
      break;
    }
  }
  assert.ok(finalLoginStatus, `Expected login to finish, last status=${JSON.stringify(lastPolledSt?.login)} browser=${fs.readFileSync(mockBrowserStateFile, 'utf8')}`);
  assert.equal(finalLoginStatus.login.status, 'success', `Login failed: ${finalLoginStatus.login.message}`);
  let browserSt = JSON.parse(fs.readFileSync(mockBrowserStateFile, 'utf8'));
  for (let i = 0; i < 20 && !browserSt.closed; i += 1) {
    await new Promise((r) => setTimeout(r, 150));
    browserSt = JSON.parse(fs.readFileSync(mockBrowserStateFile, 'utf8'));
  }
  assert.ok(browserSt.polls >= 2, 'Expected same ticket to be re-verified until activated');
  assert.equal(browserSt.closed, true, 'Expected mock browser to be closed gracefully via CDP');
  const savedAfterLogin = fs.readFileSync(tmpCookie, 'utf8');
  assert.ok(savedAfterLogin.includes(SAME_TICKET), 'Expected activated same-ticket cookie persisted');
  assert.ok(!savedAfterLogin.includes(GUEST_TICKET), 'Guest cookie must never be persisted');
  console.log('[PASS] 4. Visible CDP login same-ticket activation & auto-close verified');

  // 5. Cancel active browser login
  fs.writeFileSync(
    mockBrowserStateFile,
    JSON.stringify({ mode: 'hang_guest', polls: 0, closed: false }),
    'utf8'
  );
  const startHang = readJson(
    await httpReq(
      ADMIN_PORT,
      'POST',
      '/api/webvpn/login/start',
      adminHeaders,
      JSON.stringify({ loginUrl: `http://127.0.0.1:${MOCK_PORT}/`, timeoutMs: 20000 })
    )
  );
  assert.equal(startHang.ok, true);
  await new Promise((r) => setTimeout(r, 400));
  const cancelRes = readJson(await httpReq(ADMIN_PORT, 'POST', '/api/webvpn/login/cancel', adminHeaders, '{}'));
  assert.equal(cancelRes.ok, true);
  assert.equal(cancelRes.login.status, 'cancelled');
  console.log('[PASS] 5. Active browser login cancel verified');

  // 6. Zero cookie leakage in stdout and /api/logs
  const logsData = readJson(await httpReq(ADMIN_PORT, 'GET', '/api/logs', adminHeaders));
  const combinedText = bridgeStdout.join('') + JSON.stringify(logsData);
  for (const secret of [INITIAL_TICKET, PROXY_ROTATED_TICKET, KEEPALIVE_ROTATED_TICKET, GUEST_TICKET, LOGIN_VALID_TICKET, SAME_TICKET]) {
    assert.ok(!combinedText.includes(secret), `Secret cookie leaked in logs/stdout: ${secret}`);
  }
  console.log('[PASS] 6. Zero secret cookie leakage in stdout & /api/logs');

  // 8. Persisted creds + headless CDP + secondary CAPTCHA modal flow
  const saveCredsRes = readJson(
    await httpReq(
      ADMIN_PORT,
      'POST',
      '/api/webvpn/creds',
      adminHeaders,
      JSON.stringify({ username: TEST_CAS_USER, password: TEST_CAS_PASS })
    )
  );
  assert.equal(saveCredsRes.ok, true);
  assert.equal(saveCredsRes.creds.configured, true);
  assert.equal(saveCredsRes.creds.passwordSet, true);
  assert.equal('password' in saveCredsRes.creds, false, 'Password must never be returned by API');

  const getCredsRes = readJson(await httpReq(ADMIN_PORT, 'GET', '/api/webvpn/creds', adminHeaders));
  assert.equal(getCredsRes.configured, true);
  assert.equal(getCredsRes.username, TEST_CAS_USER);
  assert.equal('password' in getCredsRes, false);

  fs.writeFileSync(
    mockBrowserStateFile,
    JSON.stringify({ mode: 'headless_captcha', polls: 0, closed: false, captchaSeq: 1, pageError: '' }),
    'utf8'
  );
  fs.writeFileSync(mockActivatedFile, JSON.stringify({ sameTicketActive: false, headlessActive: false }), 'utf8');

  const startHeadless = readJson(
    await httpReq(
      ADMIN_PORT,
      'POST',
      '/api/webvpn/login/start',
      adminHeaders,
      JSON.stringify({ loginUrl: `http://127.0.0.1:${MOCK_PORT}/`, mode: 'headless', timeoutMs: 20000 })
    )
  );
  assert.equal(startHeadless.ok, true);

  let captchaSt = null;
  for (let i = 0; i < 40; i += 1) {
    await new Promise((r) => setTimeout(r, 200));
    const st = readJson(await httpReq(ADMIN_PORT, 'GET', '/api/webvpn/status', adminHeaders));
    if (st.login?.status === 'waiting_captcha' || st.login?.status === 'error') {
      captchaSt = st;
      break;
    }
  }
  assert.ok(captchaSt, 'Expected headless login to reach waiting_captcha');
  assert.equal(captchaSt.login.status, 'waiting_captcha', `Headless error: ${captchaSt.login.message}`);
  assert.ok(captchaSt.login.captchaDataUrl.startsWith('data:image/png;base64,'));

  const refreshRes = readJson(await httpReq(ADMIN_PORT, 'POST', '/api/webvpn/login/refresh-captcha', adminHeaders, '{}'));
  assert.equal(refreshRes.ok, true);
  assert.ok(refreshRes.captchaDataUrl.startsWith('data:image/png;base64,'));

  const wrongRes = readJson(
    await httpReq(
      ADMIN_PORT,
      'POST',
      '/api/webvpn/login/submit-captcha',
      adminHeaders,
      JSON.stringify({ captcha: '0000' })
    )
  );
  assert.equal(wrongRes.ok, false);
  assert.equal(wrongRes.retryCaptcha, true);
  assert.ok(String(wrongRes.error).includes('验证码错误'));

  const rightRes = readJson(
    await httpReq(
      ADMIN_PORT,
      'POST',
      '/api/webvpn/login/submit-captcha',
      adminHeaders,
      JSON.stringify({ captcha: 'ABCD' })
    )
  );
  assert.equal(rightRes.ok, true);
  assert.equal(rightRes.status, 'success');
  assert.equal(rightRes.login.captchaDataUrl, '');

  const headlessBrowserSt = JSON.parse(fs.readFileSync(mockBrowserStateFile, 'utf8'));
  assert.equal(headlessBrowserSt.closed, true, 'Expected headless browser closed after login');
  const savedAfterHeadless = fs.readFileSync(tmpCookie, 'utf8');
  assert.ok(savedAfterHeadless.includes(HEADLESS_TICKET), 'Expected headless ticket saved');
  assert.ok(savedAfterHeadless.includes(`session=${AI4S_SSO_SESSION}`), 'Expected AI4S SSO session cookie captured');

  const logsAfterHeadless = readJson(await httpReq(ADMIN_PORT, 'GET', '/api/logs', adminHeaders));
  const combinedAfter = bridgeStdout.join('') + JSON.stringify(logsAfterHeadless);
  assert.ok(!combinedAfter.includes(TEST_CAS_PASS), 'Password must never leak in logs/stdout');
  assert.ok(!combinedAfter.includes(HEADLESS_TICKET), 'Headless ticket must never leak in logs/stdout');
  assert.ok(!combinedAfter.includes(AI4S_SSO_SESSION), 'AI4S SSO session cookie must never leak in logs/stdout');
  console.log('[PASS] 8. Persisted creds + headless CAPTCHA modal flow & zero password leakage verified');

  // 9. cURL parser extracts quota balanceUrl/method & filters static assets (.woff2)
  const curlApiRes = readJson(
    await httpReq(
      ADMIN_PORT,
      'POST',
      '/api/parse-curl',
      adminHeaders,
      JSON.stringify({
        curl: `curl 'https://webvpn.hfut.edu.cn${CHANNEL_PREFIX}/api/user/quota?v=1' -X POST --data '{}' -H 'cookie: wengine_vpn_ticketwebvpn_hfut_edu_cn=${LOGIN_VALID_TICKET}'`,
      })
    )
  );
  assert.equal(curlApiRes.ok, true);
  assert.equal(curlApiRes.hasBalanceUrl, true);
  assert.equal(curlApiRes.balanceUrl, '/api/user/quota?v=1');
  assert.equal(curlApiRes.balanceMethod, 'POST');

  const curlFontRes = readJson(
    await httpReq(
      ADMIN_PORT,
      'POST',
      '/api/parse-curl',
      adminHeaders,
      JSON.stringify({
        curl: `curl 'https://webvpn.hfut.edu.cn${CHANNEL_PREFIX}/static/AlibabaPuHuiTi-3-85-Bold.541b720d.woff2' -H 'cookie: wengine_vpn_ticketwebvpn_hfut_edu_cn=${LOGIN_VALID_TICKET}'`,
      })
    )
  );
  assert.equal(curlFontRes.ok, true);
  assert.equal(curlFontRes.hasBalanceUrl, false);
  assert.equal(curlFontRes.balanceUrl, '');
  console.log('[PASS] 9. cURL parser extracts quota URL/method & filters static .woff2');

  // 10. POST /api/quota/discover probes upstream & persists balanceUrl
  const discoverRes = readJson(
    await httpReq(
      ADMIN_PORT,
      'POST',
      '/api/quota/discover',
      adminHeaders,
      JSON.stringify({ save: true })
    )
  );
  assert.equal(discoverRes.ok, true);
  assert.equal(discoverRes.balanceUrl, '/api/user/quota');
  assert.equal(discoverRes.source, 'probe');
  assert.equal(discoverRes.quota.config.balanceUrl, '/api/user/quota');
  console.log('[PASS] 10. Quota endpoint auto-discovery & persistence verified');

  // 7. ADMIN_AUTH_ENABLED=false bypasses login while preserving Host/Origin CSRF checks
  const noAuthTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfut-noauth-test-'));
  const noAuthEnv = path.join(noAuthTmpDir, '.env');
  fs.writeFileSync(
    noAuthEnv,
    [
      'BRIDGE_HOST=127.0.0.1',
      'BRIDGE_PORT=28733',
      'ADMIN_HOST=127.0.0.1',
      'ADMIN_PORT=28734',
      'ADMIN_AUTH_ENABLED=false',
      `UPSTREAM_BASE_URL=http://127.0.0.1:${MOCK_PORT}${CHANNEL_PREFIX}`,
      `AI4S_API_KEY=${TEST_AI4S_KEY}`,
      `BRIDGE_TOKEN=${TEST_BRIDGE_TOKEN}`,
      'WEBVPN_KEEPALIVE_MINUTES=0',
      '',
    ].join('\n'),
    'utf8'
  );
  const noAuthBridge = spawn(process.execPath, [path.join(rootDir, 'bridge.mjs')], {
    env: {
      ...process.env,
      ENV_FILE: noAuthEnv,
      COOKIE_FILE: path.join(noAuthTmpDir, '.webvpn_cookie'),
      POOL_FILE: path.join(noAuthTmpDir, '.pool.json'),
      QUOTA_FILE: path.join(noAuthTmpDir, '.quota.json'),
      NO_OPEN_BROWSER: '1',
    },
    stdio: 'ignore',
  });
  try {
    for (let i = 0; i < 40; i += 1) {
      try {
        const h = await httpReq(28733, 'GET', '/health');
        if (h.status === 200) break;
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    const authCheck = readJson(await httpReq(28734, 'GET', '/api/auth/check'));
    assert.equal(authCheck.authenticated, true);
    assert.equal(authCheck.authEnabled, false);

    const statusNoAuth = await httpReq(28734, 'GET', '/api/status');
    assert.equal(statusNoAuth.status, 200);

    const webvpnNoAuth = await httpReq(28734, 'GET', '/api/webvpn/status');
    assert.equal(webvpnNoAuth.status, 200);

    const badHost = await httpReq(28734, 'GET', '/api/status', { Host: 'evil.com' });
    assert.equal(badHost.status, 403);

    const badOrigin = await httpReq(
      28734,
      'POST',
      '/api/webvpn/login/cancel',
      { 'Content-Type': 'application/json', Origin: 'https://evil.com' },
      '{}'
    );
    assert.equal(badOrigin.status, 403);
    console.log('[PASS] 7. ADMIN_AUTH_ENABLED=false bypasses login & keeps CSRF/Host guards');
  } finally {
    noAuthBridge.kill('SIGTERM');
    await new Promise((resolve) => noAuthBridge.once('exit', resolve));
    fs.rmSync(noAuthTmpDir, { recursive: true, force: true });
  }

  console.log('ALL WEBVPN INTEGRATION TESTS PASSED (10/10)');
} finally {
  bridge.kill('SIGTERM');
  await new Promise((resolve) => bridge.once('exit', resolve));
  await new Promise((resolve) => mockServer.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
