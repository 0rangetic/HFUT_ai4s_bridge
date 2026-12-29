import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createQuotaGuard, estimateRequestTokens } from './plugins/quota-guard.mjs';
import { createTokenBurner } from './plugins/token-burner.mjs';
import {
  createWebvpnSessionManager,
  isStaticAssetPath,
  extractBalanceEndpointFromUrl,
} from './plugins/webvpn-session.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ENV_FILE = path.resolve(process.env.ENV_FILE || path.join(__dirname, '.env'));
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY_BYTES = 25 * 1024 * 1024;
const MAX_LOGS = 200;

const upstreamHttpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 32,
  keepAliveMsecs: 30000,
});

const upstreamHttpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 32,
  keepAliveMsecs: 30000,
});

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

const CLASH_RULES_SNIPPET = `prepend-rules:
  - DOMAIN-SUFFIX,hfut.edu.cn,DIRECT
  - IP-CIDR,172.31.243.207/32,DIRECT,no-resolve
  - IP-CIDR,172.31.0.0/16,DIRECT,no-resolve
  - IP-CIDR,210.45.240.0/20,DIRECT,no-resolve
  - IP-CIDR,222.195.0.0/16,DIRECT,no-resolve`;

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

function isValidBridgeHost(host) {
  if (host === '127.0.0.1' || host === '::1') return true;
  return /^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(host);
}

function isValidAdminHost(host) {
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

  const poolFileSetting = process.env.POOL_FILE || pick('POOL_FILE', '.pool.json');
  const resolvedPoolFile = path.isAbsolute(poolFileSetting)
    ? poolFileSetting
    : path.resolve(path.dirname(ENV_FILE), poolFileSetting);

  const quotaFileSetting = process.env.QUOTA_FILE || pick('QUOTA_FILE', '.quota.json');
  const resolvedQuotaFile = path.isAbsolute(quotaFileSetting)
    ? quotaFileSetting
    : path.resolve(path.dirname(ENV_FILE), quotaFileSetting);

  const burnerFileSetting = process.env.BURNER_FILE || pick('BURNER_FILE', '.burner.json');
  const resolvedBurnerFile = path.isAbsolute(burnerFileSetting)
    ? burnerFileSetting
    : path.resolve(path.dirname(ENV_FILE), burnerFileSetting);

  const adminTokenFileSetting = process.env.ADMIN_TOKEN_FILE || pick('ADMIN_TOKEN_FILE', '.admin_token');
  const resolvedAdminTokenFile = path.isAbsolute(adminTokenFileSetting)
    ? adminTokenFileSetting
    : path.resolve(path.dirname(ENV_FILE), adminTokenFileSetting);

  const credsFileSetting = process.env.WEBVPN_CREDS_FILE || pick('WEBVPN_CREDS_FILE', '.webvpn_creds.json');
  const resolvedCredsFile = path.isAbsolute(credsFileSetting)
    ? credsFileSetting
    : path.resolve(path.dirname(ENV_FILE), credsFileSetting);

  return {
    bridgeHost: pick('BRIDGE_HOST', '127.0.0.1').trim(),
    bridgePort: Number(pick('BRIDGE_PORT', '18433')) || 18433,
    adminHost: pick('ADMIN_HOST', '127.0.0.1').trim(),
    adminPort: Number(pick('ADMIN_PORT', '18434')) || 18434,
    adminAuthEnabled: String(pick('ADMIN_AUTH_ENABLED', 'true')).toLowerCase() !== 'false',
    adminToken: pick('ADMIN_TOKEN', '').trim(),
    adminTokenFileSetting,
    adminTokenFilePath: resolvedAdminTokenFile,
    upstreamBaseUrl: pick('UPSTREAM_BASE_URL', 'http://172.31.243.207').trim().replace(/\/+$/, ''),
    ai4sApiKey: pick('AI4S_API_KEY', '').trim(),
    bridgeToken: pick('BRIDGE_TOKEN', '').trim(),
    envWebvpnCookie: normalizeCookie(pick('WEBVPN_COOKIE', '')),
    cookieFileSetting,
    cookieFilePath: resolvedCookieFile,
    credsFilePath: resolvedCredsFile,
    poolFilePath: resolvedPoolFile,
    quotaFilePath: resolvedQuotaFile,
    burnerFilePath: resolvedBurnerFile,
    keepaliveMinutes: Math.max(0, Number(pick('WEBVPN_KEEPALIVE_MINUTES', '10')) || 0),
    upstreamTimeoutMs: Math.max(1000, Number(pick('UPSTREAM_TIMEOUT_MS', '300000')) || 300000),
    allowXApiKey: String(pick('ALLOW_X_API_KEY', 'true')).toLowerCase() !== 'false',
    thinkingMode: ['default', 'off', 'on'].includes(pick('THINKING_MODE', 'default').trim())
      ? pick('THINKING_MODE', 'default').trim()
      : 'default',
    contextTrimEnabled: String(pick('CONTEXT_TRIM_ENABLED', 'false')).toLowerCase() === 'true',
    contextMaxMessages: Math.min(200, Math.max(2, Number(pick('CONTEXT_MAX_MESSAGES', '10')) || 10)),
    tailscalePublicUrl: pick('TAILSCALE_PUBLIC_URL', 'https://your-node.tailxxxxx.ts.net:8443').trim().replace(/\/+$/, ''),
  };
}

const config = loadInitialConfig();

if (!isValidBridgeHost(config.bridgeHost)) {
  console.error(`[FATAL] 拒绝启动：BRIDGE_HOST=${config.bridgeHost} 不安全。仅允许 127.0.0.1 / ::1 / 100.x.x.x。`);
  process.exit(1);
}
if (!isValidAdminHost(config.adminHost)) {
  console.error(`[FATAL] 拒绝启动：ADMIN_HOST=${config.adminHost} 仅允许 127.0.0.1 或 ::1。`);
  process.exit(1);
}

const adminTokenIsEphemeral = !config.adminToken;
const activeAdminToken = config.adminToken || `adm_${crypto.randomBytes(24).toString('hex')}`;
const INTERNAL_BURNER_SECRET = crypto.randomBytes(24).toString('hex');
const adminSessionCookieValue = crypto
  .createHmac('sha256', activeAdminToken)
  .update('hfut-ai4s-admin-session-v1')
  .digest('hex');
const ADMIN_COOKIE_NAME = 'hfut_admin_session';

if (config.adminAuthEnabled && adminTokenIsEphemeral) {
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
    // 忽略瞬时读取错误，回退到内存或 .env 中的 cookie
  }
  return config.envWebvpnCookie || '';
}

function saveWebvpnCookie(rawCookie) {
  const norm = normalizeCookie(rawCookie);
  if (!norm) return '';
  writeFileAtomic(config.cookieFilePath, norm + '\n');
  const stat = fs.statSync(config.cookieFilePath);
  cachedFileCookie = norm;
  cachedFileCookieMtime = stat.mtimeMs;
  config.envWebvpnCookie = '';
  return norm;
}

const WENGINE_PREFIX_RE = /^(\/(?:https?|http-\d+)\/[0-9a-fA-F]+)/;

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
    if (parsed.hostname.includes('webvpn') && !WENGINE_PREFIX_RE.test(parsed.pathname)) {
      throw new Error('WebVPN 上游地址必须包含 /http/<映射串> 路径前缀，不能只填裸域名');
    }
    config.upstreamBaseUrl = cleaned;
  }
  if (typeof patch.ai4sApiKey === 'string' && patch.ai4sApiKey.trim()) {
    config.ai4sApiKey = patch.ai4sApiKey.trim();
  }
  if (typeof patch.bridgeToken === 'string' && patch.bridgeToken.trim()) {
    config.bridgeToken = patch.bridgeToken.trim();
  }
  if (patch.keepaliveMinutes !== undefined) {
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
  if (typeof patch.thinkingMode === 'string' && ['default', 'off', 'on'].includes(patch.thinkingMode)) {
    config.thinkingMode = patch.thinkingMode;
  }
  if (typeof patch.contextTrimEnabled === 'boolean') {
    config.contextTrimEnabled = patch.contextTrimEnabled;
  }
  if (patch.contextMaxMessages !== undefined) {
    const maxMsgs = Number(patch.contextMaxMessages);
    if (!Number.isNaN(maxMsgs)) {
      config.contextMaxMessages = Math.min(200, Math.max(2, Math.round(maxMsgs)));
    }
  }
  if (typeof patch.tailscalePublicUrl === 'string' && patch.tailscalePublicUrl.trim()) {
    config.tailscalePublicUrl = patch.tailscalePublicUrl.trim().replace(/\/+$/, '');
  }

  if (patch.clearWebvpnCookie === true) {
    config.envWebvpnCookie = '';
    cachedFileCookie = '';
    cachedFileCookieMtime = -1;
    if (fs.existsSync(config.cookieFilePath)) {
      fs.unlinkSync(config.cookieFilePath);
    }
  } else if (typeof patch.webvpnCookie === 'string' && patch.webvpnCookie.trim()) {
    saveWebvpnCookie(patch.webvpnCookie);
  }

  const envLines = [
    `BRIDGE_HOST=${formatEnvValue(config.bridgeHost)}`,
    `BRIDGE_PORT=${formatEnvValue(config.bridgePort)}`,
    `ADMIN_HOST=${formatEnvValue(config.adminHost)}`,
    `ADMIN_PORT=${formatEnvValue(config.adminPort)}`,
    `ADMIN_AUTH_ENABLED=${formatEnvValue(config.adminAuthEnabled)}`,
    `ADMIN_TOKEN=${formatEnvValue(config.adminToken)}`,
    `UPSTREAM_BASE_URL=${formatEnvValue(config.upstreamBaseUrl)}`,
    `AI4S_API_KEY=${formatEnvValue(config.ai4sApiKey)}`,
    `BRIDGE_TOKEN=${formatEnvValue(config.bridgeToken)}`,
    `WEBVPN_COOKIE=${formatEnvValue(config.envWebvpnCookie)}`,
    `WEBVPN_COOKIE_FILE=${formatEnvValue(config.cookieFileSetting)}`,
    `WEBVPN_KEEPALIVE_MINUTES=${formatEnvValue(config.keepaliveMinutes)}`,
    `UPSTREAM_TIMEOUT_MS=${formatEnvValue(config.upstreamTimeoutMs)}`,
    `ALLOW_X_API_KEY=${formatEnvValue(config.allowXApiKey)}`,
    `THINKING_MODE=${formatEnvValue(config.thinkingMode)}`,
    `CONTEXT_TRIM_ENABLED=${formatEnvValue(config.contextTrimEnabled)}`,
    `CONTEXT_MAX_MESSAGES=${formatEnvValue(config.contextMaxMessages)}`,
    `TAILSCALE_PUBLIC_URL=${formatEnvValue(config.tailscalePublicUrl)}`,
    '',
  ];
  writeFileAtomic(ENV_FILE, envLines.join('\n'));
  resetKeepaliveTimer();
}

