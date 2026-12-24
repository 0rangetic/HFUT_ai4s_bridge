import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ENV_FILE = path.resolve(process.env.ENV_FILE || path.join(__dirname, '.env'));
const MAX_BODY_BYTES = 25 * 1024 * 1024;
const MAX_LOGS = 50;

const AVAILABLE_MODELS = [
  'DeepSeek-V4.1-Flash',
  'GLM-5.3',
  'GLM-5.3-Flash',
  'Qwen3.8-Flash',
];

const ALLOWED_BRIDGE_POST_PATHS = new Set([
  '/v1/chat/completions',
  '/v1/messages',
  '/v1/responses',
]);

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

// ---------------- 工具函数 ----------------

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatTimestamp(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function maskSecret(val) {
  if (!val || typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '****';
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

function sha256Buf(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest();
}

function safeTokenEqual(candidate, expected) {
  if (!candidate || !expected) return false;
  return crypto.timingSafeEqual(sha256Buf(candidate), sha256Buf(expected));
}

function sanitizeModelName(raw) {
  if (typeof raw !== 'string') return '-';
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._:/-]/g, '');
  if (!cleaned) return '-';
  return cleaned.slice(0, 64);
}

function normalizeCookie(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.replace(/[\r\n]+/g, ' ').trim();
  if (!s) return '';
  if (/^cookie\s*:/i.test(s)) {
    s = s.replace(/^cookie\s*:\s*/i, '').trim();
  }
  if (!s) return '';
  if (!s.includes('=') && /^[a-zA-Z0-9._-]+$/.test(s)) {
    return `wengine_vpn_ticketwebvpn_hfut_edu_cn=${s}`;
  }
  return s;
}

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === '::1';
}

