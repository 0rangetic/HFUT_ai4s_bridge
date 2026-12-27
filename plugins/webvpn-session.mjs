import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { spawn } from 'node:child_process';

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatTimestamp(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

const WENGINE_PREFIX_RE = /^(\/(?:https?|http-\d+)\/[0-9a-fA-F]+)/;
const STATIC_EXT_RE = /\.(?:woff2?|ttf|eot|otf|m?js|cjs|css|map|png|jpe?g|gif|svg|ico|webp|html?|pdf|mp4|webm)$/i;
const QUOTA_KEY_RE = /(?:^|_)(?:quota|quotas|balance|remaining|total_cost|hard_limit|credit|credits|usage)(?:$|_)/i;
const QUOTA_PATH_RE = /quota|balance|billing|credit|subscription/i;
const COMMON_QUOTA_PATHS = [
  '/v2/billing/me',
  '/api/user/quota',
  '/api/quota',
  '/api/user/balance',
  '/api/v1/quota',
  '/api/v1/user/quota',
  '/v1/dashboard/billing/subscription',
  '/api/billing/quota',
];
const OPENAPI_PREFERRED_QUOTA_PATHS = [
  '/v2/billing/me',
  '/v2/billing/me/usage-overview',
  '/v2/billing/my-group-model-quotas',
  '/api/user/quota',
  '/api/user/balance',
  '/v1/dashboard/billing/subscription',
];

export function pickQuotaPathFromOpenApi(spec) {
  const paths = spec && typeof spec === 'object' ? spec.paths : null;
  if (!paths || typeof paths !== 'object') return '';
  for (const preferred of OPENAPI_PREFERRED_QUOTA_PATHS) {
    if (paths[preferred] && paths[preferred].get) {
      return preferred;
    }
  }
  for (const [p, def] of Object.entries(paths)) {
    if (p.includes('{') || !def || !def.get) continue;
    if (/\/(?:billing\/me|my-quota|user\/quota|quota\/me|balance)$/i.test(p)) {
      return p;
    }
  }
  return '';
}

export function isStaticAssetPath(rawPath) {
  if (typeof rawPath !== 'string') return true;
  const cleaned = rawPath.split('?')[0].split('#')[0].trim();
  if (!cleaned || cleaned === '/') return true;
  if (/^\/(?:static|assets|_next|fonts)\//i.test(cleaned)) return true;
  return STATIC_EXT_RE.test(cleaned);
}

export function extractBalanceEndpointFromUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  let u;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    return '';
  }
  let relPath = u.pathname || '/';
  const wm = relPath.match(WENGINE_PREFIX_RE);
  if (wm) {
    relPath = relPath.slice(wm[1].length) || '/';
  }
  if (!relPath.startsWith('/')) relPath = `/${relPath}`;
  if (relPath === '/' || isStaticAssetPath(relPath)) return '';
  return `${relPath}${u.search || ''}`;
}

function hasQuotaKey(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 2) return false;
  if (Array.isArray(obj)) {
    return obj.length > 0 && typeof obj[0] === 'object' && hasQuotaKey(obj[0], depth + 1);
  }
  for (const [k, v] of Object.entries(obj)) {
    if (QUOTA_KEY_RE.test(k)) return true;
    if ((k === 'data' || k === 'result' || k === 'user') && v && typeof v === 'object') {
      if (hasQuotaKey(v, depth + 1)) return true;
    }
  }
  return false;
}

export function looksLikeQuotaEndpoint(urlPath, responseText) {
  if (isStaticAssetPath(urlPath)) return false;
  if (typeof responseText !== 'string' || !responseText.trim()) return false;
  let parsed;
  try {
    parsed = JSON.parse(responseText);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  if (hasQuotaKey(parsed)) return true;
  return QUOTA_PATH_RE.test(String(urlPath || ''));
}

export function parseCookieString(raw) {
  const map = new Map();
  if (typeof raw !== 'string') return map;
  let s = raw.replace(/[\r\n]+/g, ' ').trim();
  if (!s) return map;
  if (/^cookie\s*:/i.test(s)) {
    s = s.replace(/^cookie\s*:\s*/i, '').trim();
  }
  if (!s) return map;
  if (!s.includes('=') && /^[a-zA-Z0-9._-]+$/.test(s)) {
    map.set('wengine_vpn_ticketwebvpn_hfut_edu_cn', s);
    return map;
  }
  const parts = s.split(';');
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (!name) continue;
    map.set(name, val);
  }
  return map;
}

export function serializeCookieMap(map) {
  if (!(map instanceof Map) || map.size === 0) return '';
  const pairs = [];
  for (const [k, v] of map.entries()) {
    if (!k) continue;
    pairs.push(`${k}=${v}`);
  }
  return pairs.join('; ');
}

export function mergeSetCookieHeaders(currentCookieStr, setCookieHeader) {
  const oldMap = parseCookieString(currentCookieStr);
  const newMap = new Map(oldMap);
  const headers = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : typeof setCookieHeader === 'string' && setCookieHeader.trim()
      ? [setCookieHeader]
      : [];

  const updatedNames = [];
  const nowMs = Date.now();

  for (const rawHeader of headers) {
    if (typeof rawHeader !== 'string' || !rawHeader.trim()) continue;
    const segments = rawHeader.split(';').map((s) => s.trim()).filter(Boolean);
    if (segments.length === 0) continue;

    const first = segments[0];
    const eqIdx = first.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = first.slice(0, eqIdx).trim();
    const value = first.slice(eqIdx + 1).trim();
    if (!name) continue;

    let expired = value === '';
    for (let i = 1; i < segments.length; i += 1) {
      const attr = segments[i];
      const attrEq = attr.indexOf('=');
      if (attrEq <= 0) continue;
      const attrKey = attr.slice(0, attrEq).trim().toLowerCase();
      const attrVal = attr.slice(attrEq + 1).trim();
      if (attrKey === 'max-age') {
        const secs = Number(attrVal);
        if (Number.isFinite(secs) && secs <= 0) {
          expired = true;
        }
      } else if (attrKey === 'expires') {
        const expMs = Date.parse(attrVal);
        if (Number.isFinite(expMs) && expMs <= nowMs) {
          expired = true;
        }
      }
    }

    if (expired) {
      if (newMap.has(name)) {
        newMap.delete(name);
        if (!updatedNames.includes(name)) updatedNames.push(name);
      }
    } else if (newMap.get(name) !== value) {
      newMap.set(name, value);
      if (!updatedNames.includes(name)) updatedNames.push(name);
    }
  }

  let changed = oldMap.size !== newMap.size;
  if (!changed) {
    for (const [k, v] of newMap.entries()) {
      if (oldMap.get(k) !== v) {
        changed = true;
        break;
      }
    }
  }

  return {
    cookie: serializeCookieMap(newMap),
    changed,
    updatedNames,
  };
}