// ---------------- 状态、日志与 SSE 广播 ----------------

const metrics = {
  startedAt: new Date().toISOString(),
  totalRequests: 0,
  successRequests: 0,
  errorRequests: 0,
  totalLatencyMs: 0,
};

function loadWebvpnCreds() {
  try {
    if (!fs.existsSync(config.credsFilePath)) return { username: '', password: '' };
    const parsed = JSON.parse(fs.readFileSync(config.credsFilePath, 'utf8'));
    return {
      username: typeof parsed?.username === 'string' ? parsed.username.trim() : '',
      password: typeof parsed?.password === 'string' ? parsed.password : '',
    };
  } catch {
    return { username: '', password: '' };
  }
}

function getPublicWebvpnCreds() {
  const c = loadWebvpnCreds();
  return {
    configured: Boolean(c.username && c.password),
    username: c.username,
    usernameMasked: c.username ? maskSecret(c.username) : '',
    passwordSet: Boolean(c.password),
  };
}

function saveWebvpnCreds({ username, password, clear } = {}) {
  if (clear === true) {
    if (fs.existsSync(config.credsFilePath)) {
      fs.unlinkSync(config.credsFilePath);
    }
    return getPublicWebvpnCreds();
  }
  const existing = loadWebvpnCreds();
  const nextUser = typeof username === 'string' ? username.trim() : existing.username;
  const nextPass =
    typeof password === 'string' && password.length > 0 ? password : existing.password;
  if (!nextUser || !nextPass) {
    throw new Error('账号和密码均不能为空');
  }
  writeFileAtomic(
    config.credsFilePath,
    `${JSON.stringify({ username: nextUser, password: nextPass }, null, 2)}\n`,
    { mode: 0o600 }
  );
  return getPublicWebvpnCreds();
}

const webvpnProfileDir = path.resolve(path.dirname(ENV_FILE), '.webvpn_browser_profile');
const webvpnSession = createWebvpnSessionManager({
  getActiveCookie: () => getActiveWebvpnCookie(),
  saveCookie: (cookieStr) => saveWebvpnCookie(cookieStr),
  getUpstreamBaseUrl: () => config.upstreamBaseUrl,
  isWebvpnUpstream: () => isWebvpnUpstream(),
  getWebvpnOrigin: () => getWebvpnOrigin(),
  getProfileDir: () => webvpnProfileDir,
  getCreds: () => loadWebvpnCreds(),
  shouldAutoDiscoverQuota: () => {
    const cur = String(quotaGuard.getPublicState()?.config?.balanceUrl || '').trim();
    if (!cur) return true;
    const rel = extractBalanceEndpointFromUrl(cur);
    return !rel || isStaticAssetPath(rel);
  },
  onQuotaDiscovered: ({ balanceUrl, balanceMethod }) => {
    quotaGuard.updateConfig({ balanceUrl, balanceMethod });
    emitLog({
      method: 'QUOTA_DISCOVER',
      path: balanceUrl,
      model: '-',
      status: 200,
      durationMs: 0,
      kind: 'system',
    });
    broadcastStatus();
  },
  onLog: (entry) => emitLog(entry),
  onStatusChange: () => broadcastStatus(),
});

const logs = [];
const sseClients = new Set();

function emitLog({
  method,
  path: reqPath,
  model = '-',
  status,
  durationMs,
  kind = 'proxy',
  clientName = '',
  keyName = '',
}) {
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
    clientName,
    keyName,
  };
  logs.unshift(entry);
  if (logs.length > MAX_LOGS) logs.length = MAX_LOGS;

  const extra = [
    clientName ? `client=${clientName}` : '',
    keyName ? `key=${keyName}` : '',
  ]
    .filter(Boolean)
    .join(' | ');
  console.log(
    `[${time}] ${method} ${reqPath} | model=${model} | status=${status} | ${durationMs}ms${extra ? ` | ${extra}` : ''}`
  );

  const payload = `event: log\ndata: ${JSON.stringify(entry)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

function broadcastStatus() {
  const payload = `event: status\ndata: ${JSON.stringify(getPublicStatus())}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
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
  return webvpnSession.runKeepaliveCheck();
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

// ---------------- 中转池管理（多Key轮询与独立Token） ----------------

const POOL_STRATEGIES = new Set(['round_robin', 'failover']);
let roundRobinCursor = 0;

function createDefaultPoolState() {
  return {
    strategy: 'round_robin',
    keys: [],
    clients: [],
  };
}

function normalizePoolKey(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const apiKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '';
  if (!apiKey) return null;
  const status = raw.status === 'cooldown' || raw.status === 'invalid' ? raw.status : 'healthy';
  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `k_${crypto.randomBytes(6).toString('hex')}`,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 48) : '未命名Key',
    apiKey,
    enabled: raw.enabled !== false,
    status,
    cooldownUntil: Number(raw.cooldownUntil) > 0 ? Number(raw.cooldownUntil) : 0,
    lastError: typeof raw.lastError === 'string' ? raw.lastError.slice(0, 160) : '',
    successCount: Math.max(0, Number(raw.successCount) || 0),
    errorCount: Math.max(0, Number(raw.errorCount) || 0),
    lastUsedAt: typeof raw.lastUsedAt === 'string' ? raw.lastUsedAt : '',
  };
}

function normalizePoolClient(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const token = typeof raw.token === 'string' ? raw.token.trim() : '';
  if (!token) return null;
  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `c_${crypto.randomBytes(6).toString('hex')}`,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 48) : '未命名成员',
    token,
    enabled: raw.enabled !== false,
    requestCount: Math.max(0, Number(raw.requestCount) || 0),
    successCount: Math.max(0, Number(raw.successCount) || 0),
    errorCount: Math.max(0, Number(raw.errorCount) || 0),
    lastUsedAt: typeof raw.lastUsedAt === 'string' ? raw.lastUsedAt : '',
  };
}

function loadPoolState() {
  try {
    if (!fs.existsSync(config.poolFilePath)) {
      return createDefaultPoolState();
    }
    const raw = JSON.parse(fs.readFileSync(config.poolFilePath, 'utf8'));
    const strategy = POOL_STRATEGIES.has(raw?.strategy) ? raw.strategy : 'round_robin';
    const keys = Array.isArray(raw?.keys) ? raw.keys.map(normalizePoolKey).filter(Boolean) : [];
    const clients = Array.isArray(raw?.clients) ? raw.clients.map(normalizePoolClient).filter(Boolean) : [];
    return { strategy, keys, clients };
  } catch (err) {
    console.warn(`[WARN] 读取中转池配置失败，使用空池: ${err.message}`);
    return createDefaultPoolState();
  }
}

let poolState = loadPoolState();

function savePoolState() {
  writeFileAtomic(config.poolFilePath, `${JSON.stringify(poolState, null, 2)}\n`);
}

function recoverExpiredCooldowns() {
  const now = Date.now();
  let changed = false;
  for (const k of poolState.keys) {
    if (k.status === 'cooldown' && k.cooldownUntil > 0 && k.cooldownUntil <= now) {
      k.status = 'healthy';
      k.cooldownUntil = 0;
      k.lastError = '';
      changed = true;
    }
  }
  if (changed) {
    try {
      savePoolState();
    } catch {
      // ignore
    }
  }
}

function getPoolSummary() {
  recoverExpiredCooldowns();
  const totalKeys = poolState.keys.length;
  const healthyKeys = poolState.keys.filter((k) => k.enabled && k.status === 'healthy').length;
  const enabledClients = poolState.clients.filter((c) => c.enabled).length;
  return {
    strategy: poolState.strategy,
    totalKeys,
    healthyKeys,
    totalClients: poolState.clients.length,
    enabledClients,
  };
}

function getPublicPoolState() {
  recoverExpiredCooldowns();
  const now = Date.now();
  return {
    strategy: poolState.strategy,
    legacyKeyConfigured: Boolean(config.ai4sApiKey),
    legacyTokenConfigured: Boolean(config.bridgeToken),
    keys: poolState.keys.map((k) => ({
      id: k.id,
      name: k.name,
      apiKeyMasked: maskSecret(k.apiKey),
      enabled: k.enabled,
      status: k.status,
      cooldownRemainingSec:
        k.status === 'cooldown' && k.cooldownUntil > now
          ? Math.ceil((k.cooldownUntil - now) / 1000)
          : 0,
      lastError: k.lastError,
      successCount: k.successCount,
      errorCount: k.errorCount,
      lastUsedAt: k.lastUsedAt,
    })),
    clients: poolState.clients.map((c) => ({
      id: c.id,
      name: c.name,
      tokenMasked: maskSecret(c.token),
      enabled: c.enabled,
      requestCount: c.requestCount,
      successCount: c.successCount,
      errorCount: c.errorCount,
      lastUsedAt: c.lastUsedAt,
    })),
  };
}

function authenticateBridgeClient(presentedToken) {
  if (!presentedToken) return null;
  for (const c of poolState.clients) {
    if (c.enabled && safeTokenEqual(presentedToken, c.token)) {
      return { type: 'pool', name: c.name, client: c };
    }
  }
  if (config.bridgeToken && safeTokenEqual(presentedToken, config.bridgeToken)) {
    return { type: 'legacy', name: '默认Token', client: null };
  }
  return null;
}

function getCandidateKeys() {
  recoverExpiredCooldowns();
  const healthy = poolState.keys.filter(
    (k) => k.enabled && k.status === 'healthy' && quotaGuard.isKeyAllowed(k.id)
  );
  if (healthy.length > 0) {
    if (poolState.strategy === 'round_robin' && healthy.length > 1) {
      const start = roundRobinCursor % healthy.length;
      roundRobinCursor = (roundRobinCursor + 1) % healthy.length;
      return [...healthy.slice(start), ...healthy.slice(0, start)];
    }
    return healthy;
  }
  if (poolState.keys.length === 0 && config.ai4sApiKey && quotaGuard.isKeyAllowed('__legacy__')) {
    return [{
      id: '__legacy__',
      name: '默认Key(.env)',
      apiKey: config.ai4sApiKey,
      isLegacy: true,
    }];
  }
  return [];
}