function parseEnvFile(filePath) {
  const result = {};
  if (!fs.existsSync(filePath)) return result;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

function formatEnvValue(val) {
  const s = String(val ?? '');
  if (/[\s#'"`]/.test(s)) {
    return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return s;
}

function writeFileAtomic(filePath, content, options = {}) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const mode = options?.mode;
  try {
    fs.writeFileSync(tmp, content, mode ? { encoding: 'utf8', mode } : 'utf8');
    if (mode && process.platform !== 'win32') {
      fs.chmodSync(tmp, mode);
    }
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function formatHostForUrl(host) {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

// ---------------- 配置管理 ----------------

function loadInitialConfig() {
  const fileEnv = parseEnvFile(ENV_FILE);
  const pick = (key, fallback = '') => {
    if (process.env[key] !== undefined) return process.env[key];
    if (fileEnv[key] !== undefined) return fileEnv[key];
    return fallback;
  };

  const cookieFileSetting =
    process.env.COOKIE_FILE ||
    pick('WEBVPN_COOKIE_FILE', '.webvpn_cookie');

  const resolvedCookieFile = path.isAbsolute(cookieFileSetting)
    ? cookieFileSetting
    : path.resolve(path.dirname(ENV_FILE), cookieFileSetting);

  const adminTokenFileSetting = process.env.ADMIN_TOKEN_FILE || pick('ADMIN_TOKEN_FILE', '.admin_token');
  const resolvedAdminTokenFile = path.isAbsolute(adminTokenFileSetting)
    ? adminTokenFileSetting
    : path.resolve(path.dirname(ENV_FILE), adminTokenFileSetting);

  return {
    bridgeHost: pick('BRIDGE_HOST', '127.0.0.1').trim(),
    bridgePort: Number(pick('BRIDGE_PORT', '18433')) || 18433,
    adminHost: pick('ADMIN_HOST', '127.0.0.1').trim(),
    adminPort: Number(pick('ADMIN_PORT', '18434')) || 18434,
    adminToken: pick('ADMIN_TOKEN', '').trim(),
    adminTokenFileSetting,
    adminTokenFilePath: resolvedAdminTokenFile,
    upstreamBaseUrl: pick('UPSTREAM_BASE_URL', 'http://172.31.243.207').trim().replace(/\/+$/, ''),
    ai4sApiKey: pick('AI4S_API_KEY', '').trim(),
    bridgeToken: pick('BRIDGE_TOKEN', '').trim(),
    envWebvpnCookie: normalizeCookie(pick('WEBVPN_COOKIE', '')),
    cookieFileSetting,
    cookieFilePath: resolvedCookieFile,
    keepaliveMinutes: Math.max(0, Number(pick('WEBVPN_KEEPALIVE_MINUTES', '10')) || 0),
    upstreamTimeoutMs: Math.max(1000, Number(pick('UPSTREAM_TIMEOUT_MS', '300000')) || 300000),
    allowXApiKey: String(pick('ALLOW_X_API_KEY', 'true')).toLowerCase() !== 'false',
  };
}

const config = loadInitialConfig();

if (!isLoopbackHost(config.bridgeHost)) {
  console.error(`[FATAL] 拒绝启动：手机端 BRIDGE_HOST=${config.bridgeHost} 仅允许 127.0.0.1 或 ::1。`);
  process.exit(1);
}
if (!isLoopbackHost(config.adminHost)) {
  console.error(`[FATAL] 拒绝启动：手机端 ADMIN_HOST=${config.adminHost} 仅允许 127.0.0.1 或 ::1。`);
  process.exit(1);
}

const adminTokenIsEphemeral = !config.adminToken;
const activeAdminToken = config.adminToken || `adm_${crypto.randomBytes(24).toString('hex')}`;
const adminSessionCookieValue = crypto
  .createHmac('sha256', activeAdminToken)
  .update('hfut-ai4s-admin-session-v1')
  .digest('hex');
const ADMIN_COOKIE_NAME = 'hfut_admin_session';

if (adminTokenIsEphemeral) {
  try {
    writeFileAtomic(config.adminTokenFilePath, `${activeAdminToken}\n`, { mode: 0o600 });
  } catch (err) {
    console.warn(`[WARN] 写入临时管理Token文件失败: ${err.message}`);
  }
}

let cachedFileCookie = '';
let cachedFileCookieMtime = -1;

function getActiveWebvpnCookie() {
  try {
    if (fs.existsSync(config.cookieFilePath)) {
      const stat = fs.statSync(config.cookieFilePath);
      if (stat.mtimeMs !== cachedFileCookieMtime) {
        cachedFileCookieMtime = stat.mtimeMs;
        cachedFileCookie = normalizeCookie(fs.readFileSync(config.cookieFilePath, 'utf8'));
      }
      if (cachedFileCookie) return cachedFileCookie;
    } else if (cachedFileCookieMtime !== -1) {
      cachedFileCookieMtime = -1;
      cachedFileCookie = '';
    }
  } catch {
    // 忽略瞬时读取错误，回退到 .env 中的 cookie
  }
  return config.envWebvpnCookie || '';
}

function isWebvpnUpstream() {
  try {
    const u = new URL(config.upstreamBaseUrl);
    return u.hostname.includes('webvpn') || u.pathname.includes('/http/');
  } catch {
    return false;
  }
}

function getWebvpnOrigin() {
  try {
    const u = new URL(config.upstreamBaseUrl);
    if (u.hostname.includes('webvpn') || u.pathname.includes('/http/')) {
      return u.origin;
    }
  } catch {
    // ignore
  }
  return 'https://webvpn.hfut.edu.cn';
}

function saveConfigPatch(patch) {
  if (typeof patch.upstreamBaseUrl === 'string' && patch.upstreamBaseUrl.trim()) {
    const cleaned = patch.upstreamBaseUrl.trim().replace(/\/+$/, '');
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('UPSTREAM_BASE_URL 必须以 http:// 或 https:// 开头');
    }
    config.upstreamBaseUrl = cleaned;
  }
  if (typeof patch.ai4sApiKey === 'string' && patch.ai4sApiKey.trim()) {
    config.ai4sApiKey = patch.ai4sApiKey.trim();
  }
  if (typeof patch.bridgeToken === 'string' && patch.bridgeToken.trim()) {
    config.bridgeToken = patch.bridgeToken.trim();
  }
  if (patch.keepaliveMinutes !== undefined && patch.keepaliveMinutes !== '') {
    const mins = Number(patch.keepaliveMinutes);
    if (!Number.isNaN(mins) && mins >= 0) {
      config.keepaliveMinutes = mins;
    }
  }
  if (patch.upstreamTimeoutMs !== undefined) {
    const ms = Number(patch.upstreamTimeoutMs);
    if (!Number.isNaN(ms) && ms >= 1000) {
      config.upstreamTimeoutMs = ms;
    }
  }
  if (typeof patch.allowXApiKey === 'boolean') {
    config.allowXApiKey = patch.allowXApiKey;
  }

  if (patch.clearWebvpnCookie === true) {
    config.envWebvpnCookie = '';
    cachedFileCookie = '';
    cachedFileCookieMtime = -1;
    if (fs.existsSync(config.cookieFilePath)) {
      fs.unlinkSync(config.cookieFilePath);
    }
  } else if (typeof patch.webvpnCookie === 'string' && patch.webvpnCookie.trim()) {
    const norm = normalizeCookie(patch.webvpnCookie);
    writeFileAtomic(config.cookieFilePath, norm + '\n');
    const stat = fs.statSync(config.cookieFilePath);
    cachedFileCookie = norm;
    cachedFileCookieMtime = stat.mtimeMs;
    config.envWebvpnCookie = '';
  }

  const envLines = [
    `BRIDGE_HOST=${formatEnvValue(config.bridgeHost)}`,
    `BRIDGE_PORT=${formatEnvValue(config.bridgePort)}`,
    `ADMIN_HOST=${formatEnvValue(config.adminHost)}`,
    `ADMIN_PORT=${formatEnvValue(config.adminPort)}`,
    `ADMIN_TOKEN=${formatEnvValue(config.adminToken)}`,
    `UPSTREAM_BASE_URL=${formatEnvValue(config.upstreamBaseUrl)}`,
    `AI4S_API_KEY=${formatEnvValue(config.ai4sApiKey)}`,
    `BRIDGE_TOKEN=${formatEnvValue(config.bridgeToken)}`,
    `WEBVPN_COOKIE=${formatEnvValue(config.envWebvpnCookie)}`,
    `WEBVPN_COOKIE_FILE=${formatEnvValue(config.cookieFileSetting)}`,
    `WEBVPN_KEEPALIVE_MINUTES=${formatEnvValue(config.keepaliveMinutes)}`,
    `UPSTREAM_TIMEOUT_MS=${formatEnvValue(config.upstreamTimeoutMs)}`,
    `ALLOW_X_API_KEY=${formatEnvValue(config.allowXApiKey)}`,
    '',
  ];
  writeFileAtomic(ENV_FILE, envLines.join('\n'));
  resetKeepaliveTimer();
}

// ---------------- 状态与日志 ----------------

const metrics = {
  startedAt: new Date().toISOString(),
  totalRequests: 0,
  successRequests: 0,
  errorRequests: 0,
  totalLatencyMs: 0,
};

const webvpnState = {
  status: 'unknown', // unknown | online | expired | error | unconfigured
  lastCheckedAt: null,
  lastHttpStatus: null,
  lastMessage: '尚未检测',
};

const logs = [];

function emitLog({ method, path: reqPath, model = '-', status, durationMs, kind = 'proxy' }) {
  const time = formatTimestamp();
  const entry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    time,
    method,
    path: reqPath,
    model,
    status,
    durationMs,
    kind,
  };
  logs.unshift(entry);
  if (logs.length > MAX_LOGS) logs.length = MAX_LOGS;
  console.log(`[${time}] ${method} ${reqPath} | model=${model} | status=${status} | ${durationMs}ms`);
}

// ---------------- HTTP 请求体与响应辅助 ----------------

function readRawBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        const err = new Error('PAYLOAD_TOO_LARGE');
        err.code = 'PAYLOAD_TOO_LARGE';
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function sendJson(res, statusCode, obj) {
  if (res.writableEnded) return;
  const body = JSON.stringify(obj);
  if (!res.headersSent) {
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
  }
  res.end(body);
}

// ---------------- WebVPN 保活心跳 ----------------

let keepaliveTimer = null;

async function runKeepaliveCheck() {
  const cookie = getActiveWebvpnCookie();
  if (!cookie) {
    webvpnState.status = isWebvpnUpstream() ? 'unconfigured' : 'unknown';
    webvpnState.lastCheckedAt = formatTimestamp();
    webvpnState.lastHttpStatus = null;
    webvpnState.lastMessage = isWebvpnUpstream() ? '未配置 WebVPN Cookie' : '当前为直连模式（未配置 Cookie）';
    return { ...webvpnState };
  }

  const origin = getWebvpnOrigin();
  const targetUrl = new URL('/', origin);
  const clientMod = targetUrl.protocol === 'https:' ? https : http;
  const started = Date.now();

  return new Promise((resolve) => {
    const req = clientMod.request(
      targetUrl,
      {
        method: 'GET',
        timeout: 15000,
        headers: {
          Host: targetUrl.host,
          Cookie: cookie,
          'Accept-Encoding': 'identity',
          'User-Agent': 'HFUT-AI4S-MobileBridge/1.0',
        },
      },
      (res) => {
        const status = res.statusCode || 0;
        const location = String(res.headers.location || '');
        const contentType = String(res.headers['content-type'] || '').toLowerCase();
        const chunks = [];
        let bytes = 0;

        res.on('data', (c) => {
          if (bytes < 4096) {
            chunks.push(c);
            bytes += c.length;
          }
        });

        res.on('end', () => {
          const durationMs = Date.now() - started;
          const preview = Buffer.concat(chunks).toString('utf8');
          const isRedirectLogin =
            (status >= 300 && status < 400) ||
            location.toLowerCase().includes('/login');
          const looksLikeLoginPage =
            contentType.includes('text/html') &&
            (preview.includes('cas/login') || preview.includes('统一身份认证'));

          webvpnState.lastCheckedAt = formatTimestamp();
          webvpnState.lastHttpStatus = status;

          if (isRedirectLogin || looksLikeLoginPage) {
            webvpnState.status = 'expired';
            webvpnState.lastMessage = `会话已过期 (HTTP ${status})，请更新 WebVPN Cookie`;
          } else if (status >= 200 && status < 300) {
            webvpnState.status = 'online';
            webvpnState.lastMessage = `会话有效 (HTTP ${status})`;
          } else {
            webvpnState.status = 'error';
            webvpnState.lastMessage = `保活异常 (HTTP ${status})`;
          }

          emitLog({
            method: 'KEEPALIVE',
            path: targetUrl.pathname,
            model: '-',
            status,
            durationMs,
            kind: 'keepalive',
          });
          resolve({ ...webvpnState });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('KEEPALIVE_TIMEOUT'));
    });

    req.on('error', (err) => {
      const durationMs = Date.now() - started;
      webvpnState.status = 'error';
      webvpnState.lastCheckedAt = formatTimestamp();
      webvpnState.lastHttpStatus = null;
      webvpnState.lastMessage = `保活连接失败: ${err.code || err.message}`;
      emitLog({
        method: 'KEEPALIVE',
        path: '/',
        model: '-',
        status: 502,
        durationMs,
        kind: 'keepalive',
      });
      resolve({ ...webvpnState });
    });

    req.end();
  });
}

function resetKeepaliveTimer() {
  if (keepaliveTimer) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
  if (config.keepaliveMinutes > 0) {
    keepaliveTimer = setInterval(() => {
      if (getActiveWebvpnCookie() || isWebvpnUpstream()) {
        runKeepaliveCheck().catch(() => {});
      }
    }, config.keepaliveMinutes * 60 * 1000);
    keepaliveTimer.unref();
  }
}

// ---------------- 转发桥核心服务 ----------------

function extractBridgeAuthToken(req) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match) return match[1].trim();
  }
  if (config.allowXApiKey) {
    const xKey = req.headers['x-api-key'];
    if (typeof xKey === 'string' && xKey.trim()) return xKey.trim();
  }
  return '';
}

async function handleBridgeRequest(req, res) {
  const started = Date.now();
  const reqUrl = new URL(req.url || '/', 'http://localhost');
  const pathname = reqUrl.pathname;
  const method = (req.method || 'GET').toUpperCase();

  // 1. 免鉴权健康检查
  if (method === 'GET' && pathname === '/health') {
    return sendJson(res, 200, {
      ok: true,
      mode: isWebvpnUpstream() ? 'webvpn' : 'direct',
      webvpnStatus: webvpnState.status,
    });
  }

  // 2. GET /v1/models（需鉴权，方便客户端拉取模型列表）
  if (method === 'GET' && pathname === '/v1/models') {
    const presentedToken = extractBridgeAuthToken(req);
    if (!safeTokenEqual(presentedToken, config.bridgeToken)) {
      const durationMs = Date.now() - started;
      metrics.totalRequests += 1;
      metrics.errorRequests += 1;
      emitLog({ method, path: pathname, model: '-', status: 401, durationMs });
      return sendJson(res, 401, {
        error: { type: 'unauthorized', message: 'Invalid or missing bearer token' },
      });
    }
    const durationMs = Date.now() - started;
    metrics.totalRequests += 1;
    metrics.successRequests += 1;
    emitLog({ method, path: pathname, model: '-', status: 200, durationMs });
    return sendJson(res, 200, {
      object: 'list',
      data: AVAILABLE_MODELS.map((id) => ({
        id,
        object: 'model',
        created: 1700000000,
        owned_by: 'hfut-ai4s',
      })),
    });
  }

  // 3. 路由白名单：其余仅放行 3 个 POST 接口
  if (method !== 'POST' || !ALLOWED_BRIDGE_POST_PATHS.has(pathname)) {
    const durationMs = Date.now() - started;
    emitLog({ method, path: pathname, model: '-', status: 404, durationMs });
    return sendJson(res, 404, { error: { type: 'not_found', message: 'Not Found' } });
  }

  // 4. Bearer Token 鉴权
  const presentedToken = extractBridgeAuthToken(req);
  if (!safeTokenEqual(presentedToken, config.bridgeToken)) {
    const durationMs = Date.now() - started;
    metrics.totalRequests += 1;
    metrics.errorRequests += 1;
    emitLog({ method, path: pathname, model: '-', status: 401, durationMs });
    return sendJson(res, 401, {
      error: { type: 'unauthorized', message: 'Invalid or missing bearer token' },
    });
  }

  // 5. 读取原始请求体
  let rawBody;
  try {
    rawBody = await readRawBody(req);
  } catch (err) {
    const status = err.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400;
    const durationMs = Date.now() - started;
    metrics.totalRequests += 1;
    metrics.errorRequests += 1;
    emitLog({ method, path: pathname, model: '-', status, durationMs });
    return sendJson(res, status, { error: { type: 'bad_request', message: err.message } });
  }

  let model = '-';
  try {
    if (rawBody.length > 0) {
      const parsed = JSON.parse(rawBody.toString('utf8'));
      model = sanitizeModelName(parsed?.model);
    }
  } catch {
    model = '-';
  }

  if (!config.ai4sApiKey) {
    const durationMs = Date.now() - started;
    metrics.totalRequests += 1;
    metrics.errorRequests += 1;
    emitLog({ method, path: pathname, model, status: 503, durationMs });
    return sendJson(res, 503, {
      error: {
        type: 'not_configured',
        message: '尚未配置AI4S_API_KEY，请在手机控制台或.env中填写',
      },
    });
  }

  // 6. 构造上游请求
  let targetUrl;
  try {
    targetUrl = new URL(`${config.upstreamBaseUrl}${pathname}${reqUrl.search}`);
  } catch {
    const durationMs = Date.now() - started;
    metrics.totalRequests += 1;
    metrics.errorRequests += 1;
    emitLog({ method, path: pathname, model, status: 502, durationMs });
    return sendJson(res, 502, {
      error: { type: 'invalid_upstream', message: 'Invalid UPSTREAM_BASE_URL' },
    });
  }

  const outHeaders = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const lower = k.toLowerCase();
    if (
      HOP_BY_HOP_HEADERS.has(lower) ||
      lower === 'host' ||
      lower === 'authorization' ||
      lower === 'x-api-key' ||
      lower === 'cookie' ||
      lower === 'accept-encoding' ||
      lower === 'content-length'
    ) {
      continue;
    }
    if (v !== undefined) outHeaders[lower] = v;
  }

  outHeaders.host = targetUrl.host;
  outHeaders.authorization = `Bearer ${config.ai4sApiKey}`;
  outHeaders['accept-encoding'] = 'identity';
  outHeaders['content-length'] = String(rawBody.length);

  const webvpnCookie = getActiveWebvpnCookie();
  if (webvpnCookie) {
    outHeaders.cookie = webvpnCookie;
  }

  const clientMod = targetUrl.protocol === 'https:' ? https : http;
  let finished = false;

  const finalizeMetric = (status) => {
    if (finished) return;
    finished = true;
    const durationMs = Date.now() - started;
    metrics.totalRequests += 1;
    metrics.totalLatencyMs += durationMs;
    if (status >= 200 && status < 400) {
      metrics.successRequests += 1;
    } else {
      metrics.errorRequests += 1;
    }
    emitLog({ method, path: pathname, model, status, durationMs });
  };

  const upstreamReq = clientMod.request(
    targetUrl,
    {
      method: 'POST',
      headers: outHeaders,
      timeout: config.upstreamTimeoutMs,
    },
    (upstreamRes) => {
      const upstreamStatus = upstreamRes.statusCode || 502;
      const upstreamCt = String(upstreamRes.headers['content-type'] || '').toLowerCase();

      const isRedirect = upstreamStatus >= 300 && upstreamStatus < 400;
      const isHtmlLogin = upstreamCt.includes('text/html');
      if (isRedirect || isHtmlLogin) {
        upstreamRes.destroy();
        webvpnState.status = 'expired';
        webvpnState.lastCheckedAt = formatTimestamp();
        webvpnState.lastHttpStatus = upstreamStatus;
        webvpnState.lastMessage = isRedirect
          ? `上游返回重定向 (${upstreamStatus})，WebVPN 会话可能已过期`
          : `上游返回 HTML 页面 (${upstreamStatus})，WebVPN 会话可能已过期`;
        finalizeMetric(502);
        return sendJson(res, 502, {
          error: {
            type: 'webvpn_session_expired',
            message: 'WebVPN会话已过期或被网关拦截，请打开 http://127.0.0.1:18434 更新Cookie',
          },
        });
      }

      const respHeaders = {};
      for (const [k, v] of Object.entries(upstreamRes.headers)) {
        const lower = k.toLowerCase();
        if (HOP_BY_HOP_HEADERS.has(lower)) continue;
        if (v !== undefined) respHeaders[k] = v;
      }

      if (upstreamCt.includes('text/event-stream')) {
        respHeaders['cache-control'] = 'no-cache';
        respHeaders['x-accel-buffering'] = 'no';
      }

      res.writeHead(upstreamStatus, respHeaders);
      if (typeof res.flushHeaders === 'function') res.flushHeaders();

      if (pathname === '/v1/responses' && upstreamCt.includes('text/event-stream')) {
        pipeResponsesWithTailRepair(
          upstreamRes,
          res,
          model,
          () => finalizeMetric(upstreamStatus),
          () => {
            finalizeMetric(502);
            if (!res.writableEnded) res.end();
          }
        );
        return;
      }

      upstreamRes.pipe(res);

      upstreamRes.on('end', () => {
        finalizeMetric(upstreamStatus);
      });

      upstreamRes.on('error', () => {
        finalizeMetric(502);
        if (!res.writableEnded) res.end();
      });
    }
  );

  res.on('close', () => {
    if (!res.writableEnded) {
      upstreamReq.destroy();
      finalizeMetric(499);
    }
  });

  upstreamReq.on('timeout', () => {
    upstreamReq.destroy(Object.assign(new Error('Upstream request timeout'), { code: 'ETIMEDOUT' }));
  });

  upstreamReq.on('error', (err) => {
    const isTimeout = err.code === 'ETIMEDOUT';
    finalizeMetric(502);
    if (!res.headersSent) {
      sendJson(res, 502, {
        error: {
          type: isTimeout ? 'upstream_timeout' : 'upstream_error',
          message: isTimeout
            ? `上游请求超时 (${Math.round(config.upstreamTimeoutMs / 1000)}s)`
            : `上游连接失败 (${err.code || 'ERROR'})`,
        },
      });
    } else if (!res.writableEnded) {
      res.end();
    }
  });

  upstreamReq.end(rawBody);
}