export function extractCookiesForHost(cdpCookies, targetHost) {
  if (!Array.isArray(cdpCookies) || !targetHost) return '';
  const hostLower = String(targetHost).trim().toLowerCase();
  const nowSec = Date.now() / 1000;
  const best = new Map();

  for (const c of cdpCookies) {
    if (!c || typeof c.name !== 'string' || !c.name.trim()) continue;
    if (typeof c.value !== 'string' || c.value === '') continue;
    if (typeof c.expires === 'number' && c.expires > 0 && c.expires < nowSec) {
      continue;
    }
    const rawDomain = String(c.domain || '').trim().toLowerCase();
    if (!rawDomain) continue;
    const isWildcard = rawDomain.startsWith('.');
    const bareDomain = isWildcard ? rawDomain.slice(1) : rawDomain;
    const matches =
      hostLower === bareDomain ||
      (isWildcard && hostLower.endsWith(`.${bareDomain}`)) ||
      (!isWildcard && hostLower === rawDomain);
    if (!matches) continue;

    // Prefer exact domain match, then longer suffix match
    const score = (hostLower === bareDomain && !isWildcard ? 10000 : 0) + bareDomain.length;
    const existing = best.get(c.name);
    if (!existing || score >= existing.score) {
      best.set(c.name, { value: c.value, score });
    }
  }

  const out = new Map();
  for (const [k, entry] of best.entries()) {
    out.set(k, entry.value);
  }
  return serializeCookieMap(out);
}

function browserDisplayName(filePath) {
  const lower = path.basename(filePath).toLowerCase();
  if (lower.includes('msedge') || lower.includes('edge')) return 'Microsoft Edge';
  if (lower.includes('chrome')) return 'Google Chrome';
  if (lower.includes('chromium')) return 'Chromium';
  if (lower.includes('brave')) return 'Brave';
  return path.basename(filePath);
}

export function detectInstalledBrowser(overridePath = '') {
  const explicit = String(overridePath || process.env.WEBVPN_BROWSER_PATH || '').trim();
  if (explicit) {
    if (fs.existsSync(explicit)) {
      return { found: true, path: explicit, name: browserDisplayName(explicit) };
    }
    return { found: false, path: explicit, name: '' };
  }

  const candidates = [];
  if (process.platform === 'win32') {
    const pf86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const pf = process.env.PROGRAMFILES || 'C:\\Program Files';
    const localAppData = process.env.LOCALAPPDATA || '';
    candidates.push(
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ...(localAppData
        ? [
            path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
            path.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
            path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
          ]
        : []),
      path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
    );
  } else {
    candidates.push(
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium'
    );
  }

  for (const p of candidates) {
    if (p && fs.existsSync(p)) {
      return { found: true, path: p, name: browserDisplayName(p) };
    }
  }
  return { found: false, path: '', name: '' };
}

export function formatDisconnectReason({ status = 0, location = '', contentType = '', preview = '', err = null } = {}) {
  if (err) {
    const code = String(err.code || '').toUpperCase();
    const msg = String(err.message || '');
    if (code === 'ETIMEDOUT' || msg.includes('TIMEOUT')) {
      return {
        status: 'error',
        code: 'network_timeout',
        message: '网络超时，请检查校园网连接或Clash直连规则',
      };
    }
    if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNREFUSED') {
      return {
        status: 'error',
        code: 'connection_reset',
        message: `连接中断(${code})，可能是网络波动或对端重置`,
      };
    }
    return {
      status: 'error',
      code: 'network_error',
      message: `保活连接失败:${code || msg || 'UNKNOWN'}`,
    };
  }

  const locLower = String(location || '').toLowerCase();
  const ctLower = String(contentType || '').toLowerCase();
  const previewStr = String(preview || '');

  if (status >= 300 && status < 400) {
    return {
      status: 'expired',
      code: 'session_redirect_login',
      message: locLower.includes('/login') || locLower.includes('cas')
        ? `会话已过期(HTTP ${status}跳转登录页)，请点击一键登录WebVPN`
        : `上游返回重定向(HTTP ${status})，WebVPN会话可能已过期`,
    };
  }

  const looksLikeLoginHtml =
    ctLower.includes('text/html') &&
    (previewStr.includes('cas/login') ||
      previewStr.includes('统一身份认证') ||
      previewStr.includes('login-box') ||
      previewStr.includes('authserver'));

  if (looksLikeLoginHtml) {
    return {
      status: 'expired',
      code: 'session_login_page',
      message: `会话已过期(HTTP ${status}返回登录页)，请点击一键登录WebVPN`,
    };
  }

  if (status >= 200 && status < 300) {
    return {
      status: 'online',
      code: 'ok',
      message: `会话有效(HTTP ${status})`,
    };
  }

  return {
    status: 'error',
    code: 'http_error',
    message: `保活异常(HTTP ${status})`,
  };
}

function getFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error('无法分配本地调试端口'));
      });
    });
  });
}

function fetchLocalJson(url, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if ((res.statusCode || 0) < 200 || (res.statusCode || 0) >= 300) {
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('CDP_HTTP_TIMEOUT')));
    req.on('error', reject);
  });
}