function getTargetedCandidateKey(targetKeyId) {
  recoverExpiredCooldowns();
  const id = String(targetKeyId || '').trim();
  if (!id) {
    return { ok: false, status: 400, type: 'invalid_target_key', message: '未指定目标API Key' };
  }
  if (id === '__legacy__') {
    if (!config.ai4sApiKey) {
      return { ok: false, status: 503, type: 'no_available_key', message: '默认Key(.env)未配置AI4S_API_KEY' };
    }
    if (!quotaGuard.isKeyAllowed('__legacy__')) {
      return { ok: false, status: 429, type: 'quota_exceeded', message: '默认Key(.env)已触发额度熔断' };
    }
    return {
      ok: true,
      candidates: [{
        id: '__legacy__',
        name: '默认Key(.env)',
        apiKey: config.ai4sApiKey,
        isLegacy: true,
      }],
    };
  }
  const found = poolState.keys.find((k) => k.id === id);
  if (!found) {
    return { ok: false, status: 400, type: 'invalid_target_key', message: '指定的API Key不存在' };
  }
  if (!found.enabled) {
    return { ok: false, status: 400, type: 'key_disabled', message: `指定Key「${found.name}」已禁用` };
  }
  if (found.status !== 'healthy') {
    return {
      ok: false,
      status: 503,
      type: 'key_unavailable',
      message: `指定Key「${found.name}」当前不可用（状态：${found.status}）`,
    };
  }
  if (!quotaGuard.isKeyAllowed(found.id)) {
    return {
      ok: false,
      status: 429,
      type: 'quota_exceeded',
      message: `指定Key「${found.name}」已触发额度熔断`,
    };
  }
  return { ok: true, candidates: [found] };
}

function getAnyActiveApiKey() {
  recoverExpiredCooldowns();
  const healthy = poolState.keys.find((k) => k.enabled && k.status === 'healthy');
  if (healthy) return healthy.apiKey;
  const enabled = poolState.keys.find((k) => k.enabled);
  if (enabled) return enabled.apiKey;
  return config.ai4sApiKey || '';
}

function getAnyActiveBridgeToken() {
  if (config.bridgeToken) return config.bridgeToken;
  const enabledClient = poolState.clients.find((c) => c.enabled);
  return enabledClient ? enabledClient.token : '';
}

function markKeyFailure(candidate, statusCode, message) {
  if (!candidate || candidate.isLegacy) return;
  candidate.errorCount += 1;
  candidate.lastUsedAt = formatTimestamp();
  candidate.lastError = message || `HTTP ${statusCode}`;
  if (statusCode === 429) {
    candidate.status = 'cooldown';
    candidate.cooldownUntil = Date.now() + 5 * 60 * 1000;
  } else if (statusCode === 402) {
    candidate.status = 'cooldown';
    candidate.cooldownUntil = Date.now() + 30 * 60 * 1000;
  } else if (statusCode === 401 || statusCode === 403) {
    candidate.status = 'invalid';
    candidate.cooldownUntil = 0;
  } else if (statusCode >= 500 || statusCode === 0) {
    candidate.status = 'cooldown';
    candidate.cooldownUntil = Date.now() + 60 * 1000;
  }
}

function isRetryableUpstreamStatus(statusCode) {
  return statusCode === 429 || statusCode === 402 || statusCode === 401 || statusCode === 403 || statusCode >= 500;
}

const quotaGuard = createQuotaGuard({
  filePath: config.quotaFilePath,
  getUpstreamBaseUrl: () => config.upstreamBaseUrl,
  getApiKey: () => getAnyActiveApiKey(),
  getPoolKeys: () =>
    poolState.keys
      .filter((k) => k.enabled)
      .map((k) => ({ id: k.id, name: k.name, apiKey: k.apiKey })),
  getCookie: () => getActiveWebvpnCookie(),
  onStateChange: () => broadcastStatus(),
  onShutdown: (reason) => {
    console.error(`[QuotaGuard] ${reason}，正在优雅退出桥接服务...`);
    shutdown();
  },
});

const tokenBurner = createTokenBurner({
  filePath: config.burnerFilePath,
  getBridgeBaseUrl: () => `http://${formatHostForUrl(config.bridgeHost)}:${config.bridgePort}`,
  internalSecret: INTERNAL_BURNER_SECRET,
  resolveTargetKey: (targetKeyId) => {
    const res = getTargetedCandidateKey(targetKeyId);
    if (!res.ok) return { ok: false, error: res.message };
    const k = res.candidates[0];
    return { ok: true, id: k.id, name: k.name };
  },
  onStateChange: () => broadcastStatus(),
  onLog: (entry) => emitLog(entry),
});

function extractUsageObject(obj) {
  const u = obj?.usage || obj?.response?.usage;
  if (!u || typeof u !== 'object') return null;
  const inTok = Number(u.prompt_tokens ?? u.input_tokens ?? 0) || 0;
  const outTok = Number(u.completion_tokens ?? u.output_tokens ?? 0) || 0;
  const totTok = Number(u.total_tokens ?? 0) || (inTok + outTok);
  if (totTok <= 0 && inTok <= 0 && outTok <= 0) return null;
  return { inputTokens: inTok, outputTokens: outTok, totalTokens: totTok };
}

// ---------------- 转发桥核心服务 ----------------