function pipeResponsesWithTailRepair(upstreamRes, res, fallbackModel, onDone, onErr) {
  let frameBuf = '';
  let responseId = '';
  let responseModel = fallbackModel || '';
  const completedItems = [];
  let sawValidCompleted = false;
  let brokenCompletedTail = '';

  const parseDataJson = (frame) => {
    const dataLines = frame
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trimStart());
    if (dataLines.length === 0) return null;
    const raw = dataLines.join('\n').trim();
    if (!raw || raw === '[DONE]') return null;
    try {
      return JSON.parse(raw);
    } catch {
      return undefined;
    }
  };

  const processFrame = (frame) => {
    if (!frame.trim()) return;
    const isCompletedEvent =
      /^event:\s*response\.completed\b/m.test(frame) ||
      frame.includes('"type":"response.completed"');
    const parsed = parseDataJson(frame);

    if (isCompletedEvent) {
      if (parsed && typeof parsed === 'object') {
        sawValidCompleted = true;
        if (!res.writableEnded) res.write(`${frame}\n\n`);
      } else {
        brokenCompletedTail += `\n${frame}`;
      }
      return;
    }

    if (parsed === undefined) {
      brokenCompletedTail += `\n${frame}`;
      return;
    }

    if (parsed && typeof parsed === 'object') {
      if (parsed.response?.id && !responseId) responseId = parsed.response.id;
      if (parsed.response?.model) responseModel = parsed.response.model;
      if (parsed.type === 'response.output_item.done' && parsed.item) {
        completedItems.push(parsed.item);
      }
    }

    if (!res.writableEnded) res.write(`${frame}\n\n`);
  };

  upstreamRes.on('data', (chunk) => {
    frameBuf += chunk.toString('utf8');
    const parts = frameBuf.split(/\r?\n\r?\n/);
    frameBuf = parts.pop() ?? '';
    for (const frame of parts) {
      processFrame(frame);
    }
  });

  upstreamRes.on('end', () => {
    if (frameBuf.trim()) {
      processFrame(frameBuf);
      frameBuf = '';
    }

    if (!sawValidCompleted && (responseId || completedItems.length > 0)) {
      const harvest = (name) => {
        const m = brokenCompletedTail.match(new RegExp(`"${name}":(\\d+)`));
        return m ? Number(m[1]) : 0;
      };
      const inputTokens = harvest('input_tokens');
      const outputTokens = harvest('output_tokens');
      const totalTokens = harvest('total_tokens') || inputTokens + outputTokens;

      const synthesized = {
        type: 'response.completed',
        sequence_number: 999,
        response: {
          id: responseId || `resp_${Date.now()}`,
          object: 'response',
          status: 'completed',
          model: responseModel || fallbackModel,
          output: completedItems,
          usage: {
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            total_tokens: totalTokens,
          },
        },
      };
      if (!res.writableEnded) {
        res.write(`event: response.completed\ndata: ${JSON.stringify(synthesized)}\n\n`);
      }
    }

    if (!res.writableEnded) res.end();
    onDone();
  });

  upstreamRes.on('error', () => {
    onErr();
  });
}