function sendCdpCommand(wsUrl, method, params = {}, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    if (typeof globalThis.WebSocket !== 'function') {
      return reject(new Error('当前Node环境不支持原生WebSocket'));
    }
    let settled = false;
    let ws = null;
    const msgId = 1;

    const timer = setTimeout(() => {
      finish(new Error(`CDP命令超时:${method}`));
    }, timeoutMs);

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (ws && (ws.readyState === 0 || ws.readyState === 1)) {
          ws.close();
        }
      } catch {
        // ignore
      }
      if (err) reject(err);
      else resolve(result);
    };

    try {
      ws = new globalThis.WebSocket(wsUrl);
    } catch (err) {
      return finish(err);
    }

    ws.addEventListener('open', () => {
      try {
        ws.send(JSON.stringify({ id: msgId, method, params }));
      } catch (err) {
        finish(err);
      }
    });

    ws.addEventListener('message', (event) => {
      try {
        const text = typeof event.data === 'string' ? event.data : String(event.data || '');
        const msg = JSON.parse(text);
        if (msg && msg.id === msgId) {
          if (msg.error) {
            finish(new Error(msg.error.message || `CDP error: ${method}`));
          } else {
            finish(null, msg.result || {});
          }
        }
      } catch {
        // ignore non-JSON frames
      }
    });

    ws.addEventListener('error', () => {
      finish(new Error(`CDP WebSocket连接失败:${method}`));
    });

    ws.addEventListener('close', () => {
      if (!settled) {
        finish(new Error(`CDP WebSocket已关闭:${method}`));
      }
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function probeHttp(targetUrl, cookie, timeoutMs = 15000) {
  const clientMod = targetUrl.protocol === 'https:' ? https : http;
  const started = Date.now();
  return new Promise((resolve) => {
    const req = clientMod.request(
      targetUrl,
      {
        method: 'GET',
        timeout: timeoutMs,
        headers: {
          Host: targetUrl.host,
          Cookie: cookie,
          'Accept-Encoding': 'identity',
          'User-Agent': 'HFUT-AI4S-Bridge/1.0',
        },
      },
      (res) => {
        const status = res.statusCode || 0;
        const location = String(res.headers.location || '');
        const contentType = String(res.headers['content-type'] || '');
        const setCookie = res.headers['set-cookie'];
        const chunks = [];
        let bytes = 0;

        res.on('data', (c) => {
          if (bytes < 4096) {
            chunks.push(c);
            bytes += c.length;
          }
        });

        res.on('end', () => {
          resolve({
            status,
            location,
            contentType,
            setCookie,
            preview: Buffer.concat(chunks).toString('utf8'),
            durationMs: Date.now() - started,
            err: null,
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('KEEPALIVE_TIMEOUT'), { code: 'ETIMEDOUT' }));
    });

    req.on('error', (err) => {
      resolve({
        status: 0,
        location: '',
        contentType: '',
        setCookie: undefined,
        preview: '',
        durationMs: Date.now() - started,
        err,
      });
    });

    req.end();
  });
}

export function createWebvpnSessionManager({
  getActiveCookie,
  saveCookie,
  getUpstreamBaseUrl,
  isWebvpnUpstream,
  getWebvpnOrigin,
  getProfileDir,
  getCreds = () => ({ username: '', password: '' }),
  shouldAutoDiscoverQuota = () => false,
  onQuotaDiscovered = () => {},
  browserPathOverride = '',
  onLog = () => {},
  onStatusChange = () => {},
  pollIntervalMs = 1200,
  ticketCookieName = '',
} = {}) {
  const initialBrowser = detectInstalledBrowser(browserPathOverride);

  const state = {
    status: 'unknown', // unknown | online | expired | error | unconfigured
    lastCheckedAt: null,
    lastHttpStatus: null,
    lastMessage: '尚未检测',
    lastReasonCode: '',
    cookieRenewCount: 0,
    lastRenewedAt: null,
    portalOk: null,
    channelOk: null,
  };

  const loginState = {
    status: 'idle', // idle | launching | waiting_user | waiting_captcha | submitting | verifying | success | cancelled | error
    mode: '', // '' | headless | visible
    message: '',
    errorDetail: '',
    captchaDataUrl: '',
    startedAt: null,
    finishedAt: null,
    browserName: initialBrowser.name || '',
    browserFound: initialBrowser.found,
    loginUrl: '',
  };

  let activeSession = null;

  function getLoginState() {
    const detected = detectInstalledBrowser(browserPathOverride);
    loginState.browserFound = detected.found;
    if (detected.name && !loginState.browserName) {
      loginState.browserName = detected.name;
    }
    return { ...loginState };
  }

  function getPublicState() {
    return {
      ...state,
      login: getLoginState(),
    };
  }

  function applyUpstreamSetCookie(setCookieHeader, source = 'proxy') {
    if (!setCookieHeader) return { changed: false, updatedNames: [] };
    const current = getActiveCookie();
    const merged = mergeSetCookieHeaders(current, setCookieHeader);
    if (!merged.changed || !merged.cookie) {
      return { changed: false, updatedNames: [] };
    }
    try {
      saveCookie(merged.cookie);
      state.cookieRenewCount += 1;
      state.lastRenewedAt = formatTimestamp();
      onLog({
        method: 'COOKIE_RENEW',
        path: `/${source}`,
        model: '-',
        status: 200,
        durationMs: 0,
        kind: 'keepalive',
      });
      onStatusChange();
      return { changed: true, updatedNames: merged.updatedNames };
    } catch {
      return { changed: false, updatedNames: [] };
    }
  }

  function markExpired(httpStatus, message, reasonCode = 'session_expired') {
    state.status = 'expired';
    state.lastCheckedAt = formatTimestamp();
    state.lastHttpStatus = httpStatus;
    state.lastMessage = message;
    state.lastReasonCode = reasonCode;
    state.portalOk = false;
    state.channelOk = false;
    onStatusChange();
  }

  async function verifyCookieOnline(cookie, originOverride = '') {
    const origin = originOverride || getWebvpnOrigin();
    const targetUrl = new URL('/', origin);
    const res = await probeHttp(targetUrl, cookie, 15000);
    const classified = formatDisconnectReason(res);
    return {
      ok: classified.status === 'online',
      status: res.status,
      reasonCode: classified.code,
      message: classified.message,
      setCookie: res.setCookie,
      durationMs: res.durationMs,
      classifiedStatus: classified.status,
    };
  }

  async function runKeepaliveCheck() {
    const cookie = getActiveCookie();
    if (!cookie) {
      state.status = isWebvpnUpstream() ? 'unconfigured' : 'unknown';
      state.lastCheckedAt = formatTimestamp();
      state.lastHttpStatus = null;
      state.lastReasonCode = isWebvpnUpstream() ? 'cookie_missing' : '';
      state.lastMessage = isWebvpnUpstream() ? '未配置WebVPN Cookie' : '当前为直连模式（未配置Cookie）';
      state.portalOk = null;
      state.channelOk = null;
      onStatusChange();
      return getPublicState();
    }

    const origin = getWebvpnOrigin();
    const portalUrl = new URL('/', origin);
    const portalResult = await probeHttp(portalUrl, cookie, 15000);
    const portalClass = formatDisconnectReason(portalResult);

    if (portalClass.status === 'online' && portalResult.setCookie) {
      applyUpstreamSetCookie(portalResult.setCookie, 'keepalive');
    }

    state.lastCheckedAt = formatTimestamp();
    state.lastHttpStatus = portalResult.err ? null : portalResult.status;
    state.portalOk = portalClass.status === 'online';
    state.channelOk = null;

    let finalStatus = portalClass.status;
    let finalCode = portalClass.code;
    let finalMessage = portalClass.message;
    let totalDurationMs = portalResult.durationMs;

    if (portalClass.status === 'online' && isWebvpnUpstream()) {
      const latestCookie = getActiveCookie();
      const base = String(getUpstreamBaseUrl() || '').replace(/\/+$/, '');
      if (base) {
        let channelUrl = null;
        try {
          channelUrl = new URL(`${base}/v1/models`);
        } catch {
          channelUrl = null;
        }
        if (channelUrl) {
          const chanResult = await probeHttp(channelUrl, latestCookie, 15000);
          totalDurationMs += chanResult.durationMs;
          if (chanResult.setCookie && !chanResult.err && chanResult.status < 300) {
            applyUpstreamSetCookie(chanResult.setCookie, 'keepalive');
          }
          if (chanResult.err) {
            const chanClass = formatDisconnectReason(chanResult);
            state.channelOk = false;
            finalStatus = 'error';
            finalCode = chanClass.code;
            finalMessage = `门户在线，但AI4S通道异常:${chanClass.message}`;
          } else {
            const chanCt = String(chanResult.contentType || '').toLowerCase();
            const isChanRedirect = chanResult.status >= 300 && chanResult.status < 400;
            const isChanHtmlLogin =
              chanCt.includes('text/html') &&
              (chanResult.preview.includes('cas/login') ||
                chanResult.preview.includes('统一身份认证') ||
                chanResult.preview.includes('authserver'));

            if (isChanRedirect || isChanHtmlLogin) {
              state.channelOk = false;
              finalStatus = 'expired';
              finalCode = isChanRedirect ? 'channel_redirect_login' : 'channel_login_page';
              finalMessage = `门户在线，但AI4S通道会话已失效(HTTP ${chanResult.status})，请重新登录WebVPN`;
            } else if (chanResult.status >= 200 && chanResult.status < 500) {
              // 2xx / 401 / 403 / 404 (non-HTML) all mean WebVPN tunnel forwarded through to AI4S
              state.channelOk = true;
              finalStatus = 'online';
              finalCode = 'ok';
              finalMessage = `会话有效(门户${portalResult.status}/通道${chanResult.status})`;
            } else {
              state.channelOk = false;
              finalStatus = 'error';
              finalCode = 'channel_http_error';
              finalMessage = `门户在线，AI4S通道返回HTTP ${chanResult.status}`;
            }
          }
        }
      }
    }

    state.status = finalStatus;
    state.lastReasonCode = finalCode;
    state.lastMessage = finalMessage;

    onLog({
      method: 'KEEPALIVE',
      path: portalUrl.pathname,
      model: '-',
      status: portalResult.err ? 502 : portalResult.status,
      durationMs: totalDurationMs,
      kind: 'keepalive',
    });
    onStatusChange();
    return getPublicState();
  }

  async function getPageWsUrl(cdpPort) {
    const list = await fetchLocalJson(`http://127.0.0.1:${cdpPort}/json/list`, 2500);
    if (!Array.isArray(list) || list.length === 0) return '';
    const page =
      list.find((t) => t && t.type === 'page' && t.webSocketDebuggerUrl && !String(t.url || '').startsWith('devtools://')) ||
      list.find((t) => t && t.webSocketDebuggerUrl && !String(t.url || '').startsWith('devtools://')) ||
      list[0];
    return page?.webSocketDebuggerUrl || '';
  }

  async function evalInPage(pageWsUrl, expression, awaitPromise = true, timeoutMs = 8000) {
    const res = await sendCdpCommand(
      pageWsUrl,
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise },
      timeoutMs
    );
    if (res?.exceptionDetails) {
      const msg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || '页面脚本执行异常';
      throw new Error(msg);
    }
    return res?.result?.value;
  }

  async function captureCaptchaFromPage(pageWsUrl) {
    const extractExpr = `(async () => {
      const pick = () =>
        document.querySelector('#code-page') ||
        document.querySelector('img.captcha-img') ||
        document.querySelector('img[src*="vercode"]') ||
        document.querySelector('img[src*="captcha"]');
      const deadline = Date.now() + 6000;
      let img = pick();
      while (Date.now() < deadline) {
        img = pick();
        if (img && img.complete && img.naturalWidth > 0) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      if (!img) return { ok: false, error: '未在登录页找到图形验证码图片' };
      try {
        const w = img.naturalWidth || img.width || 120;
        const h = img.naturalHeight || img.height || 40;
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        return { ok: true, dataUrl: canvas.toDataURL('image/png') };
      } catch (e) {
        const rect = img.getBoundingClientRect();
        return {
          ok: false,
          needScreenshot: true,
          clip: { x: Math.max(0, rect.x), y: Math.max(0, rect.y), width: Math.max(1, rect.width), height: Math.max(1, rect.height), scale: 1 },
        };
      }
    })()`;

    const res = await evalInPage(pageWsUrl, extractExpr, true, 10000);
    if (res && res.ok && typeof res.dataUrl === 'string' && res.dataUrl.startsWith('data:image/')) {
      return res.dataUrl;
    }
    if (res && res.needScreenshot && res.clip) {
      const shot = await sendCdpCommand(
        pageWsUrl,
        'Page.captureScreenshot',
        { format: 'png', clip: res.clip },
        6000
      );
      if (shot?.data) {
        return `data:image/png;base64,${shot.data}`;
      }
    }
    throw new Error(res?.error || '未能抓取图形验证码图片');
  }

  async function readPageError(pageWsUrl) {
    const expr = `(() => {
      const selectors = ['#errormsg', '.errormsg', '#msg', '.error-msg', '.alert-danger', '.tip-error', '#login-error'];
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (el) {
          const text = String(el.innerText || el.textContent || '').trim();
          if (text) return text.slice(0, 120);
        }
      }
      const bodyText = String(document.body?.innerText || '');
      const m = bodyText.match(/(验证码错误|验证码不正确|验证码已失效|密码错误|账号或密码错误|用户名或密码错误|认证失败|Invalid credentials|Invalid captcha)/i);
      return m ? m[1] : '';
    })()`;
    try {
      const val = await evalInPage(pageWsUrl, expr, false, 3000);
      return typeof val === 'string' ? val.trim() : '';
    } catch {
      return '';
    }
  }

  async function readCdpCookies(cdpPort) {
    try {
      const version = await fetchLocalJson(`http://127.0.0.1:${cdpPort}/json/version`, 2000);
      if (version && version.webSocketDebuggerUrl) {
        const res = await sendCdpCommand(version.webSocketDebuggerUrl, 'Storage.getCookies', {}, 4000);
        if (Array.isArray(res?.cookies)) return res.cookies;
      }
    } catch {
      // fallback to page target below
    }
    const list = await fetchLocalJson(`http://127.0.0.1:${cdpPort}/json/list`, 2000);
    if (Array.isArray(list)) {
      const page = list.find((t) => t && t.webSocketDebuggerUrl) || list[0];
      if (page?.webSocketDebuggerUrl) {
        const res = await sendCdpCommand(page.webSocketDebuggerUrl, 'Network.getAllCookies', {}, 4000);
        if (Array.isArray(res?.cookies)) return res.cookies;
      }
    }
    return [];
  }

  async function closeBrowserGracefully(session) {
    if (!session) return;
    session.closing = true;
    if (session.pollTimer) {
      clearTimeout(session.pollTimer);
      session.pollTimer = null;
    }
    if (session.timeoutTimer) {
      clearTimeout(session.timeoutTimer);
      session.timeoutTimer = null;
    }
    try {
      if (session.cdpPort) {
        const version = await fetchLocalJson(`http://127.0.0.1:${session.cdpPort}/json/version`, 1500);
        if (version?.webSocketDebuggerUrl) {
          await sendCdpCommand(version.webSocketDebuggerUrl, 'Browser.close', {}, 2000);
        }
      }
    } catch {
      // ignore CDP close error and fall back to killing process
    }
    const child = session.child;
    if (child && child.exitCode === null && !child.killed) {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      await sleep(300);
      if (child.exitCode === null && !child.killed) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }
    if (activeSession === session) {
      activeSession = null;
    }
  }

  function hasTicketCookie(cookieStr) {
    const map = parseCookieString(cookieStr);
    if (ticketCookieName) {
      return Boolean(map.get(ticketCookieName));
    }
    for (const [k, v] of map.entries()) {
      if (k.toLowerCase().includes('wengine_vpn_ticket') && v) return true;
    }
    return false;
  }

  function probeHttpWithHeaders(targetUrl, headers = {}, timeoutMs = 8000, maxBytes = 65536) {
    const clientMod = targetUrl.protocol === 'https:' ? https : http;
    return new Promise((resolve) => {
      const req = clientMod.request(
        targetUrl,
        {
          method: 'GET',
          timeout: timeoutMs,
          headers: {
            Host: targetUrl.host,
            Accept: 'application/json',
            'Accept-Encoding': 'identity',
            'User-Agent': 'HFUT-AI4S-Bridge/1.0',
            ...headers,
          },
        },
        (res) => {
          const status = res.statusCode || 0;
          const ct = String(res.headers['content-type'] || '').toLowerCase();
          const chunks = [];
          let bytes = 0;
          res.on('data', (c) => {
            if (bytes < maxBytes) {
              chunks.push(c);
              bytes += c.length;
            }
          });
          res.on('end', () => {
            resolve({ status, contentType: ct, text: Buffer.concat(chunks).toString('utf8'), err: null });
          });
        }
      );
      req.on('timeout', () => req.destroy(new Error('TIMEOUT')));
      req.on('error', (err) => resolve({ status: 0, contentType: '', text: '', err }));
      req.end();
    });
  }

  async function sniffQuotaViaCdp(pageWsUrl, upstreamBaseUrl, timeoutMs = 5000) {
    if (!pageWsUrl || !upstreamBaseUrl || typeof globalThis.WebSocket !== 'function') {
      return null;
    }
    return new Promise((resolve) => {
      let settled = false;
      let ws = null;
      let nextId = 1;
      const pendingResponses = new Map();
      const bodyRequests = new Map();

      const finish = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          if (ws && (ws.readyState === 0 || ws.readyState === 1)) ws.close();
        } catch {
          // ignore
        }
        resolve(val);
      };

      const timer = setTimeout(() => finish(null), Math.max(1500, timeoutMs));

      const send = (method, params = {}) => {
        const id = nextId++;
        try {
          ws.send(JSON.stringify({ id, method, params }));
        } catch {
          return 0;
        }
        return id;
      };

      try {
        ws = new globalThis.WebSocket(pageWsUrl);
      } catch {
        return finish(null);
      }

      ws.addEventListener('open', () => {
        send('Network.enable');
        send('Page.navigate', { url: upstreamBaseUrl });
      });

      ws.addEventListener('message', (event) => {
        if (settled) return;
        let msg;
        try {
          msg = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data || ''));
        } catch {
          return;
        }
        if (msg.method === 'Network.responseReceived') {
          const resp = msg.params?.response || {};
          const mime = String(resp.mimeType || '').toLowerCase();
          const reqUrl = String(resp.url || '');
          const status = Number(resp.status || 0);
          if (status >= 200 && status < 300 && mime.includes('json')) {
            const relPath = extractBalanceEndpointFromUrl(reqUrl);
            if (relPath && msg.params?.requestId) {
              const id = send('Network.getResponseBody', { requestId: msg.params.requestId });
              if (id > 0) {
                bodyRequests.set(id, { relPath, method: 'GET' });
                pendingResponses.set(msg.params.requestId, relPath);
              }
            }
          }
          return;
        }
        if (msg.id && bodyRequests.has(msg.id)) {
          const meta = bodyRequests.get(msg.id);
          bodyRequests.delete(msg.id);
          const body = String(msg.result?.body || '');
          if (body && looksLikeQuotaEndpoint(meta.relPath, body)) {
            finish({ ok: true, balanceUrl: meta.relPath, balanceMethod: meta.method, source: 'cdp' });
          }
        }
      });

      ws.addEventListener('error', () => finish(null));
      ws.addEventListener('close', () => finish(null));
    });
  }

  async function discoverQuotaEndpoint({
    upstreamBaseUrl = '',
    cookie = '',
    apiKey = '',
    pageWsUrl = '',
    timeoutMs = 8000,
  } = {}) {
    const base = String(upstreamBaseUrl || getUpstreamBaseUrl?.() || '').trim().replace(/\/+$/, '');
    if (!base) {
      return { ok: false, error: '未配置上游地址(UPSTREAM_BASE_URL)' };
    }
    const headers = {};
    const activeCookie = cookie || getActiveCookie?.() || '';
    if (activeCookie) headers.Cookie = activeCookie;
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    // 1. Prefer OpenAPI schema discovery (works on GPUStack / HFUT AI4S without API key management perm)
    try {
      const openApiUrl = new URL(`${base}/openapi.json`);
      const specHeaders = activeCookie ? { Cookie: activeCookie } : {};
      const specRes = await probeHttpWithHeaders(openApiUrl, specHeaders, 6000, 4 * 1024 * 1024);
      if (!specRes.err && specRes.status >= 200 && specRes.status < 300 && specRes.contentType.includes('json')) {
        const spec = JSON.parse(specRes.text);
        const foundPath = pickQuotaPathFromOpenApi(spec);
        if (foundPath) {
          return { ok: true, balanceUrl: foundPath, balanceMethod: 'GET', source: 'openapi' };
        }
      }
    } catch {
      // fall through to path probing
    }

    for (const relPath of COMMON_QUOTA_PATHS) {
      let targetUrl;
      try {
        targetUrl = new URL(`${base}${relPath}`);
      } catch {
        continue;
      }
      const res = await probeHttpWithHeaders(targetUrl, headers, 4000);
      if (res.err || res.status < 200 || res.status >= 300) continue;
      if (res.contentType.includes('text/html')) continue;
      if (looksLikeQuotaEndpoint(relPath, res.text)) {
        return { ok: true, balanceUrl: relPath, balanceMethod: 'GET', source: 'probe' };
      }
    }

    if (pageWsUrl) {
      const sniffed = await sniffQuotaViaCdp(pageWsUrl, base, Math.min(timeoutMs, 5000));
      if (sniffed?.ok) {
        return sniffed;
      }
    }

    return {
      ok: false,
      error: '未自动探测到上游额度查询接口，请粘贴该接口的Copy as cURL或手动填写路径',
    };
  }

  async function completeUpstreamCasSso(session, currentCookieStr) {
    try {
      if (!isWebvpnUpstream?.()) return currentCookieStr;
      const base = String(getUpstreamBaseUrl?.() || '').trim().replace(/\/+$/, '');
      if (!base) return currentCookieStr;
      const pageWsUrl = session.pageWsUrl || (await getPageWsUrl(session.cdpPort));
      if (!pageWsUrl) return currentCookieStr;
      session.pageWsUrl = pageWsUrl;

      const ssoUrl = `${base}/auth/cas/login`;
      const beforeMap = parseCookieString(currentCookieStr);
      await sendCdpCommand(pageWsUrl, 'Page.navigate', { url: ssoUrl }, 5000);

      const deadline = Date.now() + 6000;
      while (Date.now() < deadline) {
        await sleep(400);
        const cookies = await readCdpCookies(session.cdpPort);
        const nextCookieStr = extractCookiesForHost(cookies, session.targetHost);
        if (!nextCookieStr) continue;
        const nextMap = parseCookieString(nextCookieStr);
        let hasNewNonVpnCookie = false;
        for (const k of nextMap.keys()) {
          if (!beforeMap.has(k) && !k.toLowerCase().includes('wengine_vpn_ticket')) {
            hasNewNonVpnCookie = true;
            break;
          }
        }
        let billingOk = false;
        if (!hasNewNonVpnCookie) {
          const probe = await probeHttpWithHeaders(
            new URL(`${base}/v2/billing/me`),
            { Cookie: nextCookieStr },
            2500
          );
          billingOk = !probe.err && probe.status === 200 && probe.contentType.includes('json');
        }
        if (hasNewNonVpnCookie || billingOk) {
          const mergedMap = new Map(beforeMap);
          for (const [k, v] of nextMap.entries()) {
            mergedMap.set(k, v);
          }
          const combined = serializeCookieMap(mergedMap);
          if (combined) {
            saveCookie(combined);
            loginState.message = '登录成功，已同步捕获WebVPN与AI4S会话Cookie';
            onLog({
              method: 'AI4S_SSO',
              path: '/auth/cas/login',
              model: '-',
              status: 200,
              durationMs: 0,
              kind: 'system',
            });
            onStatusChange();
            return combined;
          }
        }
      }
    } catch {
      // never fail WebVPN login due to optional AI4S SSO capture
    }
    return currentCookieStr;
  }

  async function maybeAutoDiscoverQuota(cookieStr, pageWsUrl = '') {
    try {
      if (typeof shouldAutoDiscoverQuota !== 'function' || !shouldAutoDiscoverQuota()) {
        return;
      }
      const found = await discoverQuotaEndpoint({
        upstreamBaseUrl: getUpstreamBaseUrl?.() || '',
        cookie: cookieStr,
        pageWsUrl,
        timeoutMs: 5000,
      });
      if (found?.ok && typeof onQuotaDiscovered === 'function') {
        onQuotaDiscovered(found);
      }
    } catch {
      // never fail login flow due to quota discovery
    }
  }

  function finishLoginSuccess(session, cookieStr, durationMs, message) {
    saveCookie(cookieStr);
    session.done = true;
    loginState.status = 'success';
    loginState.message = message;
    loginState.errorDetail = '';
    loginState.captchaDataUrl = '';
    loginState.finishedAt = formatTimestamp();
    onLog({
      method: 'WEBVPN_LOGIN',
      path: '/login',
      model: '-',
      status: 200,
      durationMs,
      kind: 'system',
    });
    onStatusChange();
  }

  async function startBrowserLogin({ loginUrl = '', mode = 'auto', timeoutMs = 300000 } = {}) {
    if (
      activeSession &&
      ['launching', 'waiting_user', 'waiting_captcha', 'submitting', 'verifying'].includes(loginState.status)
    ) {
      return { ok: true, alreadyRunning: true, login: getLoginState() };
    }

    const browser = detectInstalledBrowser(browserPathOverride);
    if (!browser.found) {
      loginState.status = 'error';
      loginState.mode = '';
      loginState.captchaDataUrl = '';
      loginState.errorDetail = '';
      loginState.browserFound = false;
      loginState.browserName = '';
      loginState.message = '未检测到本机Edge/Chrome浏览器，请使用下方cURL方式导入';
      loginState.finishedAt = formatTimestamp();
      onStatusChange();
      return { ok: false, error: loginState.message, login: getLoginState() };
    }

    const creds = typeof getCreds === 'function' ? getCreds() : { username: '', password: '' };
    const hasCreds = Boolean(creds && creds.username && creds.password);
    const effectiveMode =
      mode === 'visible'
        ? 'visible'
        : mode === 'headless'
          ? 'headless'
          : hasCreds
            ? 'headless'
            : 'visible';

    if (effectiveMode === 'headless' && !hasCreds) {
      loginState.status = 'error';
      loginState.mode = 'headless';
      loginState.captchaDataUrl = '';
      loginState.errorDetail = '请先保存WebVPN统一身份认证账号密码';
      loginState.message = loginState.errorDetail;
      loginState.finishedAt = formatTimestamp();
      onStatusChange();
      return { ok: false, error: loginState.errorDetail, login: getLoginState() };
    }

    let targetLoginUrl = '';
    try {
      const defaultUrl =
        effectiveMode === 'headless'
          ? `${getWebvpnOrigin()}/login?cas_login=true`
          : getWebvpnOrigin();
      const candidate = String(loginUrl || '').trim() || defaultUrl;
      const parsed = new URL(candidate);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('登录地址必须以http://或https://开头');
      }
      targetLoginUrl = parsed.toString();
    } catch (err) {
      loginState.status = 'error';
      loginState.captchaDataUrl = '';
      loginState.message = err.message || '登录地址无效';
      loginState.finishedAt = formatTimestamp();
      onStatusChange();
      return { ok: false, error: loginState.message, login: getLoginState() };
    }

    const targetOrigin = new URL(targetLoginUrl).origin;
    const targetHost = new URL(targetLoginUrl).hostname;
    const profileDir =
      typeof getProfileDir === 'function'
        ? getProfileDir()
        : path.join(process.cwd(), '.webvpn_browser_profile');
    if (!fs.existsSync(profileDir)) {
      fs.mkdirSync(profileDir, { recursive: true });
    }

    const cdpPort = await getFreeLoopbackPort();
    const browserArgs = [
      `--remote-debugging-port=${cdpPort}`,
      '--remote-debugging-address=127.0.0.1',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      ...(effectiveMode === 'headless'
        ? ['--headless=new', '--disable-gpu', '--window-size=1280,800']
        : ['--new-window', '--window-size=560,800']),
      targetLoginUrl,
    ];

    const isNodeScript = /\.(mjs|cjs|js)$/i.test(browser.path);
    const spawnCmd = isNodeScript ? process.execPath : browser.path;
    const spawnArgs = isNodeScript ? [browser.path, ...browserArgs] : browserArgs;

    loginState.status = 'launching';
    loginState.mode = effectiveMode;
    loginState.captchaDataUrl = '';
    loginState.errorDetail = '';
    loginState.browserFound = true;
    loginState.browserName = browser.name;
    loginState.loginUrl = targetLoginUrl;
    loginState.startedAt = formatTimestamp();
    loginState.finishedAt = null;
    loginState.message =
      effectiveMode === 'headless'
        ? '正在后台加载登录页面并获取图形验证码...'
        : `正在启动${browser.name}登录窗口...`;
    onStatusChange();

    let child;
    try {
      child = spawn(spawnCmd, spawnArgs, {
        stdio: 'ignore',
        windowsHide: effectiveMode === 'headless',
      });
    } catch (err) {
      loginState.status = 'error';
      loginState.captchaDataUrl = '';
      loginState.message = `启动浏览器失败:${err.message}`;
      loginState.finishedAt = formatTimestamp();
      onStatusChange();
      return { ok: false, error: loginState.message, login: getLoginState() };
    }

    const session = {
      child,
      cdpPort,
      mode: effectiveMode,
      targetOrigin,
      targetHost,
      pollTimer: null,
      timeoutTimer: null,
      closing: false,
      done: false,
      pageWsUrl: '',
    };
    activeSession = session;

    child.on('error', (err) => {
      if (session.done || session.closing) return;
      session.done = true;
      if (session.pollTimer) clearTimeout(session.pollTimer);
      if (session.timeoutTimer) clearTimeout(session.timeoutTimer);
      if (activeSession === session) activeSession = null;
      loginState.status = 'error';
      loginState.captchaDataUrl = '';
      loginState.message = `浏览器进程异常:${err.message}`;
      loginState.finishedAt = formatTimestamp();
      onStatusChange();
    });

    child.on('exit', () => {
      if (session.done || session.closing) return;
      session.done = true;
      if (session.pollTimer) clearTimeout(session.pollTimer);
      if (session.timeoutTimer) clearTimeout(session.timeoutTimer);
      if (activeSession === session) activeSession = null;
      if (loginState.status !== 'success' && loginState.status !== 'error') {
        loginState.status = 'cancelled';
        loginState.captchaDataUrl = '';
        loginState.message = '登录窗口已关闭，未获取到有效会话';
        loginState.finishedAt = formatTimestamp();
        onStatusChange();
      }
    });

    const effectiveTimeoutMs = Math.max(5000, Math.min(600000, Number(timeoutMs) || 300000));
    session.timeoutTimer = setTimeout(() => {
      if (session.done) return;
      session.done = true;
      loginState.status = 'error';
      loginState.captchaDataUrl = '';
      loginState.message = '等待登录超时，请重试';
      loginState.finishedAt = formatTimestamp();
      onStatusChange();
      closeBrowserGracefully(session).catch(() => {});
    }, effectiveTimeoutMs);
    if (typeof session.timeoutTimer.unref === 'function') session.timeoutTimer.unref();

    const waitAndRun = async () => {
      let cdpReady = false;
      const readyDeadline = Date.now() + 10000;
      while (!session.done && !session.closing && Date.now() < readyDeadline) {
        try {
          const ver = await fetchLocalJson(`http://127.0.0.1:${cdpPort}/json/version`, 1500);
          if (ver && ver.webSocketDebuggerUrl) {
            cdpReady = true;
            break;
          }
        } catch {
          // retry
        }
        await sleep(300);
      }

      if (session.done || session.closing) return;
      if (!cdpReady) {
        session.done = true;
        loginState.status = 'error';
        loginState.captchaDataUrl = '';
        loginState.message = '无法连接浏览器调试端口(可能已有同类窗口占用该配置目录)，请关闭后重试';
        loginState.finishedAt = formatTimestamp();
        onStatusChange();
        await closeBrowserGracefully(session);
        return;
      }

      if (effectiveMode === 'headless') {
        try {
          const cookies = await readCdpCookies(cdpPort);
          const cookieStr = extractCookiesForHost(cookies, targetHost);
          if (cookieStr && hasTicketCookie(cookieStr)) {
            const existingCheck = await verifyCookieOnline(cookieStr, targetOrigin);
            if (!session.done && !session.closing && existingCheck.ok) {
              const merged = existingCheck.setCookie
                ? mergeSetCookieHeaders(cookieStr, existingCheck.setCookie).cookie
                : cookieStr;
              finishLoginSuccess(session, merged || cookieStr, existingCheck.durationMs, '检测到有效会话，已自动更新Cookie并关闭后台页面');
              const ssoCookie = await completeUpstreamCasSso(session, merged || cookieStr);
              await maybeAutoDiscoverQuota(ssoCookie, session.pageWsUrl);
              await closeBrowserGracefully(session);
              await runKeepaliveCheck().catch(() => {});
              return;
            }
          }

          let pageWsUrl = '';
          const pageDeadline = Date.now() + 10000;
          while (!session.done && !session.closing && Date.now() < pageDeadline) {
            try {
              pageWsUrl = await getPageWsUrl(cdpPort);
              if (pageWsUrl) break;
            } catch {
              // retry
            }
            await sleep(250);
          }
          if (session.done || session.closing) return;
          if (!pageWsUrl) {
            throw new Error('未能连接后台登录页面');
          }
          session.pageWsUrl = pageWsUrl;

          const dataUrl = await captureCaptchaFromPage(pageWsUrl);
          if (session.done || session.closing) return;
          loginState.status = 'waiting_captcha';
          loginState.captchaDataUrl = dataUrl;
          loginState.errorDetail = '';
          loginState.message = '请输入图形验证码完成登录';
          onStatusChange();
        } catch (err) {
          if (session.done || session.closing) return;
          session.done = true;
          loginState.status = 'error';
          loginState.captchaDataUrl = '';
          loginState.errorDetail = err.message || '获取验证码失败';
          loginState.message = `后台加载验证码失败:${loginState.errorDetail}`;
          loginState.finishedAt = formatTimestamp();
          onStatusChange();
          await closeBrowserGracefully(session);
        }
        return;
      }

      loginState.status = 'waiting_user';
      loginState.message = `请在弹出的${browser.name}窗口中完成账号密码与图形验证码登录，成功后将自动捕获Cookie并关窗`;
      onStatusChange();

      const pollOnce = async () => {
        if (session.done || session.closing) return;
        try {
          const cookies = await readCdpCookies(cdpPort);
          const cookieStr = extractCookiesForHost(cookies, targetHost);
          if (cookieStr && hasTicketCookie(cookieStr)) {
            const check = await verifyCookieOnline(cookieStr, targetOrigin);
            if (session.done || session.closing) return;

            if (check.ok) {
              const merged = check.setCookie
                ? mergeSetCookieHeaders(cookieStr, check.setCookie).cookie
                : cookieStr;
              finishLoginSuccess(session, merged || cookieStr, check.durationMs, '登录成功，已自动捕获并热加载WebVPN Cookie');
              const ssoCookie = await completeUpstreamCasSso(session, merged || cookieStr);
              await maybeAutoDiscoverQuota(ssoCookie, session.pageWsUrl);
              await closeBrowserGracefully(session);
              await runKeepaliveCheck().catch(() => {});
              return;
            }

            if (loginState.status !== 'waiting_user') {
              loginState.status = 'waiting_user';
            }
            loginState.message = '尚未完成统一身份认证，请继续在窗口内登录并完成验证码';
            onStatusChange();
          }
        } catch {
          // transient CDP error while page navigates; keep polling
        }

        if (!session.done && !session.closing) {
          session.pollTimer = setTimeout(() => {
            pollOnce().catch(() => {});
          }, Math.max(200, Number(pollIntervalMs) || 1200));
          if (typeof session.pollTimer.unref === 'function') session.pollTimer.unref();
        }
      };

      pollOnce().catch(() => {});
    };

    waitAndRun().catch(() => {});

    return { ok: true, alreadyRunning: false, login: getLoginState() };
  }

  async function refreshCaptcha() {
    const session = activeSession;
    if (!session || session.mode !== 'headless' || session.done || !session.pageWsUrl) {
      return { ok: false, error: '当前没有活跃的验证码登录会话', login: getLoginState() };
    }
    try {
      await evalInPage(
        session.pageWsUrl,
        `(() => {
          const img = document.querySelector('#code-page') || document.querySelector('img.captcha-img') || document.querySelector('img[src*="vercode"]');
          if (img && typeof img.click === 'function') { img.click(); return true; }
          if (typeof window.changeCode === 'function') { window.changeCode(); return true; }
          return false;
        })()`,
        false,
        4000
      );
      await sleep(450);
      const dataUrl = await captureCaptchaFromPage(session.pageWsUrl);
      if (session.done) return { ok: false, error: '会话已结束', login: getLoginState() };
      loginState.status = 'waiting_captcha';
      loginState.captchaDataUrl = dataUrl;
      loginState.errorDetail = '';
      loginState.message = '已刷新图形验证码，请输入后提交';
      onStatusChange();
      return { ok: true, captchaDataUrl: dataUrl, login: getLoginState() };
    } catch (err) {
      return { ok: false, error: `刷新验证码失败:${err.message}`, login: getLoginState() };
    }
  }

  async function submitCaptcha(captchaCode) {
    const session = activeSession;
    if (!session || session.mode !== 'headless' || session.done || !session.pageWsUrl) {
      return { ok: false, error: '当前没有活跃的验证码登录会话，请重新点击一键登录', login: getLoginState() };
    }
    const code = String(captchaCode || '').trim();
    if (!code) {
      return { ok: false, error: '请输入图形验证码', retryCaptcha: true, login: getLoginState() };
    }
    const creds = typeof getCreds === 'function' ? getCreds() : { username: '', password: '' };
    if (!creds?.username || !creds?.password) {
      return { ok: false, error: '未找到已保存的账号密码', login: getLoginState() };
    }

    loginState.status = 'submitting';
    loginState.errorDetail = '';
    loginState.message = '正在提交统一身份认证并校验会话...';
    onStatusChange();

    const fillPayload = JSON.stringify({
      u: creds.username,
      p: creds.password,
      c: code,
    });
    const submitExpr = `(() => {
      const data = ${fillPayload};
      const setVal = (el, val) => {
        if (!el) return false;
        el.focus();
        el.value = val;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      };
      const uEl = document.querySelector('#username') || document.querySelector('input[name="username"]');
      const pEl = document.querySelector('#pwd') || document.querySelector('input[type="password"]');
      const cEl = document.querySelector('#capcha') || document.querySelector('input[name="capcha"]') || document.querySelector('input[name="captcha"]');
      const btn = document.querySelector('#sb2') || document.querySelector('input[type="submit"]') || document.querySelector('button[type="submit"]');
      if (!uEl || !pEl || !btn) {
        return { ok: false, error: '未在页面中找到账号/密码输入框或登录按钮' };
      }
      setVal(uEl, data.u);
      setVal(pEl, data.p);
      if (cEl) setVal(cEl, data.c);
      btn.click();
      return { ok: true };
    })()`;

    try {
      const fillRes = await evalInPage(session.pageWsUrl, submitExpr, false, 6000);
      if (fillRes && fillRes.ok === false) {
        throw new Error(fillRes.error || '填写表单失败');
      }
    } catch (err) {
      loginState.status = 'waiting_captcha';
      loginState.errorDetail = err.message || '提交表单失败';
      loginState.message = loginState.errorDetail;
      onStatusChange();
      return { ok: false, retryCaptcha: true, error: loginState.errorDetail, login: getLoginState() };
    }

    const deadline = Date.now() + 12000;
    const startedVerify = Date.now();
    while (!session.done && !session.closing && Date.now() < deadline) {
      await sleep(450);
      if (session.done || session.closing) break;
      try {
        const cookies = await readCdpCookies(session.cdpPort);
        const cookieStr = extractCookiesForHost(cookies, session.targetHost);
        if (cookieStr && hasTicketCookie(cookieStr)) {
          const check = await verifyCookieOnline(cookieStr, session.targetOrigin);
          if (session.done || session.closing) break;
          if (check.ok) {
            const merged = check.setCookie
              ? mergeSetCookieHeaders(cookieStr, check.setCookie).cookie
              : cookieStr;
            finishLoginSuccess(session, merged || cookieStr, check.durationMs, '登录成功，已自动捕获WebVPN Cookie并关闭后台页面');
            const ssoCookie = await completeUpstreamCasSso(session, merged || cookieStr);
            await maybeAutoDiscoverQuota(ssoCookie, session.pageWsUrl);
            await closeBrowserGracefully(session);
            await runKeepaliveCheck().catch(() => {});
            return { ok: true, status: 'success', login: getLoginState() };
          }
        }
      } catch {
        // page may be navigating
      }

      if (Date.now() - startedVerify > 900) {
        const pageErr = await readPageError(session.pageWsUrl);
        if (pageErr) {
          let newCaptcha = loginState.captchaDataUrl;
          try {
            newCaptcha = await captureCaptchaFromPage(session.pageWsUrl);
          } catch {
            // keep existing if recapture fails
          }
          loginState.status = 'waiting_captcha';
          loginState.captchaDataUrl = newCaptcha;
          loginState.errorDetail = pageErr;
          loginState.message = `登录未通过:${pageErr}`;
          onStatusChange();
          return {
            ok: false,
            retryCaptcha: true,
            error: pageErr,
            captchaDataUrl: newCaptcha,
            login: getLoginState(),
          };
        }
      }
    }

    if (session.done || session.closing) {
      return { ok: false, error: '登录会话已结束', login: getLoginState() };
    }

    let retryImg = loginState.captchaDataUrl;
    try {
      retryImg = await captureCaptchaFromPage(session.pageWsUrl);
    } catch {
      // ignore
    }
    const errText = '登录未通过，请核对验证码或账号密码后重试';
    loginState.status = 'waiting_captcha';
    loginState.captchaDataUrl = retryImg;
    loginState.errorDetail = errText;
    loginState.message = errText;
    onStatusChange();
    return { ok: false, retryCaptcha: true, error: errText, captchaDataUrl: retryImg, login: getLoginState() };
  }

  async function cancelBrowserLogin() {
    if (!activeSession) {
      if (['launching', 'waiting_user', 'waiting_captcha', 'submitting', 'verifying'].includes(loginState.status)) {
        loginState.status = 'cancelled';
        loginState.captchaDataUrl = '';
        loginState.errorDetail = '';
        loginState.message = '已取消登录';
        loginState.finishedAt = formatTimestamp();
        onStatusChange();
      }
      return { ok: true, login: getLoginState() };
    }
    const session = activeSession;
    session.done = true;
    loginState.status = 'cancelled';
    loginState.captchaDataUrl = '';
    loginState.errorDetail = '';
    loginState.message = '已手动取消登录';
    loginState.finishedAt = formatTimestamp();
    onStatusChange();
    await closeBrowserGracefully(session);
    return { ok: true, login: getLoginState() };
  }

  function shutdown() {
    if (activeSession) {
      const session = activeSession;
      session.done = true;
      session.closing = true;
      if (session.pollTimer) clearTimeout(session.pollTimer);
      if (session.timeoutTimer) clearTimeout(session.timeoutTimer);
      const child = session.child;
      if (child && child.exitCode === null && !child.killed) {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
      activeSession = null;
    }
  }

  return {
    applyUpstreamSetCookie,
    markExpired,
    verifyCookieOnline,
    runKeepaliveCheck,
    discoverQuotaEndpoint,
    startBrowserLogin,
    refreshCaptcha,
    submitCaptcha,
    cancelBrowserLogin,
    shutdown,
    getPublicState,
    getLoginState,
  };
}