function extractBridgeAuthToken(req, pathname) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match) return match[1].trim();
  }
  if (pathname === '/v1/messages' && config.allowXApiKey) {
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
    return sendJson(res, 200, { ok: true });
  }

  // 2. 路由白名单：仅放行 3 个 POST 接口
  if (method !== 'POST' || !ALLOWED_BRIDGE_POST_PATHS.has(pathname)) {
    const durationMs = Date.now() - started;
    emitLog({ method, path: pathname, model: '-', status: 404, durationMs });
    return sendJson(res, 404, { error: { type: 'not_found', message: 'Not Found' } });
  }

  // 3. Bearer Token 鉴权（优先匹配中转池独立Token，兼容全局 BRIDGE_TOKEN；允许内部Token消耗装置凭密钥调用）
  const internalSecretHeader = req.headers['x-bridge-internal-secret'];
  const isInternalBurner =
    typeof internalSecretHeader === 'string' &&
    safeTokenEqual(internalSecretHeader, INTERNAL_BURNER_SECRET);
  const presentedToken = extractBridgeAuthToken(req, pathname);
  const authClient = isInternalBurner
    ? { type: 'internal', name: 'Token消耗装置', client: null }
    : authenticateBridgeClient(presentedToken);
  if (!authClient) {
    const durationMs = Date.now() - started;
    metrics.totalRequests += 1;
    metrics.errorRequests += 1;
    emitLog({ method, path: pathname, model: '-', status: 401, durationMs });
    broadcastStatus();
    return sendJson(res, 401, {
      error: { type: 'unauthorized', message: 'Invalid or missing bearer token' },
    });
  }

  // 4. 读取原始请求体并提取脱敏模型名
  let rawBody;
  try {
    rawBody = await readRawBody(req);
  } catch (err) {
    const status = err.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400;
    const durationMs = Date.now() - started;
    metrics.totalRequests += 1;
    metrics.errorRequests += 1;
    emitLog({ method, path: pathname, model: '-', status, durationMs, clientName: authClient.name });
    broadcastStatus();
    return sendJson(res, status, { error: { type: 'bad_request', message: err.message } });
  }

  let model = '-';
  let parsedBody = null;
  try {
    if (rawBody.length > 0) {
      parsedBody = JSON.parse(rawBody.toString('utf8'));
      model = sanitizeModelName(parsedBody?.model);
    }
  } catch {
    model = '-';
    parsedBody = null;
  }

  const skipSpeedOpt =
    isInternalBurner && String(req.headers['x-bridge-internal-skip-opt'] || '') === '1';
  const optimizedBody = skipSpeedOpt ? null : applySpeedOptimizationsToBody(pathname, parsedBody);
  if (optimizedBody) {
    parsedBody = optimizedBody;
    rawBody = Buffer.from(JSON.stringify(optimizedBody), 'utf8');
  }

  const quotaCheck = quotaGuard.checkBeforeRequest();
  if (!quotaCheck.allowed) {
    const durationMs = Date.now() - started;
    metrics.totalRequests += 1;
    metrics.errorRequests += 1;
    emitLog({ method, path: pathname, model, status: 429, durationMs, clientName: authClient.name });
    broadcastStatus();
    return sendJson(res, 429, {
      error: {
        type: 'quota_exceeded',
        message: quotaCheck.reason || '已达到额度上限，转发桥已自动熔断',
      },
    });
  }

  const targetKeyHeader = isInternalBurner
    ? String(req.headers['x-bridge-internal-target-key'] || '').trim()
    : '';
  let candidates;
  if (targetKeyHeader) {
    const targeted = getTargetedCandidateKey(targetKeyHeader);
    if (!targeted.ok) {
      const durationMs = Date.now() - started;
      metrics.totalRequests += 1;
      metrics.errorRequests += 1;
      emitLog({ method, path: pathname, model, status: targeted.status, durationMs, clientName: authClient.name });
      broadcastStatus();
      return sendJson(res, targeted.status, {
        error: {
          type: targeted.type,
          message: targeted.message,
        },
      });
    }
    candidates = targeted.candidates;
  } else {
    candidates = getCandidateKeys();
  }
  if (candidates.length === 0) {
    const durationMs = Date.now() - started;
    metrics.totalRequests += 1;
    metrics.errorRequests += 1;
    const anyHealthyButQuotaTripped =
      poolState.keys.some((k) => k.enabled && k.status === 'healthy' && !quotaGuard.isKeyAllowed(k.id)) ||
      (poolState.keys.length === 0 && config.ai4sApiKey && !quotaGuard.isKeyAllowed('__legacy__'));
    if (anyHealthyButQuotaTripped) {
      emitLog({ method, path: pathname, model, status: 429, durationMs, clientName: authClient.name });
      broadcastStatus();
      return sendJson(res, 429, {
        error: {
          type: 'quota_exceeded',
          message: '所有可用API Key均已达到额度上限并熔断，请检查控制台',
        },
      });
    }
    const msg = poolState.keys.length > 0
      ? '中转池内暂无可用API Key（均已禁用、冷却中或已失效），请检查控制台'
      : '尚未配置AI4S_API_KEY或中转池Key，请在本地控制台或.env中填写';
    emitLog({ method, path: pathname, model, status: 503, durationMs, clientName: authClient.name });
    broadcastStatus();
    return sendJson(res, 503, {
      error: {
        type: 'no_available_key',
        message: msg,
      },
    });
  }

  // 5. 构造上游请求基础信息
  let targetUrl;
  try {
    targetUrl = new URL(`${config.upstreamBaseUrl}${pathname}${reqUrl.search}`);
  } catch {
    const durationMs = Date.now() - started;
    metrics.totalRequests += 1;
    metrics.errorRequests += 1;
    emitLog({ method, path: pathname, model, status: 502, durationMs, clientName: authClient.name });
    broadcastStatus();
    return sendJson(res, 502, {
      error: { type: 'invalid_upstream', message: 'Invalid UPSTREAM_BASE_URL' },
    });
  }

  const reqEstimate = estimateRequestTokens(
    parsedBody,
    rawBody.length,
    quotaGuard.getPublicState().config.defaultReserveTokens
  );
  const reservation = quotaGuard.reserveBeforeRequest(reqEstimate);
  if (!reservation.allowed) {
    const durationMs = Date.now() - started;
    metrics.totalRequests += 1;
    metrics.errorRequests += 1;
    emitLog({ method, path: pathname, model, status: 429, durationMs, clientName: authClient.name });
    broadcastStatus();
    return sendJson(res, 429, {
      error: {
        type: 'quota_exceeded',
        message: reservation.reason || '已达到额度上限，转发桥已自动熔断',
      },
    });
  }

  const baseHeaders = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const lower = k.toLowerCase();
    if (
      HOP_BY_HOP_HEADERS.has(lower) ||
      lower === 'host' ||
      lower === 'authorization' ||
      lower === 'x-api-key' ||
      lower === 'cookie' ||
      lower === 'accept-encoding' ||
      lower === 'content-length' ||
      lower.startsWith('x-bridge-internal-')
    ) {
      continue;
    }
    if (v !== undefined) baseHeaders[lower] = v;
  }

  baseHeaders.host = targetUrl.host;
  baseHeaders['accept-encoding'] = 'identity';
  baseHeaders['content-length'] = String(rawBody.length);

  const webvpnCookie = getActiveWebvpnCookie();
  if (webvpnCookie) {
    baseHeaders.cookie = webvpnCookie;
  }

  const clientMod = targetUrl.protocol === 'https:' ? https : http;
  let finished = false;
  let clientClosed = false;
  let activeUpstreamReq = null;
  let quotaSettled = false;
  let activeRequestDispatched = false;
  let lastDispatchedCandidate = null;
  let activeCapturedUsage = null;
  let activePartialTextChars = 0;
  let activePartialRespBytes = 0;

  const releaseQuota = () => {
    if (quotaSettled) return;
    quotaSettled = true;
    quotaGuard.releaseReservation(reservation.reservationId);
  };

  const settleQuota = (usageObj, candidate) => {
    if (quotaSettled) return;
    quotaSettled = true;
    quotaGuard.settleReservation(reservation.reservationId, {
      ...(usageObj || {}),
      keyId: candidate?.id || '',
      keyName: candidate?.name || '',
    });
  };

  const estimatePartialUsage = (capturedUsage, partialTextChars, partialRespBytes) => {
    if (capturedUsage) return capturedUsage;
    const outTok =
      partialTextChars > 0
        ? Math.max(1, Math.round(partialTextChars * 0.65))
        : partialRespBytes > 0
          ? Math.max(1, Math.round(partialRespBytes / 4))
          : 0;
    return {
      inputTokens: reqEstimate.promptTokens,
      outputTokens: outTok,
      totalTokens: reqEstimate.promptTokens + outTok,
    };
  };

  const finalizeMetric = (status, keyName = '') => {
    if (finished) return;
    finished = true;
    const durationMs = Date.now() - started;
    metrics.totalRequests += 1;
    metrics.totalLatencyMs += durationMs;
    const isOk = status >= 200 && status < 400;
    if (isOk) {
      metrics.successRequests += 1;
    } else {
      metrics.errorRequests += 1;
    }
    if (authClient.client) {
      authClient.client.requestCount += 1;
      authClient.client.lastUsedAt = formatTimestamp();
      if (isOk) {
        authClient.client.successCount += 1;
      } else {
        authClient.client.errorCount += 1;
      }
      try {
        savePoolState();
      } catch {
        // ignore
      }
    }
    emitLog({
      method,
      path: pathname,
      model,
      status,
      durationMs,
      clientName: authClient.name,
      keyName,
    });
    broadcastStatus();
  };

  // 注意：Node.js 中 req.on('close') 在读取完请求体后会触发，必须监听 res.on('close') 检测下游真实断开
  res.on('close', () => {
    if (!res.writableEnded) {
      clientClosed = true;
      if (activeUpstreamReq) activeUpstreamReq.destroy();
      if (activeRequestDispatched || res.headersSent) {
        settleQuota(
          estimatePartialUsage(activeCapturedUsage, activePartialTextChars, activePartialRespBytes),
          lastDispatchedCandidate
        );
      } else {
        releaseQuota();
      }
      finalizeMetric(499);
    }
  });

  const attemptCandidate = (candidate, hasNext) => {
    return new Promise((resolveAttempt) => {
      if (clientClosed) return resolveAttempt({ done: true });

      activeRequestDispatched = false;
      activeCapturedUsage = null;
      activePartialTextChars = 0;
      activePartialRespBytes = 0;

      const outHeaders = {
        ...baseHeaders,
        authorization: `Bearer ${candidate.apiKey}`,
      };

      let settled = false;
      const finishAttempt = (outcome) => {
        if (settled) return;
        settled = true;
        resolveAttempt(outcome);
      };

      const upstreamReq = clientMod.request(
        targetUrl,
        {
          method: 'POST',
          headers: outHeaders,
          timeout: config.upstreamTimeoutMs,
          agent: targetUrl.protocol === 'https:' ? upstreamHttpsAgent : upstreamHttpAgent,
        },
        (upstreamRes) => {
          const upstreamStatus = upstreamRes.statusCode || 502;
          const upstreamCt = String(upstreamRes.headers['content-type'] || '').toLowerCase();

          // 拦截 WebVPN 重定向或 HTML 登录页，属于网关问题，不惩罚池中 Key
          const isRedirect = upstreamStatus >= 300 && upstreamStatus < 400;
          const isHtmlLogin = upstreamCt.includes('text/html');
          if (isRedirect || isHtmlLogin) {
            upstreamRes.destroy();
            webvpnSession.markExpired(
              upstreamStatus,
              isRedirect
                ? `上游返回重定向(${upstreamStatus})，WebVPN会话可能已过期`
                : `上游返回HTML页面(${upstreamStatus})，WebVPN会话可能已过期`,
              isRedirect ? 'proxy_redirect_login' : 'proxy_login_page'
            );
            releaseQuota();
            finalizeMetric(502, candidate.name);
            sendJson(res, 502, {
              error: {
                type: 'webvpn_session_expired',
                message: 'WebVPN会话已过期或被网关拦截，请在本地控制台更新Cookie',
              },
            });
            return finishAttempt({ done: true });
          }

          // 自动捕获上游下发的 Set-Cookie 并热更新到本地 Cookie 文件
          if (upstreamRes.headers['set-cookie'] && (isWebvpnUpstream() || getActiveWebvpnCookie())) {
            webvpnSession.applyUpstreamSetCookie(upstreamRes.headers['set-cookie'], 'proxy');
          }

          // 若命中可重试状态码（429/402/401/403/5xx），先标记该 Key 状态；若有下一个候选则无缝切换
          if (isRetryableUpstreamStatus(upstreamStatus)) {
            markKeyFailure(candidate, upstreamStatus, `HTTP ${upstreamStatus}`);
            try {
              savePoolState();
            } catch {
              // ignore
            }
            if (hasNext) {
              upstreamRes.destroy();
              return finishAttempt({ done: false });
            }
          }

          // 非重试或已是最后一个候选：将响应透传回客户端
          if (!candidate.isLegacy && upstreamStatus >= 200 && upstreamStatus < 400) {
            candidate.successCount += 1;
            candidate.lastUsedAt = formatTimestamp();
            candidate.lastError = '';
            try {
              savePoolState();
            } catch {
              // ignore
            }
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
              (usageInfo) => {
                if (upstreamStatus >= 200 && upstreamStatus < 400) {
                  settleQuota(usageInfo, candidate);
                } else {
                  releaseQuota();
                }
                finalizeMetric(upstreamStatus, candidate.name);
                finishAttempt({ done: true });
              },
              () => {
                settleQuota(
                  estimatePartialUsage(activeCapturedUsage, activePartialTextChars, activePartialRespBytes),
                  candidate
                );
                finalizeMetric(502, candidate.name);
                if (!res.writableEnded) res.end();
                finishAttempt({ done: true });
              },
              ({ capturedUsage, partialTextChars, totalRespBytes }) => {
                if (capturedUsage) activeCapturedUsage = capturedUsage;
                activePartialTextChars = partialTextChars;
                activePartialRespBytes = totalRespBytes;
              }
            );
            return;
          }

          const isSseResp = upstreamCt.includes('text/event-stream');
          let respBytes = 0;
          let sseLineBuf = '';
          let capturedUsage = null;
          const jsonChunks = [];
          let jsonBytes = 0;

          upstreamRes.on('data', (chunk) => {
            respBytes += chunk.length;
            activePartialRespBytes = respBytes;
            if (isSseResp) {
              sseLineBuf += chunk.toString('utf8');
              const lines = sseLineBuf.split(/\r?\n/);
              sseLineBuf = lines.pop() ?? '';
              for (const line of lines) {
                if (line.startsWith('data:')) {
                  const dataStr = line.slice(5).trim();
                  if (dataStr && dataStr !== '[DONE]') {
                    try {
                      const parsed = JSON.parse(dataStr);
                      const u = extractUsageObject(parsed);
                      if (u) {
                        capturedUsage = u;
                        activeCapturedUsage = u;
                      }
                      const deltaText = extractDeltaText(parsed);
                      if (deltaText) {
                        activePartialTextChars += deltaText.length;
                      }
                    } catch {
                      // ignore partial/invalid sse json
                    }
                  }
                }
              }
            } else if (jsonBytes + chunk.length <= 2 * 1024 * 1024) {
              jsonChunks.push(chunk);
              jsonBytes += chunk.length;
            }
          });

          upstreamRes.pipe(res);

          upstreamRes.on('end', () => {
            if (upstreamStatus >= 200 && upstreamStatus < 400) {
              if (isSseResp && sseLineBuf.startsWith('data:') && sseLineBuf.includes('"usage"')) {
                try {
                  const parsed = JSON.parse(sseLineBuf.slice(5).trim());
                  const u = extractUsageObject(parsed);
                  if (u) {
                    capturedUsage = u;
                    activeCapturedUsage = u;
                  }
                } catch {
                  // ignore
                }
              } else if (!isSseResp && jsonChunks.length > 0) {
                try {
                  const parsed = JSON.parse(Buffer.concat(jsonChunks).toString('utf8'));
                  const u = extractUsageObject(parsed);
                  if (u) {
                    capturedUsage = u;
                    activeCapturedUsage = u;
                  }
                } catch {
                  // ignore
                }
              }
              const finalUsage =
                capturedUsage ||
                (respBytes > 0 ? { totalTokens: Math.max(1, Math.round(respBytes / 4)) } : null);
              settleQuota(finalUsage, candidate);
            } else {
              releaseQuota();
            }
            finalizeMetric(upstreamStatus, candidate.name);
            finishAttempt({ done: true });
          });

          upstreamRes.on('error', () => {
            settleQuota(
              estimatePartialUsage(activeCapturedUsage, activePartialTextChars, activePartialRespBytes),
              candidate
            );
            finalizeMetric(502, candidate.name);
            if (!res.writableEnded) res.end();
            finishAttempt({ done: true });
          });
        }
      );

      activeUpstreamReq = upstreamReq;

      upstreamReq.on('finish', () => {
        activeRequestDispatched = true;
        lastDispatchedCandidate = candidate;
      });

      upstreamReq.on('timeout', () => {
        upstreamReq.destroy(Object.assign(new Error('Upstream request timeout'), { code: 'ETIMEDOUT' }));
      });

      upstreamReq.on('error', (err) => {
        if (clientClosed) return finishAttempt({ done: true });
        const isTimeout = err.code === 'ETIMEDOUT';
        if (!res.headersSent) {
          markKeyFailure(candidate, 0, isTimeout ? '请求超时' : `连接失败(${err.code || 'ERROR'})`);
          try {
            savePoolState();
          } catch {
            // ignore
          }
          if (hasNext) {
            return finishAttempt({ done: false });
          }
          if (activeRequestDispatched) {
            settleQuota(
              estimatePartialUsage(activeCapturedUsage, activePartialTextChars, activePartialRespBytes),
              candidate
            );
          } else {
            releaseQuota();
          }
          finalizeMetric(502, candidate.name);
          sendJson(res, 502, {
            error: {
              type: isTimeout ? 'upstream_timeout' : 'upstream_error',
              message: isTimeout
                ? `上游请求超时 (${Math.round(config.upstreamTimeoutMs / 1000)}s)`
                : `上游连接失败 (${err.code || 'ERROR'})`,
            },
          });
          return finishAttempt({ done: true });
        }
        settleQuota(
          estimatePartialUsage(activeCapturedUsage, activePartialTextChars, activePartialRespBytes),
          candidate
        );
        finalizeMetric(502, candidate.name);
        if (!res.writableEnded) res.end();
        return finishAttempt({ done: true });
      });

      upstreamReq.end(rawBody);
    });
  };

  let skippedByQuota = false;
  try {
    for (let i = 0; i < candidates.length; i += 1) {
      if (clientClosed) break;
      if (i > 0 && !quotaGuard.isKeyAllowed(candidates[i].id)) {
        skippedByQuota = true;
        continue;
      }
      const outcome = await attemptCandidate(candidates[i], i < candidates.length - 1);
      if (outcome.done || clientClosed) break;
    }
    if (!clientClosed && !finished && !res.headersSent && skippedByQuota) {
      releaseQuota();
      finalizeMetric(429);
      return sendJson(res, 429, {
        error: {
          type: 'quota_exceeded',
          message: '所有可用API Key均已达到额度上限并熔断，请检查控制台',
        },
      });
    }
  } finally {
    releaseQuota();
  }
}