// ---------------- Cookie / cURL 解析 ----------------

function parseRawCookieOrCurl(raw) {
  const text = String(raw || '').trim();
  if (!text) return {};

  const normalized = text
    .replace(/\\\r?\n\s*/g, ' ')
    .replace(/`\r?\n\s*/g, ' ')
    .replace(/\^\r?\n\s*/g, ' ');

  let extractedUrl = '';
  const urlMatches = normalized.match(/https?:\/\/[^\s'"`]+/gi);
  if (urlMatches && urlMatches.length > 0) {
    extractedUrl = urlMatches[0].replace(/['"`]+$/, '');
  }

  let baseUrl = '';
  if (extractedUrl) {
    try {
      const u = new URL(extractedUrl);
      const wengineMatch = u.pathname.match(/^(\/(?:https?|http-\d+)\/[0-9a-fA-F]+)/);
      if (wengineMatch) {
        baseUrl = `${u.origin}${wengineMatch[1]}`;
      }
    } catch {
      // ignore invalid url
    }
  }

  let cookie = '';
  const cookieHeaderMatch =
    normalized.match(/(?:-H|--header)\s+['"]cookie\s*:\s*([^'"]+)['"]/i) ||
    normalized.match(/(?:-b|--cookie)\s+['"]([^'"]+)['"]/i) ||
    normalized.match(/New-Object\s+System\.Net\.Cookie\("([^"]+)"\s*,\s*"([^"]+)"/i);

  if (cookieHeaderMatch) {
    if (cookieHeaderMatch[2] !== undefined) {
      cookie = `${cookieHeaderMatch[1]}=${cookieHeaderMatch[2]}`;
    } else {
      cookie = cookieHeaderMatch[1];
    }
  } else {
    const ticketMatch = normalized.match(/wengine_vpn_ticketwebvpn_hfut_edu_cn=([a-zA-Z0-9._-]+)/);
    if (ticketMatch) {
      cookie = `wengine_vpn_ticketwebvpn_hfut_edu_cn=${ticketMatch[1]}`;
    } else if (!extractedUrl && !/^curl\s+/i.test(normalized)) {
      cookie = normalized;
    }
  }

  return {
    upstreamBaseUrl: baseUrl,
    webvpnCookie: normalizeCookie(cookie),
  };
}

// ---------------- 本地管理前端服务 ----------------

function getPublicStatus() {
  const avgLatencyMs =
    metrics.totalRequests > 0 ? Math.round(metrics.totalLatencyMs / metrics.totalRequests) : 0;
  const activeCookie = getActiveWebvpnCookie();

  return {
    bridge: {
      host: config.bridgeHost,
      port: config.bridgePort,
      localUrl: `http://${config.bridgeHost}:${config.bridgePort}`,
      v1Url: `http://${config.bridgeHost}:${config.bridgePort}/v1`,
      startedAt: metrics.startedAt,
      mode: isWebvpnUpstream() ? 'webvpn' : 'direct',
      models: AVAILABLE_MODELS,
    },
    config: {
      upstreamBaseUrl: config.upstreamBaseUrl,
      ai4sApiKeySet: Boolean(config.ai4sApiKey),
      ai4sApiKeyMasked: maskSecret(config.ai4sApiKey),
      bridgeTokenSet: Boolean(config.bridgeToken),
      bridgeTokenMasked: maskSecret(config.bridgeToken),
      webvpnCookieSet: Boolean(activeCookie),
      webvpnCookieMasked: maskSecret(activeCookie),
      keepaliveMinutes: config.keepaliveMinutes,
      upstreamTimeoutMs: config.upstreamTimeoutMs,
    },
    webvpn: { ...webvpnState },
    metrics: {
      totalRequests: metrics.totalRequests,
      successRequests: metrics.successRequests,
      errorRequests: metrics.errorRequests,
      avgLatencyMs,
    },
  };
}

function isAllowedLocalHostHeader(hostHeader, expectedPort = config.adminPort) {
  if (typeof hostHeader !== 'string') return false;
  const match = hostHeader.trim().match(/^(127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?$/i);
  if (!match) return false;
  const port = match[2] ? Number(match[2]) : 80;
  return port === Number(expectedPort);
}

function isAllowedLocalOrigin(originHeader, expectedPort = config.adminPort) {
  if (!originHeader) return true;
  const match = String(originHeader)
    .trim()
    .match(/^(https?):\/\/(127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?$/i);
  if (!match) return false;
  const port = match[3] ? Number(match[3]) : (match[1].toLowerCase() === 'https' ? 443 : 80);
  return port === Number(expectedPort);
}

function isAllowedSecFetchSite(secFetchSite) {
  if (!secFetchSite) return true;
  const normalized = String(secFetchSite).trim().toLowerCase();
  return normalized === 'same-origin' || normalized === 'none';
}

function isJsonContentType(contentTypeHeader) {
  return typeof contentTypeHeader === 'string' && /^application\/json(?:\s*;|$)/i.test(contentTypeHeader.trim());
}

function parseCookies(cookieHeader) {
  const out = {};
  if (typeof cookieHeader !== 'string' || !cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function isAdminAuthorized(req) {
  const xAdminToken = req.headers['x-admin-token'];
  if (typeof xAdminToken === 'string' && safeTokenEqual(xAdminToken.trim(), activeAdminToken)) {
    return true;
  }
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match && safeTokenEqual(match[1].trim(), activeAdminToken)) {
      return true;
    }
  }
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[ADMIN_COOKIE_NAME] && safeTokenEqual(cookies[ADMIN_COOKIE_NAME], adminSessionCookieValue)) {
    return true;
  }
  return false;
}

const ADMIN_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
<title>HFUT AI4S 手机保活桥</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #0f172a;
    --card: #1e293b;
    --border: #334155;
    --text: #f8fafc;
    --muted: #94a3b8;
    --accent: #38bdf8;
    --ok: #22c55e;
    --warn: #f59e0b;
    --err: #ef4444;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #f1f5f9;
      --card: #ffffff;
      --border: #cbd5e1;
      --text: #0f172a;
      --muted: #475569;
      --accent: #0284c7;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 14px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: var(--bg);
    color: var(--text);
    line-height: 1.5;
  }
  .wrap { max-width: 560px; margin: 0 auto; display: flex; flex-direction: column; gap: 12px; }
  .card {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 14px;
  }
  h1 { font-size: 18px; margin: 0 0 6px; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  h2 { font-size: 15px; margin: 0 0 10px; }
  .badge {
    font-size: 12px;
    padding: 3px 9px;
    border-radius: 999px;
    font-weight: 600;
    background: var(--border);
  }
  .badge.online { background: rgba(34,197,94,0.18); color: var(--ok); }
  .badge.expired { background: rgba(239,68,68,0.18); color: var(--err); }
  .badge.warn { background: rgba(245,158,11,0.18); color: var(--warn); }
  .meta { font-size: 13px; color: var(--muted); word-break: break-all; }
  .row { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
  button {
    border: 0;
    border-radius: 10px;
    padding: 10px 14px;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
    background: var(--accent);
    color: #fff;
  }
  button.secondary { background: transparent; color: var(--text); border: 1px solid var(--border); }
  button:disabled { opacity: 0.6; }
  textarea, input {
    width: 100%;
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 10px;
    font-size: 13px;
    background: transparent;
    color: var(--text);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  textarea { min-height: 76px; resize: vertical; }
  label { display: block; font-size: 12px; color: var(--muted); margin: 8px 0 4px; }
  code {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    background: rgba(148,163,184,0.16);
    padding: 2px 6px;
    border-radius: 6px;
    word-break: break-all;
  }
  .toast { font-size: 13px; margin-top: 8px; color: var(--accent); min-height: 20px; }
  .logs { font-family: ui-monospace, monospace; font-size: 12px; max-height: 220px; overflow: auto; display: flex; flex-direction: column; gap: 6px; }
  .log-item { padding: 6px 8px; border-radius: 8px; background: rgba(148,163,184,0.08); }
  details summary { cursor: pointer; font-weight: 600; font-size: 14px; }
</style>
</head>
<body>
<div class="wrap">
  <div id="authCard" class="card" style="display:none;">
    <h2>管理员验证</h2>
    <div class="meta">请输入管理 Token。未设置 <code>ADMIN_TOKEN</code> 时，请查看启动日志登录链接或 <code>.admin_token</code> 文件。</div>
    <label for="adminTokenInput">管理 Token</label>
    <input id="adminTokenInput" type="password" autocomplete="current-password" placeholder="adm_... 或 ADMIN_TOKEN">
    <div class="row">
      <button id="adminLoginBtn" type="button">验证进入</button>
    </div>
    <div id="authToast" class="toast"></div>
  </div>
  <div id="mainContent" style="display:flex;flex-direction:column;gap:12px;">
  <div class="card">
    <h1><span>合工大 AI4S 手机保活桥</span><span id="statusBadge" class="badge">检测中</span></h1>
    <div id="statusDesc" class="meta">正在读取状态...</div>
    <div id="metricsDesc" class="meta" style="margin-top:4px;"></div>
    <div class="row">
      <button id="keepaliveBtn" type="button">立即保活检测</button>
      <button id="refreshBtn" class="secondary" type="button">刷新状态</button>
    </div>
  </div>

  <div class="card">
    <h2>客户端接入信息</h2>
    <div class="meta">Base URL：<code id="v1Url">http://127.0.0.1:18433/v1</code></div>
    <div class="meta" style="margin-top:4px;">API Key：<span id="tokenMask">-</span></div>
    <div class="meta" style="margin-top:4px;">可用模型：<code id="modelList">-</code></div>
    <div class="row">
      <button id="copyUrlBtn" class="secondary" type="button">复制 Base URL</button>
      <button id="copyModelsBtn" class="secondary" type="button">复制模型名</button>
    </div>
  </div>

  <div class="card">
    <h2>一键更新 WebVPN Cookie</h2>
    <div class="meta">支持粘贴纯 ticket 值、<code>Cookie:</code> 请求头或浏览器复制的 cURL。</div>
    <textarea id="cookieInput" placeholder="粘贴 wengine_vpn_ticketwebvpn_hfut_edu_cn=... 或 cURL"></textarea>
    <div class="row">
      <button id="saveCookieBtn" type="button">保存并立即检测</button>
      <button id="copyBookmarkBtn" class="secondary" type="button">复制提取书签脚本</button>
    </div>
    <div class="meta" style="margin-top:8px;">手机浏览器提取技巧：把书签脚本存为书签，登录 WebVPN 后在地址栏点该书签即可弹出当前 Cookie 复制。</div>
    <div id="toast" class="toast"></div>
  </div>

  <div class="card">
    <details>
      <summary>高级配置（仅需修改时展开）</summary>
      <label for="upstreamInput">UPSTREAM_BASE_URL</label>
      <input id="upstreamInput" type="text" placeholder="https://webvpn.hfut.edu.cn/http/...">
      <label for="ai4sKeyInput">AI4S_API_KEY（留空则保持不变）</label>
      <input id="ai4sKeyInput" type="password" placeholder="保持现有密钥不变">
      <label for="bridgeTokenInput">BRIDGE_TOKEN（留空则保持不变）</label>
      <input id="bridgeTokenInput" type="password" placeholder="保持现有Token不变">
      <label for="keepaliveMinInput">保活间隔（分钟，0为关闭）</label>
      <input id="keepaliveMinInput" type="number" min="0" step="1">
      <div class="row">
        <button id="saveAdvBtn" type="button">保存高级配置</button>
      </div>
    </details>
  </div>

  <div class="card">
    <h2>最近日志（最多20条）</h2>
    <div id="logsBox" class="logs"><div class="meta">暂无日志</div></div>
  </div>
  </div>
</div>

<script>
const BOOKMARKLET = "javascript:prompt('复制WebVPN Cookie',document.cookie)";
const $ = (id) => document.getElementById(id);

function setToast(msg) { $('toast').textContent = msg || ''; }
function showAuth(msg) {
  $('authCard').style.display = 'block';
  $('mainContent').style.display = 'none';
  $('authToast').textContent = msg || '';
}
function hideAuth() {
  $('authCard').style.display = 'none';
  $('mainContent').style.display = 'flex';
  $('authToast').textContent = '';
}

async function copyText(txt, label) {
  try {
    await navigator.clipboard.writeText(txt);
    setToast('已复制' + label);
  } catch {
    prompt('请手动复制' + label, txt);
  }
}

function render(data) {
  const s = data.status;
  const w = s.webvpn;
  const badge = $('statusBadge');
  badge.textContent = w.status || 'unknown';
  badge.className = 'badge ' + (w.status === 'online' ? 'online' : (w.status === 'expired' || w.status === 'error' ? 'expired' : 'warn'));
  $('statusDesc').textContent = (w.lastMessage || '') + (w.lastCheckedAt ? ' · 上次检测: ' + w.lastCheckedAt : '');
  $('metricsDesc').textContent = '请求 ' + s.metrics.totalRequests + ' 次（成功 ' + s.metrics.successRequests + ' / 失败 ' + s.metrics.errorRequests + '） · Cookie: ' + (s.config.webvpnCookieMasked || '未配置');
  $('v1Url').textContent = s.bridge.v1Url;
  $('tokenMask').textContent = s.config.bridgeTokenSet ? s.config.bridgeTokenMasked : '未配置';
  $('modelList').textContent = (s.bridge.models || []).join(', ');
  if (!$('upstreamInput').value) $('upstreamInput').value = s.config.upstreamBaseUrl || '';
  if (!$('keepaliveMinInput').value) $('keepaliveMinInput').value = String(s.config.keepaliveMinutes ?? 10);

  const box = $('logsBox');
  if (!data.logs || data.logs.length === 0) {
    box.innerHTML = '<div class="meta">暂无日志</div>';
  } else {
    box.innerHTML = data.logs.map((l) =>
      '<div class="log-item">' + l.time + ' · <b>' + l.method + '</b> ' + l.path + ' · ' + l.model + ' · HTTP ' + l.status + ' (' + l.durationMs + 'ms)</div>'
    ).join('');
  }
}

async function fetchStatus() {
  const r = await fetch('/api/status');
  if (r.status === 401) {
    showAuth('管理员登录已失效，请重新输入管理 Token');
    return;
  }
  render(await r.json());
}

$('adminLoginBtn').onclick = async () => {
  const token = $('adminTokenInput').value.trim();
  if (!token) return ($('authToast').textContent = '请输入管理 Token');
  try {
    const r = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || '验证失败');
    $('adminTokenInput').value = '';
    hideAuth();
    await fetchStatus();
  } catch (e) {
    $('authToast').textContent = e.message;
  }
};

$('refreshBtn').onclick = () => fetchStatus().catch((e) => setToast(e.message));
$('keepaliveBtn').onclick = async () => {
  $('keepaliveBtn').disabled = true;
  setToast('正在检测 WebVPN...');
  try {
    const r = await fetch('/api/keepalive', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (r.status === 401) return showAuth('管理员登录已失效，请重新输入管理 Token');
    const j = await r.json();
    setToast(j.webvpn?.lastMessage || '检测完成');
    await fetchStatus();
  } catch (e) {
    setToast('检测失败: ' + e.message);
  } finally {
    $('keepaliveBtn').disabled = false;
  }
};

$('saveCookieBtn').onclick = async () => {
  const val = $('cookieInput').value.trim();
  if (!val) return setToast('请先粘贴 Cookie 或 cURL');
  $('saveCookieBtn').disabled = true;
  try {
    const r = await fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rawCookieOrCurl: val, checkNow: true }),
    });
    if (r.status === 401) return showAuth('管理员登录已失效，请重新输入管理 Token');
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || '保存失败');
    $('cookieInput').value = '';
    setToast('已热保存！' + (j.webvpn?.lastMessage || ''));
    await fetchStatus();
  } catch (e) {
    setToast('保存失败: ' + e.message);
  } finally {
    $('saveCookieBtn').disabled = false;
  }
};