function pipeResponsesWithTailRepair(upstreamRes, res, fallbackModel, onDone, onErr, onProgress) {
  let frameBuf = '';
  let responseId = '';
  let responseModel = fallbackModel || '';
  const completedItems = [];
  let sawValidCompleted = false;
  let brokenCompletedTail = '';
  let capturedUsage = null;
  let totalRespBytes = 0;
  let partialTextChars = 0;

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
      return undefined; // invalid / truncated JSON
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
        const u = extractUsageObject(parsed);
        if (u) capturedUsage = u;
        if (!res.writableEnded) res.write(`${frame}\n\n`);
      } else {
        brokenCompletedTail += `\n${frame}`;
      }
      return;
    }

    if (parsed === undefined) {
      // 末尾可能是不完整的普通帧
      brokenCompletedTail += `\n${frame}`;
      return;
    }

    if (parsed && typeof parsed === 'object') {
      if (parsed.response?.id && !responseId) responseId = parsed.response.id;
      if (parsed.response?.model) responseModel = parsed.response.model;
      if (parsed.type === 'response.output_item.done' && parsed.item) {
        completedItems.push(parsed.item);
      }
      if (typeof parsed.delta === 'string' && parsed.delta) {
        partialTextChars += parsed.delta.length;
      } else if (typeof parsed.delta?.text === 'string' && parsed.delta.text) {
        partialTextChars += parsed.delta.text.length;
      }
      const u = extractUsageObject(parsed);
      if (u) capturedUsage = u;
    }

    if (!res.writableEnded) res.write(`${frame}\n\n`);
  };

  upstreamRes.on('data', (chunk) => {
    totalRespBytes += chunk.length;
    frameBuf += chunk.toString('utf8');
    const parts = frameBuf.split(/\r?\n\r?\n/);
    frameBuf = parts.pop() ?? '';
    for (const frame of parts) {
      processFrame(frame);
    }
    onProgress?.({ capturedUsage, partialTextChars, totalRespBytes });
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
      if (!capturedUsage && totalTokens > 0) {
        capturedUsage = { inputTokens, outputTokens, totalTokens };
      }
    }

    onProgress?.({ capturedUsage, partialTextChars, totalRespBytes });
    if (!res.writableEnded) res.end();
    onDone(
      capturedUsage ||
        (totalRespBytes > 0 ? { totalTokens: Math.max(1, Math.round(totalRespBytes / 4)) } : null)
    );
  });

  upstreamRes.on('error', () => {
    onProgress?.({ capturedUsage, partialTextChars, totalRespBytes });
    onErr();
  });
}

// ---------------- Clash Verge 规则检测 ----------------

function getClashRulesStatus() {
  const appData = process.env.APPDATA || '';
  const mergePath = appData
    ? path.join(appData, 'io.github.clash-verge-rev.clash-verge-rev', 'profiles', 'Merge.yaml')
    : '';
  let exists = false;
  let configured = false;
  if (mergePath && fs.existsSync(mergePath)) {
    exists = true;
    try {
      const text = fs.readFileSync(mergePath, 'utf8');
      configured = text.includes('hfut.edu.cn') && text.includes('172.31.243.207');
    } catch {
      configured = false;
    }
  }
  return {
    mergePath,
    exists,
    configured,
    snippet: CLASH_RULES_SNIPPET,
  };
}

// ---------------- cURL 解析 & Wengine 映射估算 ----------------

function parseCurlInput(raw) {
  const text = String(raw || '').trim();
  if (!text) {
    throw new Error('请输入从浏览器复制的 Copy as cURL 内容或 URL');
  }

  // 合并 bash \ 换行和 PowerShell ` 换行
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
    const u = new URL(extractedUrl);
    const wengineMatch = u.pathname.match(WENGINE_PREFIX_RE);
    if (wengineMatch) {
      baseUrl = `${u.origin}${wengineMatch[1]}`;
    } else if (!u.hostname.includes('webvpn')) {
      baseUrl = u.origin;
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
    }
  }

  cookie = normalizeCookie(cookie);

  const balanceUrl = extractedUrl ? extractBalanceEndpointFromUrl(extractedUrl) : '';
  const balanceMethod = /(?:-X|--request)\s+['"]?POST['"]?|\s(?:-d|--data|--data-raw|--data-binary)\s/i.test(normalized)
    ? 'POST'
    : 'GET';

  return {
    upstreamBaseUrl: baseUrl,
    webvpnCookie: cookie,
    balanceUrl,
    balanceMethod,
    hasUrl: Boolean(baseUrl),
    hasCookie: Boolean(cookie),
    hasBalanceUrl: Boolean(balanceUrl),
  };
}

function computeDefaultWengineUrl(target = 'http://172.31.243.207') {
  const u = new URL(target);
  const key = Buffer.from('wrdvpnisthebest!', 'utf8');
  const iv = Buffer.from('wrdvpnisthebest!', 'utf8');
  const cipher = crypto.createCipheriv('aes-128-cfb', key, iv);
  const encrypted = Buffer.concat([cipher.update(u.host, 'utf8'), cipher.final()]);
  const proto = u.protocol.replace(':', '');
  const prefixHex = iv.toString('hex');
  return `https://webvpn.hfut.edu.cn/${proto}/${prefixHex}${encrypted.toString('hex')}`;
}

function applySpeedOptimizationsToBody(pathname, parsedBody) {
  if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
    return null;
  }
  const needTrim = config.contextTrimEnabled === true;
  const thinkingMode = config.thinkingMode;
  const needThinking = thinkingMode === 'off' || thinkingMode === 'on';
  if (!needTrim && !needThinking) {
    return null;
  }

  let mutated = false;
  const body = { ...parsedBody };

  if (needTrim) {
    const maxMsgs = Math.min(200, Math.max(2, Number(config.contextMaxMessages) || 10));
    if (pathname === '/v1/chat/completions' && Array.isArray(body.messages)) {
      const systemMsgs = body.messages.filter((m) => m && (m.role === 'system' || m.role === 'developer'));
      const nonSystemMsgs = body.messages.filter((m) => !m || (m.role !== 'system' && m.role !== 'developer'));
      if (nonSystemMsgs.length > maxMsgs) {
        body.messages = [...systemMsgs, ...nonSystemMsgs.slice(-maxMsgs)];
        mutated = true;
      }
    } else if (pathname === '/v1/messages' && Array.isArray(body.messages)) {
      if (body.messages.length > maxMsgs) {
        let sliced = body.messages.slice(-maxMsgs);
        if (sliced.length > 1 && sliced[0]?.role === 'assistant') {
          sliced = sliced.slice(1);
        }
        body.messages = sliced;
        mutated = true;
      }
    } else if (pathname === '/v1/responses' && Array.isArray(body.input)) {
      const systemItems = body.input.filter((m) => m && (m.role === 'system' || m.role === 'developer'));
      const nonSystemItems = body.input.filter((m) => !m || (m.role !== 'system' && m.role !== 'developer'));
      if (nonSystemItems.length > maxMsgs) {
        body.input = [...systemItems, ...nonSystemItems.slice(-maxMsgs)];
        mutated = true;
      }
    }
  }

  if (needThinking) {
    if (pathname === '/v1/chat/completions') {
      if (thinkingMode === 'off') {
        body.enable_thinking = false;
        body.thinking = { type: 'disabled' };
        body.reasoning_effort = 'low';
      } else {
        body.enable_thinking = true;
        body.thinking = { type: 'enabled' };
      }
      mutated = true;
    } else if (pathname === '/v1/responses') {
      const prevReasoning = body.reasoning && typeof body.reasoning === 'object' ? body.reasoning : {};
      if (thinkingMode === 'off') {
        body.enable_thinking = false;
        body.reasoning = { ...prevReasoning, effort: 'low' };
      } else {
        body.enable_thinking = true;
        body.reasoning = { ...prevReasoning, effort: 'high' };
      }
      mutated = true;
    } else if (pathname === '/v1/messages') {
      if (thinkingMode === 'off') {
        body.thinking = { type: 'disabled' };
      } else {
        const prevBudget = Number(body.thinking?.budget_tokens);
        body.thinking = {
          type: 'enabled',
          budget_tokens: Number.isFinite(prevBudget) && prevBudget > 0 ? prevBudget : 2048,
        };
      }
      mutated = true;
    }
  }

  return mutated ? body : null;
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
      tailscaleUrl: config.tailscalePublicUrl,
      startedAt: metrics.startedAt,
      mode: isWebvpnUpstream() ? 'webvpn' : 'direct',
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
      allowXApiKey: config.allowXApiKey,
      thinkingMode: config.thinkingMode,
      contextTrimEnabled: config.contextTrimEnabled,
      contextMaxMessages: config.contextMaxMessages,
      tailscalePublicUrl: config.tailscalePublicUrl,
    },
    webvpn: { ...webvpnSession.getPublicState(), creds: getPublicWebvpnCreds() },
    metrics: {
      totalRequests: metrics.totalRequests,
      successRequests: metrics.successRequests,
      errorRequests: metrics.errorRequests,
      avgLatencyMs,
    },
    clash: getClashRulesStatus(),
    poolSummary: getPoolSummary(),
    quota: quotaGuard.getPublicState(),
    burner: tokenBurner.getPublicState(),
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
  if (!config.adminAuthEnabled) {
    return true;
  }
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