$('saveAdvBtn').onclick = async () => {
  const payload = {
    upstreamBaseUrl: $('upstreamInput').value.trim(),
    keepaliveMinutes: $('keepaliveMinInput').value.trim(),
  };
  if ($('ai4sKeyInput').value.trim()) payload.ai4sApiKey = $('ai4sKeyInput').value.trim();
  if ($('bridgeTokenInput').value.trim()) payload.bridgeToken = $('bridgeTokenInput').value.trim();
  try {
    const r = await fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (r.status === 401) return showAuth('管理员登录已失效，请重新输入管理 Token');
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || '保存失败');
    $('ai4sKeyInput').value = '';
    $('bridgeTokenInput').value = '';
    setToast('高级配置已保存并热生效');
    await fetchStatus();
  } catch (e) {
    setToast('保存失败: ' + e.message);
  }
};

$('copyUrlBtn').onclick = () => copyText($('v1Url').textContent, ' Base URL');
$('copyModelsBtn').onclick = () => copyText($('modelList').textContent, '模型列表');
$('copyBookmarkBtn').onclick = () => copyText(BOOKMARKLET, '书签脚本');

async function bootstrap() {
  const params = new URLSearchParams(window.location.search);
  const authError = params.get('auth_error') === '1';
  if (authError) {
    params.delete('auth_error');
    const qs = params.toString();
    window.history.replaceState({}, '', window.location.pathname + (qs ? '?' + qs : ''));
  }
  try {
    const r = await fetch('/api/auth/check');
    const j = await r.json().catch(() => ({}));
    if (j.authenticated) {
      hideAuth();
      return fetchStatus();
    }
  } catch {}
  showAuth(authError ? '登录链接中的管理 Token 无效，请重新输入' : '');
}
bootstrap();
</script>
</body>
</html>`;

async function handleAdminRequest(req, res) {
  const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
  const pathname = reqUrl.pathname;
  const method = (req.method || 'GET').toUpperCase();

  if (!isAllowedLocalHostHeader(req.headers.host || '')) {
    return sendJson(res, 403, { error: 'Forbidden host' });
  }
  if (method !== 'GET' && method !== 'HEAD') {
    if (!isAllowedLocalOrigin(req.headers.origin || '')) {
      return sendJson(res, 403, { error: 'Forbidden origin' });
    }
    if (!isAllowedSecFetchSite(req.headers['sec-fetch-site'])) {
      return sendJson(res, 403, { error: 'Forbidden cross-origin request' });
    }
    if (pathname.startsWith('/api/') && !isJsonContentType(req.headers['content-type'])) {
      return sendJson(res, 415, { error: 'Content-Type must be application/json' });
    }
  }

  if (method === 'GET' && pathname === '/' && reqUrl.searchParams.has('token')) {
    const candidate = reqUrl.searchParams.get('token') || '';
    if (safeTokenEqual(candidate.trim(), activeAdminToken)) {
      res.writeHead(302, {
        Location: '/',
        'Set-Cookie': `${ADMIN_COOKIE_NAME}=${adminSessionCookieValue}; HttpOnly; SameSite=Strict; Path=/`,
        'Cache-Control': 'no-store',
      });
      return res.end();
    }
    res.writeHead(302, {
      Location: '/?auth_error=1',
      'Cache-Control': 'no-store',
    });
    return res.end();
  }

  if (method === 'GET' && pathname === '/api/auth/check') {
    return sendJson(res, 200, { authenticated: isAdminAuthorized(req) });
  }

  if (method === 'POST' && pathname === '/api/auth/login') {
    try {
      const raw = await readRawBody(req, 65536);
      const body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      const candidate = typeof body.token === 'string' ? body.token.trim() : '';
      if (!safeTokenEqual(candidate, activeAdminToken)) {
        return sendJson(res, 401, { ok: false, error: '管理 Token 无效' });
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Set-Cookie': `${ADMIN_COOKIE_NAME}=${adminSessionCookieValue}; HttpOnly; SameSite=Strict; Path=/`,
      });
      return res.end(JSON.stringify({ ok: true }));
    } catch {
      return sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
    }
  }

  if (method === 'POST' && pathname === '/api/auth/logout') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Set-Cookie': `${ADMIN_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
    });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (pathname.startsWith('/api/') && !isAdminAuthorized(req)) {
    return sendJson(res, 401, { error: 'Admin authentication required', authRequired: true });
  }

  if (method === 'GET' && pathname === '/') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    return res.end(ADMIN_HTML);
  }

  if (method === 'GET' && pathname === '/api/status') {
    return sendJson(res, 200, {
      status: getPublicStatus(),
      logs: logs.slice(0, 20),
    });
  }

  if (method === 'POST' && pathname === '/api/keepalive') {
    const webvpn = await runKeepaliveCheck();
    return sendJson(res, 200, {
      ok: true,
      webvpn,
      status: getPublicStatus(),
    });
  }

  if (method === 'POST' && pathname === '/api/config') {
    let body;
    try {
      const raw = await readRawBody(req, 1024 * 1024);
      body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
    } catch {
      return sendJson(res, 400, { error: 'Invalid JSON body' });
    }

    const patch = { ...body };
    if (typeof body.rawCookieOrCurl === 'string' && body.rawCookieOrCurl.trim()) {
      const parsed = parseRawCookieOrCurl(body.rawCookieOrCurl);
      if (parsed.webvpnCookie) patch.webvpnCookie = parsed.webvpnCookie;
      if (parsed.upstreamBaseUrl && !patch.upstreamBaseUrl) {
        patch.upstreamBaseUrl = parsed.upstreamBaseUrl;
      }
      if (!patch.webvpnCookie) {
        return sendJson(res, 400, { error: '未能从输入中识别出有效 Cookie' });
      }
    }

    try {
      saveConfigPatch(patch);
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }

    let webvpn = { ...webvpnState };
    if (body.checkNow) {
      webvpn = await runKeepaliveCheck();
    }
    return sendJson(res, 200, {
      ok: true,
      webvpn,
      status: getPublicStatus(),
    });
  }

  return sendJson(res, 404, { error: 'Not Found' });
}