function requestLocalJson({ url, method = 'POST', headers = {}, body = null, timeout = 60000 }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const mod = parsed.protocol === 'https:' ? https : http;
    const req = mod.request(
      parsed,
      { method, headers, timeout },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('Request timeout')));
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function extractReplyPreview(text) {
  try {
    const j = JSON.parse(text);
    const content =
      j?.choices?.[0]?.message?.content ??
      j?.content?.[0]?.text ??
      j?.output_text ??
      j?.error?.message ??
      '';
    return String(content).slice(0, 120);
  } catch {
    return text.slice(0, 120);
  }
}

async function runAcceptanceTest(type, model = 'Qwen3.8-Flash', message = '你好') {
  const started = Date.now();
  const payload = JSON.stringify({
    model,
    messages: [{ role: 'user', content: message }],
    stream: false,
    max_tokens: 64,
  });
  const bridgeUrl = `http://${formatHostForUrl(config.bridgeHost)}:${config.bridgePort}`;

  try {
    if (type === 'direct') {
      const apiKey = getAnyActiveApiKey();
      if (!apiKey) {
        return { type, ok: false, status: 0, durationMs: 0, detail: '未配置 AI4S_API_KEY 或中转池 Key' };
      }
      const headers = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'Accept-Encoding': 'identity',
      };
      const cookie = getActiveWebvpnCookie();
      if (cookie) headers.Cookie = cookie;

      const r = await requestLocalJson({
        url: `${config.upstreamBaseUrl}/v1/chat/completions`,
        headers,
        body: payload,
        timeout: 60000,
      });
      const ct = String(r.headers['content-type'] || '').toLowerCase();
      const ok = r.status >= 200 && r.status < 300 && !ct.includes('text/html');
      return {
        type,
        ok,
        status: r.status,
        durationMs: Date.now() - started,
        detail: ct.includes('text/html') ? '上游返回 HTML 登录页（WebVPN未登录或过期）' : extractReplyPreview(r.text),
      };
    }

    if (type === 'bridge') {
      const bridgeTok = getAnyActiveBridgeToken();
      const r = await requestLocalJson({
        url: `${bridgeUrl}/v1/chat/completions`,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bridgeTok}`,
        },
        body: payload,
        timeout: 60000,
      });
      return {
        type,
        ok: r.status >= 200 && r.status < 300,
        status: r.status,
        durationMs: Date.now() - started,
        detail: extractReplyPreview(r.text),
      };
    }

    if (type === 'noauth') {
      const r = await requestLocalJson({
        url: `${bridgeUrl}/v1/chat/completions`,
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        timeout: 10000,
      });
      return {
        type,
        ok: r.status === 401,
        status: r.status,
        durationMs: Date.now() - started,
        detail: r.status === 401 ? '已正确拒绝未鉴权请求 (401)' : `预期 401，实际 ${r.status}`,
      };
    }

    if (type === 'notfound') {
      const r = await requestLocalJson({
        url: `${bridgeUrl}/v1/models`,
        method: 'GET',
        timeout: 10000,
      });
      return {
        type,
        ok: r.status === 404,
        status: r.status,
        durationMs: Date.now() - started,
        detail: r.status === 404 ? '未开放路径已正确拦截 (404)' : `预期 404，实际 ${r.status}`,
      };
    }

    return { type, ok: false, status: 400, durationMs: 0, detail: '未知测试类型' };
  } catch (err) {
    return {
      type,
      ok: false,
      status: 502,
      durationMs: Date.now() - started,
      detail: err.message,
    };
  }
}

async function handleAdminStreamTest(req, res) {
  let bodyJson = {};
  try {
    const raw = await readRawBody(req, 1024 * 1024);
    if (raw.length > 0) bodyJson = JSON.parse(raw.toString('utf8'));
  } catch {
    return sendJson(res, 400, { error: 'Invalid JSON body' });
  }

  const model = sanitizeModelName(bodyJson.model || 'Qwen3.8-Flash');
  const message = typeof bodyJson.message === 'string' && bodyJson.message ? bodyJson.message : '你好';
  const payload = JSON.stringify({
    model,
    messages: [{ role: 'user', content: message }],
    stream: true,
    max_tokens: 128,
  });

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const started = Date.now();
  let lastChunkAt = started;
  let chunkIndex = 0;

  const targetUrl = new URL(`http://${formatHostForUrl(config.bridgeHost)}:${config.bridgePort}/v1/chat/completions`);
  const upstreamReq = http.request(
    targetUrl,
    {
      method: 'POST',
      timeout: 60000,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${getAnyActiveBridgeToken()}`,
        'Accept-Encoding': 'identity',
        'Content-Length': String(Buffer.byteLength(payload)),
      },
    },
    (upstreamRes) => {
      const status = upstreamRes.statusCode || 502;
      if (status < 200 || status >= 300) {
        const errChunks = [];
        upstreamRes.on('data', (c) => errChunks.push(c));
        upstreamRes.on('end', () => {
          const msg = Buffer.concat(errChunks).toString('utf8').slice(0, 300);
          res.write(`event: fail\ndata: ${JSON.stringify({ status, message: msg })}\n\n`);
          res.end();
        });
        return;
      }

      let lineBuf = '';
      upstreamRes.on('data', (chunk) => {
        lineBuf += chunk.toString('utf8');
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const dataStr = trimmed.slice(5).trim();
          const now = Date.now();
          if (dataStr === '[DONE]') {
            res.write(
              `event: done\ndata: ${JSON.stringify({ totalMs: now - started, chunks: chunkIndex })}\n\n`
            );
            continue;
          }
          try {
            const parsed = JSON.parse(dataStr);
            const deltaText = extractDeltaText(parsed);
            chunkIndex += 1;
            const deltaMs = now - lastChunkAt;
            lastChunkAt = now;
            res.write(
              `event: chunk\ndata: ${JSON.stringify({
                index: chunkIndex,
                elapsedMs: now - started,
                deltaMs,
                text: deltaText,
              })}\n\n`
            );
          } catch {
            // 忽略非 JSON 心跳行
          }
        }
      });

      upstreamRes.on('end', () => {
        const now = Date.now();
        res.write(`event: end\ndata: ${JSON.stringify({ totalMs: now - started, chunks: chunkIndex })}\n\n`);
        res.end();
      });
    }
  );

  res.on('close', () => {
    if (!res.writableEnded) upstreamReq.destroy();
  });

  upstreamReq.on('error', (err) => {
    if (!res.writableEnded) {
      res.write(`event: fail\ndata: ${JSON.stringify({ status: 502, message: err.message })}\n\n`);
      res.end();
    }
  });

  upstreamReq.end(payload);
}

function extractDeltaText(parsed) {
  const delta = parsed?.choices?.[0]?.delta;
  if (delta) {
    return `${delta.content || ''}${delta.reasoning_content || ''}${delta.reasoning || ''}`;
  }
  return parsed?.delta?.text || '';
}

async function runBenchmarkTest({
  model = 'Qwen3.8-Flash',
  prompt = '请用大约200字介绍合肥工业大学的历史、学科特色与校园文化。',
  maxTokens = 360,
} = {}) {
  const safeModel = sanitizeModelName(model || 'Qwen3.8-Flash');
  const safeMaxTokens = Math.min(1024, Math.max(16, Number(maxTokens) || 360));
  const payload = JSON.stringify({
    model: safeModel,
    messages: [{ role: 'user', content: String(prompt || '请用大约200字介绍合肥工业大学的历史、学科特色与校园文化。') }],
    stream: true,
    max_tokens: safeMaxTokens,
    stream_options: { include_usage: true },
  });

  const started = Date.now();
  let ttftMs = null;
  let lastChunkAt = null;
  let chunks = 0;
  let totalChars = 0;
  let charsAfterBurst = 0;
  let chunksAfterBurst = 0;
  let usageCompletionTokens = null;
  let preview = '';

  return new Promise((resolve) => {
    const targetUrl = new URL(`http://${formatHostForUrl(config.bridgeHost)}:${config.bridgePort}/v1/chat/completions`);
    const req = http.request(
      targetUrl,
      {
        method: 'POST',
        timeout: Math.min(config.upstreamTimeoutMs, 120000),
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${getAnyActiveBridgeToken()}`,
          'Accept-Encoding': 'identity',
          'Content-Length': String(Buffer.byteLength(payload)),
        },
      },
      (res) => {
        const status = res.statusCode || 502;
        if (status < 200 || status >= 300) {
          const errChunks = [];
          res.on('data', (c) => errChunks.push(c));
          res.on('end', () => {
            const rawErr = Buffer.concat(errChunks).toString('utf8');
            resolve({
              ok: false,
              model: safeModel,
              status,
              ttftMs: null,
              totalMs: Date.now() - started,
              genMs: 0,
              completionTokens: 0,
              tokensEstimated: false,
              bufferedBurst: false,
              genTps: null,
              overallTps: 0,
              chunks: 0,
              preview: '',
              error: extractReplyPreview(rawErr) || `HTTP ${status}`,
            });
          });
          return;
        }

        let lineBuf = '';
        res.on('data', (chunk) => {
          lineBuf += chunk.toString('utf8');
          const lines = lineBuf.split(/\r?\n/);
          lineBuf = lines.pop() ?? '';

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const dataStr = trimmed.slice(5).trim();
            if (dataStr === '[DONE]') continue;
            try {
              const parsed = JSON.parse(dataStr);
              if (parsed?.usage?.completion_tokens != null) {
                usageCompletionTokens = Number(parsed.usage.completion_tokens);
              }
              const deltaText = extractDeltaText(parsed);
              if (deltaText) {
                const elapsed = Date.now() - started;
                if (ttftMs === null) {
                  ttftMs = elapsed;
                }
                lastChunkAt = elapsed;
                chunks += 1;
                totalChars += deltaText.length;
                if (elapsed > ttftMs + 40) {
                  chunksAfterBurst += 1;
                  charsAfterBurst += deltaText.length;
                }
                if (preview.length < 80) {
                  preview += deltaText;
                }
              }
            } catch {
              // 忽略非 JSON 行
            }
          }
        });

        res.on('end', () => {
          const totalMs = Math.max(1, Date.now() - started);
          const genMs = ttftMs === null || lastChunkAt === null ? 0 : Math.max(0, lastChunkAt - ttftMs);
          const hasExactUsage = Number.isFinite(usageCompletionTokens) && usageCompletionTokens > 0;
          const completionTokens = hasExactUsage
            ? usageCompletionTokens
            : Math.max(chunks, Math.round(totalChars * 0.65));

          const bufferedBurst = genMs < 150 || chunksAfterBurst < 3;
          let genTps = null;
          if (chunks > 0 && !bufferedBurst) {
            const postBurstTokens = hasExactUsage
              ? Math.max(1, Math.round(completionTokens * (charsAfterBurst / Math.max(1, totalChars))))
              : Math.max(chunksAfterBurst, Math.round(charsAfterBurst * 0.65));
            genTps = Number((postBurstTokens / (genMs / 1000)).toFixed(2));
          }
          const overallTps = chunks > 0 ? Number((completionTokens / (totalMs / 1000)).toFixed(2)) : 0;

          resolve({
            ok: chunks > 0,
            model: safeModel,
            status,
            ttftMs,
            totalMs,
            genMs,
            completionTokens,
            tokensEstimated: !hasExactUsage,
            bufferedBurst,
            genTps,
            overallTps,
            chunks,
            preview: preview.slice(0, 80),
            error: chunks > 0 ? '' : '上游未返回有效流式内容',
          });
        });

        res.on('error', (err) => {
          resolve({
            ok: false,
            model: safeModel,
            status: 502,
            ttftMs,
            totalMs: Date.now() - started,
            genMs: 0,
            completionTokens: 0,
            tokensEstimated: false,
            bufferedBurst: false,
            genTps: null,
            overallTps: 0,
            chunks,
            preview: preview.slice(0, 80),
            error: err.message,
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Benchmark timeout'));
    });

    req.on('error', (err) => {
      resolve({
        ok: false,
        model: safeModel,
        status: 502,
        ttftMs: null,
        totalMs: Date.now() - started,
        genMs: 0,
        completionTokens: 0,
        tokensEstimated: false,
        genTps: 0,
        overallTps: 0,
        chunks: 0,
        preview: '',
        error: err.message,
      });
    });

    req.end(payload);
  });
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function serveStaticFile(res, reqPath) {
  const safePath = reqPath === '/' ? '/index.html' : reqPath;
  const publicRoot = path.resolve(PUBLIC_DIR);
  const resolved = path.resolve(publicRoot, `.${safePath}`);
  if (resolved !== publicRoot && !resolved.startsWith(publicRoot + path.sep)) {
    return sendJson(res, 403, { error: 'Forbidden' });
  }
  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    return sendJson(res, 404, { error: 'Not Found' });
  }
  const ext = path.extname(resolved).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(resolved).pipe(res);
}

async function handleAdminRequest(req, res) {
  if (!isAllowedLocalHostHeader(req.headers.host)) {
    return sendJson(res, 403, { error: 'Forbidden Host' });
  }

  const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
  const pathname = reqUrl.pathname;
  const method = (req.method || 'GET').toUpperCase();

  if (method !== 'GET' && method !== 'HEAD') {
    if (!isAllowedLocalOrigin(req.headers.origin)) {
      return sendJson(res, 403, { error: 'Forbidden Origin' });
    }
    if (!isAllowedSecFetchSite(req.headers['sec-fetch-site'])) {
      return sendJson(res, 403, { error: 'Forbidden Cross-Origin Request' });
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
        'Set-Cookie': `${ADMIN_COOKIE_NAME}=${adminSessionCookieValue}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`,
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
    return sendJson(res, 200, {
      authenticated: isAdminAuthorized(req),
      authEnabled: config.adminAuthEnabled,
    });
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
        'Set-Cookie': `${ADMIN_COOKIE_NAME}=${adminSessionCookieValue}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`,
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

  if (method === 'GET' && pathname === '/api/status') {
    return sendJson(res, 200, getPublicStatus());
  }

  if (method === 'GET' && pathname === '/api/logs') {
    return sendJson(res, 200, { logs });
  }

  if (method === 'GET' && pathname === '/api/clash-rules') {
    return sendJson(res, 200, getClashRulesStatus());
  }

  if (method === 'GET' && pathname === '/api/pool') {
    return sendJson(res, 200, getPublicPoolState());
  }

  if (method === 'GET' && pathname === '/api/quota') {
    return sendJson(res, 200, quotaGuard.getPublicState());
  }

  if (method === 'POST' && pathname === '/api/quota/config') {
    try {
      const raw = await readRawBody(req, 65536);
      const body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      const state = quotaGuard.updateConfig(body);
      return sendJson(res, 200, { ok: true, quota: state });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (method === 'POST' && pathname === '/api/quota/check') {
    const result = await quotaGuard.checkUpstreamBalance();
    return sendJson(res, 200, { ...result, quota: result.state });
  }

  if (method === 'POST' && pathname === '/api/quota/discover') {
    try {
      const raw = await readRawBody(req, 65536);
      const body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      const result = await webvpnSession.discoverQuotaEndpoint({
        upstreamBaseUrl: config.upstreamBaseUrl,
        cookie: getActiveWebvpnCookie(),
        apiKey: getAnyActiveApiKey(),
      });
      if (result.ok && body.save !== false) {
        quotaGuard.updateConfig({
          balanceUrl: result.balanceUrl,
          balanceMethod: result.balanceMethod || 'GET',
        });
        emitLog({
          method: 'QUOTA_DISCOVER',
          path: result.balanceUrl,
          model: '-',
          status: 200,
          durationMs: 0,
          kind: 'system',
        });
        broadcastStatus();
      }
      return sendJson(res, 200, { ...result, quota: quotaGuard.getPublicState() });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (method === 'POST' && pathname === '/api/quota/reset') {
    try {
      const raw = await readRawBody(req, 65536);
      const body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      const state = quotaGuard.resetUsage({ untrip: body.untrip !== false });
      return sendJson(res, 200, { ok: true, quota: state });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (method === 'POST' && pathname === '/api/quota/trip') {
    try {
      const raw = await readRawBody(req, 65536);
      const body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      const state = quotaGuard.setTripped(Boolean(body.tripped), body.reason || '');
      return sendJson(res, 200, { ok: true, quota: state });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (method === 'GET' && pathname === '/api/burner') {
    return sendJson(res, 200, tokenBurner.getPublicState());
  }

  if (method === 'POST' && pathname === '/api/burner/config') {
    try {
      const raw = await readRawBody(req, 65536);
      const body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      const state = tokenBurner.updateConfig(body);
      return sendJson(res, 200, { ok: true, burner: state });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (method === 'POST' && pathname === '/api/burner/start') {
    try {
      const raw = await readRawBody(req, 65536);
      const body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      const result = await tokenBurner.startRun(body);
      return sendJson(res, result.ok ? 200 : 400, result);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (method === 'POST' && pathname === '/api/burner/stop') {
    try {
      const raw = await readRawBody(req, 65536);
      const body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      const result = tokenBurner.stopRun(
        typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : '用户手动停止'
      );
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (method === 'POST' && pathname === '/api/burner/reset') {
    const result = tokenBurner.resetStats();
    return sendJson(res, result.ok ? 200 : 400, result);
  }

  if (method === 'POST' && pathname === '/api/pool/strategy') {
    try {
      const raw = await readRawBody(req, 65536);
      const body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      if (!POOL_STRATEGIES.has(body.strategy)) {
        return sendJson(res, 400, { ok: false, error: '无效的调度策略，仅支持 round_robin 或 failover' });
      }
      poolState.strategy = body.strategy;
      savePoolState();
      broadcastStatus();
      return sendJson(res, 200, { ok: true, pool: getPublicPoolState() });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (method === 'POST' && pathname === '/api/pool/keys') {
    try {
      const raw = await readRawBody(req, 65536);
      const body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
      if (!apiKey) {
        return sendJson(res, 400, { ok: false, error: 'API Key 不能为空' });
      }
      const entry = normalizePoolKey({
        name: body.name || `Key-${poolState.keys.length + 1}`,
        apiKey,
        enabled: true,
        status: 'healthy',
      });
      poolState.keys.push(entry);
      savePoolState();
      broadcastStatus();
      return sendJson(res, 200, { ok: true, pool: getPublicPoolState() });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (method === 'POST' && pathname === '/api/pool/keys/toggle') {
    try {
      const raw = await readRawBody(req, 65536);
      const body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      const item = poolState.keys.find((k) => k.id === body.id);
      if (!item) return sendJson(res, 404, { ok: false, error: '未找到指定 Key' });
      item.enabled = body.enabled !== undefined ? Boolean(body.enabled) : !item.enabled;
      savePoolState();
      broadcastStatus();
      return sendJson(res, 200, { ok: true, pool: getPublicPoolState() });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (method === 'POST' && pathname === '/api/pool/keys/reset') {
    try {
      const raw = await readRawBody(req, 65536);
      const body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      const item = poolState.keys.find((k) => k.id === body.id);
      if (!item) return sendJson(res, 404, { ok: false, error: '未找到指定 Key' });
      item.status = 'healthy';
      item.cooldownUntil = 0;
      item.lastError = '';
      savePoolState();
      broadcastStatus();
      return sendJson(res, 200, { ok: true, pool: getPublicPoolState() });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (method === 'POST' && pathname === '/api/pool/keys/delete') {
    try {
      const raw = await readRawBody(req, 65536);
      const body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      const before = poolState.keys.length;
      poolState.keys = poolState.keys.filter((k) => k.id !== body.id);
      if (poolState.keys.length === before) return sendJson(res, 404, { ok: false, error: '未找到指定 Key' });
      savePoolState();
      broadcastStatus();
      return sendJson(res, 200, { ok: true, pool: getPublicPoolState() });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (method === 'POST' && pathname === '/api/pool/keys/test') {
    try {
      const raw = await readRawBody(req, 65536);
      const body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      const item = poolState.keys.find((k) => k.id === body.id);
      if (!item) return sendJson(res, 404, { ok: false, error: '未找到指定 Key' });
      const started = Date.now();
      const headers = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${item.apiKey}`,
        'Accept-Encoding': 'identity',
      };
      const cookie = getActiveWebvpnCookie();
      if (cookie) headers.Cookie = cookie;
      const r = await requestLocalJson({
        url: `${config.upstreamBaseUrl}/v1/chat/completions`,
        headers,
        body: JSON.stringify({
          model: sanitizeModelName(body.model || 'Qwen3.8-Flash'),
          messages: [{ role: 'user', content: 'hi' }],
          stream: false,
          max_tokens: 16,
        }),
        timeout: 30000,
      });
      const ct = String(r.headers['content-type'] || '').toLowerCase();
      const isWebvpnHtml = (r.status >= 300 && r.status < 400) || ct.includes('text/html');
      const ok = r.status >= 200 && r.status < 300 && !isWebvpnHtml;
      if (ok) {
        item.status = 'healthy';
        item.cooldownUntil = 0;
        item.lastError = '';
        savePoolState();
        broadcastStatus();
      } else if (!isWebvpnHtml && isRetryableUpstreamStatus(r.status)) {
        markKeyFailure(item, r.status, `测试 HTTP ${r.status}`);
        savePoolState();
        broadcastStatus();
      }
      return sendJson(res, 200, {
        ok,
        status: r.status,
        latencyMs: Date.now() - started,
        message: isWebvpnHtml ? 'WebVPN会话已过期或被拦截' : extractReplyPreview(r.text),
        pool: getPublicPoolState(),
      });
    } catch (err) {
      return sendJson(res, 200, {
        ok: false,
        status: 502,
        latencyMs: 0,
        message: err.message,
        pool: getPublicPoolState(),
      });
    }
  }

  if (method === 'POST' && pathname === '/api/pool/clients') {
    try {
      const raw = await readRawBody(req, 65536);
      const body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      const token =
        typeof body.token === 'string' && body.token.trim()
          ? body.token.trim()
          : `br_${crypto.randomBytes(24).toString('hex')}`;
      const entry = normalizePoolClient({
        name: body.name || `成员-${poolState.clients.length + 1}`,
        token,
        enabled: true,
      });
      poolState.clients.push(entry);
      savePoolState();
      broadcastStatus();
      return sendJson(res, 200, { ok: true, token, pool: getPublicPoolState() });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (method === 'POST' && pathname === '/api/pool/clients/toggle') {
    try {
      const raw = await readRawBody(req, 65536);
      const body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      const item = poolState.clients.find((c) => c.id === body.id);
      if (!item) return sendJson(res, 404, { ok: false, error: '未找到指定成员' });
      item.enabled = body.enabled !== undefined ? Boolean(body.enabled) : !item.enabled;
      savePoolState();
      broadcastStatus();
      return sendJson(res, 200, { ok: true, pool: getPublicPoolState() });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (method === 'POST' && pathname === '/api/pool/clients/delete') {
    try {
      const raw = await readRawBody(req, 65536);
      const body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      const before = poolState.clients.length;
      poolState.clients = poolState.clients.filter((c) => c.id !== body.id);
      if (poolState.clients.length === before) return sendJson(res, 404, { ok: false, error: '未找到指定成员' });
      savePoolState();
      broadcastStatus();
      return sendJson(res, 200, { ok: true, pool: getPublicPoolState() });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(`event: status\ndata: ${JSON.stringify(getPublicStatus())}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  if (method === 'POST' && pathname === '/api/config') {
    try {
      const raw = await readRawBody(req, 1024 * 1024);
      const patch = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      saveConfigPatch(patch);
      emitLog({ method: 'SYSTEM', path: '/api/config', model: '-', status: 200, durationMs: 0, kind: 'system' });
      broadcastStatus();
      return sendJson(res, 200, { ok: true, status: getPublicStatus() });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (method === 'POST' && pathname === '/api/generate-token') {
    try {
      const raw = await readRawBody(req, 65536);
      const body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      const token = `ai4s_${crypto.randomBytes(32).toString('hex')}`;
      if (body.save !== false) {
        saveConfigPatch({ bridgeToken: token });
        broadcastStatus();
      }
      return sendJson(res, 200, { ok: true, token });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (method === 'POST' && pathname === '/api/parse-curl') {
    try {
      const raw = await readRawBody(req, 512 * 1024);
      const body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      const parsed = parseCurlInput(body.curl || '');
      return sendJson(res, 200, { ok: true, ...parsed });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (method === 'POST' && pathname === '/api/wengine-encode') {
    try {
      const raw = await readRawBody(req, 65536);
      const body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      const url = computeDefaultWengineUrl(body.target || 'http://172.31.243.207');
      return sendJson(res, 200, { ok: true, url });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (method === 'POST' && pathname === '/api/keepalive') {
    const result = await runKeepaliveCheck();
    return sendJson(res, 200, { ok: true, webvpn: result });
  }

  if (method === 'GET' && pathname === '/api/webvpn/status') {
    return sendJson(res, 200, { ...webvpnSession.getPublicState(), creds: getPublicWebvpnCreds() });
  }

  if (method === 'GET' && pathname === '/api/webvpn/creds') {
    return sendJson(res, 200, getPublicWebvpnCreds());
  }

  if (method === 'POST' && pathname === '/api/webvpn/creds') {
    try {
      const raw = await readRawBody(req, 65536);
      const body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      const creds = saveWebvpnCreds({
        username: body.username,
        password: body.password,
        clear: body.clear === true,
      });
      emitLog({
        method: 'WEBVPN_CREDS',
        path: body.clear === true ? '/clear' : '/save',
        model: '-',
        status: 200,
        durationMs: 0,
        kind: 'system',
      });
      broadcastStatus();
      return sendJson(res, 200, { ok: true, creds });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (method === 'POST' && pathname === '/api/webvpn/login/start') {
    try {
      const raw = await readRawBody(req, 65536);
      const body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      const result = await webvpnSession.startBrowserLogin({
        loginUrl: typeof body.loginUrl === 'string' ? body.loginUrl : '',
        mode: typeof body.mode === 'string' ? body.mode : 'auto',
        timeoutMs: body.timeoutMs,
      });
      return sendJson(res, result.ok ? 200 : 400, result);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (method === 'POST' && pathname === '/api/webvpn/login/refresh-captcha') {
    const result = await webvpnSession.refreshCaptcha();
    return sendJson(res, result.ok ? 200 : 400, result);
  }

  if (method === 'POST' && pathname === '/api/webvpn/login/submit-captcha') {
    try {
      const raw = await readRawBody(req, 65536);
      const body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      const result = await webvpnSession.submitCaptcha(body.captcha);
      return sendJson(res, result.ok || result.retryCaptcha ? 200 : 400, result);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (method === 'POST' && pathname === '/api/webvpn/login/cancel') {
    const result = await webvpnSession.cancelBrowserLogin();
    return sendJson(res, 200, result);
  }

  if (method === 'POST' && pathname === '/api/test/acceptance') {
    try {
      const raw = await readRawBody(req, 65536);
      const body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      const result = await runAcceptanceTest(
        body.type || 'bridge',
        sanitizeModelName(body.model || 'Qwen3.8-Flash'),
        typeof body.message === 'string' && body.message ? body.message : '你好'
      );
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 400, { ok: false, detail: err.message });
    }
  }

  if (method === 'POST' && pathname === '/api/test/stream') {
    return handleAdminStreamTest(req, res);
  }

  if (method === 'POST' && pathname === '/api/test/benchmark') {
    try {
      const raw = await readRawBody(req, 65536);
      const body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
      const result = await runBenchmarkTest({
        model: body.model,
        prompt: body.prompt,
        maxTokens: body.maxTokens,
      });
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (method === 'GET') {
    return serveStaticFile(res, pathname);
  }

  return sendJson(res, 404, { error: 'Not Found' });
}

// ---------------- 启动与优雅退出 ----------------

const bridgeServer = http.createServer((req, res) => {
  handleBridgeRequest(req, res).catch((err) => {
    console.error('[Bridge Error]', err.message);
    if (!res.headersSent) {
      sendJson(res, 500, { error: { type: 'internal_error', message: 'Internal Server Error' } });
    } else if (!res.writableEnded) {
      res.end();
    }
  });
});

const adminServer = http.createServer((req, res) => {
  handleAdminRequest(req, res).catch((err) => {
    console.error('[Admin Error]', err.message);
    if (!res.headersSent) {
      sendJson(res, 500, { error: 'Internal Server Error' });
    } else if (!res.writableEnded) {
      res.end();
    }
  });
});

bridgeServer.requestTimeout = 0;
bridgeServer.headersTimeout = 60000;

process.on('uncaughtException', (err) => {
  console.error('[UncaughtException]', err.message);
});

process.on('unhandledRejection', (reason) => {
  console.error('[UnhandledRejection]', reason instanceof Error ? reason.message : String(reason));
});

function openBrowserUrl(url) {
  if (process.env.NO_OPEN_BROWSER === '1' || process.env.CI) {
    return;
  }
  try {
    let child = null;
    if (process.platform === 'win32') {
      child = spawn('cmd', ['/c', 'start', '', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
    } else if (process.platform === 'darwin') {
      child = spawn('open', [url], {
        detached: true,
        stdio: 'ignore',
      });
    } else if (
      process.platform === 'linux' &&
      !process.env.TERMUX_VERSION &&
      (process.env.DISPLAY || process.env.WAYLAND_DISPLAY)
    ) {
      child = spawn('xdg-open', [url], {
        detached: true,
        stdio: 'ignore',
      });
    }
    if (child) {
      child.on('error', () => {});
      child.unref();
    }
  } catch {
    // ignore browser launch error
  }
}

let serversStarted = 0;
function onServerReady() {
  serversStarted += 1;
  if (serversStarted === 2) {
    const adminBaseUrl = `http://${formatHostForUrl(config.adminHost)}:${config.adminPort}`;
    console.log(`AI4S Bridge listening on http://${formatHostForUrl(config.bridgeHost)}:${config.bridgePort}`);
    console.log(`Admin Console listening on ${adminBaseUrl}`);
    if (!config.adminAuthEnabled) {
      console.log('Admin Console auth disabled (ADMIN_AUTH_ENABLED=false; loopback + CSRF protection active)');
    } else if (adminTokenIsEphemeral) {
      console.log(`Admin Login URL: ${adminBaseUrl}/?token=${activeAdminToken}`);
      console.log(`Admin Token saved to: ${config.adminTokenFilePath}`);
    } else {
      console.log('Admin Console auth enabled (via configured ADMIN_TOKEN)');
    }
    const adminOpenUrl =
      config.adminAuthEnabled && adminTokenIsEphemeral
        ? `${adminBaseUrl}/?token=${activeAdminToken}`
        : adminBaseUrl;
    openBrowserUrl(adminOpenUrl);
    resetKeepaliveTimer();
    quotaGuard.startPolling();
    tokenBurner.startScheduler();
    if (getActiveWebvpnCookie() || isWebvpnUpstream()) {
      runKeepaliveCheck().catch(() => {});
    }
  }
}

bridgeServer.listen(config.bridgePort, config.bridgeHost, onServerReady);
adminServer.listen(config.adminPort, config.adminHost, onServerReady);

function shutdown() {
  if (keepaliveTimer) clearInterval(keepaliveTimer);
  quotaGuard.stopPolling();
  tokenBurner.shutdown();
  webvpnSession.shutdown();
  if (config.adminAuthEnabled && adminTokenIsEphemeral) {
    try {
      if (fs.existsSync(config.adminTokenFilePath)) {
        fs.unlinkSync(config.adminTokenFilePath);
      }
    } catch {
      // ignore cleanup error
    }
  }
  for (const client of sseClients) {
    try {
      client.end();
    } catch {
      // ignore
    }
  }
  bridgeServer.close(() => {});
  adminServer.close(() => {});
  setTimeout(() => process.exit(0), 500).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