// ---------------- 启动服务 ----------------

const bridgeServer = http.createServer((req, res) => {
  handleBridgeRequest(req, res).catch((err) => {
    console.error('[BRIDGE ERROR]', err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: { type: 'internal_error', message: 'Internal server error' } });
    } else if (!res.writableEnded) {
      res.end();
    }
  });
});

const adminServer = http.createServer((req, res) => {
  handleAdminRequest(req, res).catch((err) => {
    console.error('[ADMIN ERROR]', err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: 'Internal server error' });
    } else if (!res.writableEnded) {
      res.end();
    }
  });
});

bridgeServer.listen(config.bridgePort, config.bridgeHost, () => {
  console.log(`[BRIDGE] 转发桥已启动: http://${formatHostForUrl(config.bridgeHost)}:${config.bridgePort}`);
  console.log(`[BRIDGE] 上游模式: ${isWebvpnUpstream() ? 'WebVPN' : '直连'} (${config.upstreamBaseUrl})`);
});

adminServer.listen(config.adminPort, config.adminHost, () => {
  const adminBaseUrl = `http://${formatHostForUrl(config.adminHost)}:${config.adminPort}`;
  console.log(`[ADMIN] 手机控制台已启动: ${adminBaseUrl}`);
  if (adminTokenIsEphemeral) {
    console.log(`[ADMIN] 一次性登录链接: ${adminBaseUrl}/?token=${activeAdminToken}`);
    console.log(`[ADMIN] 管理Token已写入: ${config.adminTokenFilePath}`);
  } else {
    console.log('[ADMIN] 手机控制台鉴权已启用（使用配置的 ADMIN_TOKEN）');
  }
});

resetKeepaliveTimer();
if (process.env.DISABLE_STARTUP_KEEPALIVE !== '1') {
  setTimeout(() => {
    if (getActiveWebvpnCookie() || isWebvpnUpstream()) {
      runKeepaliveCheck().catch(() => {});
    }
  }, 2000).unref();
}

function shutdown() {
  if (keepaliveTimer) clearInterval(keepaliveTimer);
  if (adminTokenIsEphemeral) {
    try {
      if (fs.existsSync(config.adminTokenFilePath)) {
        fs.unlinkSync(config.adminTokenFilePath);
      }
    } catch {
      // ignore cleanup error
    }
  }
  bridgeServer.close();
  adminServer.close();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
