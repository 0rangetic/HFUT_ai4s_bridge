import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatTimestamp(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function getTodayDateStr(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

const DEFAULT_BALANCE_CANDIDATES = [
  'remaining',
  'balance',
  'remaining_quota',
  'remaining_balance',
  'total_available',
  'quota',
  'hard_limit_usd',
  'data.remaining',
  'data.balance',
  'data.remaining_quota',
  'data.remaining_balance',
  'data.total_available',
  'data.quota',
  'data.remain_quota',
  'result.remaining',
  'result.balance',
];

function getByDotPath(obj, dotPath) {
  if (!obj || typeof obj !== 'object' || !dotPath) return undefined;
  const parts = String(dotPath)
    .split('.')
    .map((s) => s.trim())
    .filter(Boolean);
  let cur = obj;
  for (const p of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = cur[p];
  }
  return cur;
}

function toFiniteNumber(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const cleaned = val.trim().replace(/,/g, '');
    if (!cleaned) return null;
    const n = Number(cleaned);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export function extractBalanceFromJson(payload, customPath = '') {
  const trimmedPath = typeof customPath === 'string' ? customPath.trim() : '';
  if (trimmedPath) {
    const val = getByDotPath(payload, trimmedPath);
    const num = toFiniteNumber(val);
    if (num !== null) {
      return { ok: true, value: num, path: trimmedPath };
    }
    return { ok: false, error: `字段路径 "${trimmedPath}" 未找到有效数值` };
  }

  const dailyLimit = toFiniteNumber(getByDotPath(payload, 'daily_token_limit'));
  const dailyUsed = toFiniteNumber(getByDotPath(payload, 'daily_token_used'));
  const monthlyLimit = toFiniteNumber(getByDotPath(payload, 'monthly_token_limit'));
  const monthlyUsed = toFiniteNumber(getByDotPath(payload, 'monthly_token_used'));
  const cashBal = toFiniteNumber(getByDotPath(payload, 'balance'));

  // HFUT AI4S /v2/billing/me returns cash balance "0E-8" while real quota is daily/monthly token limit - used
  if (cashBal === null || cashBal <= 0) {
    if (dailyLimit !== null && dailyLimit > 0 && dailyUsed !== null && dailyUsed >= 0) {
      return {
        ok: true,
        value: Math.max(0, dailyLimit - dailyUsed),
        path: 'daily_token_limit - daily_token_used',
      };
    }
    if (monthlyLimit !== null && monthlyLimit > 0 && monthlyUsed !== null && monthlyUsed >= 0) {
      return {
        ok: true,
        value: Math.max(0, monthlyLimit - monthlyUsed),
        path: 'monthly_token_limit - monthly_token_used',
      };
    }
  }

  for (const candidate of DEFAULT_BALANCE_CANDIDATES) {
    const val = getByDotPath(payload, candidate);
    const num = toFiniteNumber(val);
    if (num !== null) {
      return { ok: true, value: num, path: candidate };
    }
  }
  return { ok: false, error: '未能从返回JSON中自动识别剩余额度字段，请手动填写JSON字段路径' };
}

function createDefaultKeyState(name = '') {
  return {
    name: String(name || ''),
    lastBalance: null,
    lastBalancePath: '',
    lastCheckedAt: '',
    lastCheckError: '',
    dailyDate: getTodayDateStr(),
    dailyTokens: 0,
    totalTokens: 0,
    tripped: false,
    tripReason: '',
    trippedAt: '',
  };
}

function sanitizeKeyState(raw, fallbackName = '') {
  const def = createDefaultKeyState(fallbackName);
  return {
    name: typeof raw?.name === 'string' && raw.name ? raw.name : def.name,
    lastBalance: typeof raw?.lastBalance === 'number' && Number.isFinite(raw.lastBalance) ? raw.lastBalance : null,
    lastBalancePath: typeof raw?.lastBalancePath === 'string' ? raw.lastBalancePath : '',
    lastCheckedAt: typeof raw?.lastCheckedAt === 'string' ? raw.lastCheckedAt : '',
    lastCheckError: typeof raw?.lastCheckError === 'string' ? raw.lastCheckError : '',
    dailyDate: typeof raw?.dailyDate === 'string' && raw.dailyDate ? raw.dailyDate : def.dailyDate,
    dailyTokens: Math.max(0, Math.floor(Number(raw?.dailyTokens ?? 0) || 0)),
    totalTokens: Math.max(0, Math.floor(Number(raw?.totalTokens ?? 0) || 0)),
    tripped: Boolean(raw?.tripped),
    tripReason: typeof raw?.tripReason === 'string' ? raw.tripReason : '',
    trippedAt: typeof raw?.trippedAt === 'string' ? raw.trippedAt : '',
  };
}

export function estimateTextTokens(text) {
  if (!text || typeof text !== 'string') return 0;
  let nonAscii = 0;
  let ascii = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 127) {
      nonAscii += 1;
    } else {
      ascii += 1;
    }
  }
  return Math.ceil(nonAscii * 0.9 + ascii * 0.25);
}

function collectTextParts(value, parts) {
  if (typeof value === 'string') {
    if (value) parts.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectTextParts(item, parts);
    }
    return;
  }
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string' && value.text) {
      parts.push(value.text);
    }
    if (value.content !== undefined) {
      collectTextParts(value.content, parts);
    }
  }
}

function extractPromptText(parsedBody) {
  if (!parsedBody || typeof parsedBody !== 'object') return '';
  const parts = [];
  if (parsedBody.system !== undefined) collectTextParts(parsedBody.system, parts);
  if (parsedBody.messages !== undefined) collectTextParts(parsedBody.messages, parts);
  if (parsedBody.input !== undefined) collectTextParts(parsedBody.input, parts);
  if (parsedBody.prompt !== undefined) collectTextParts(parsedBody.prompt, parts);
  return parts.join('\n');
}

export function estimateRequestTokens(parsedBody, rawBodyLength = 0, defaultOutputReserve = 512) {
  const promptText = extractPromptText(parsedBody);
  const promptEstimate = estimateTextTokens(promptText);
  const rawBytes = Math.max(0, Number(rawBodyLength) || 0);
  const promptTokens = Math.max(
    1,
    promptEstimate || (rawBytes > 0 ? Math.ceil(rawBytes / 4) : 1)
  );

  const rawMax =
    parsedBody?.max_completion_tokens ??
    parsedBody?.max_output_tokens ??
    parsedBody?.max_tokens;
  const maxNum = Number(rawMax);
  const hasExplicitMaxTokens =
    rawMax !== undefined &&
    rawMax !== null &&
    rawMax !== '' &&
    Number.isFinite(maxNum) &&
    maxNum > 0;
  const outputReserve = hasExplicitMaxTokens
    ? Math.floor(maxNum)
    : Math.max(1, Math.floor(Number(defaultOutputReserve) || 512));

  return {
    promptTokens,
    outputReserve,
    estimatedTokens: promptTokens + outputReserve,
    hasExplicitMaxTokens,
  };
}

function createDefaultState() {
  return {
    config: {
      enabled: false,
      action: 'circuit_break', // 'circuit_break' | 'shutdown'
      balanceUrl: '',
      balanceMethod: 'GET', // 'GET' | 'POST'
      balanceJsonPath: '',
      minRemainingBalance: 0,
      pollIntervalSec: 60,
      maxDailyTokens: 0,
      maxTotalTokens: 0,
      defaultReserveTokens: 512,
    },
    runtime: {
      tripped: false,
      tripReason: '',
      trippedAt: '',
      dailyDate: getTodayDateStr(),
      dailyTokens: 0,
      totalTokens: 0,
      lastBalance: null,
      lastBalancePath: '',
      lastBalanceRaw: '',
      lastCheckedAt: '',
      lastCheckError: '',
      keyStates: {},
    },
  };
}

function sanitizeState(raw) {
  const def = createDefaultState();
  const cfg = raw?.config || {};
  const rt = raw?.runtime || {};

  const action = cfg.action === 'shutdown' ? 'shutdown' : 'circuit_break';
  const balanceMethod = String(cfg.balanceMethod || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
  const minBal =
    cfg.minRemainingBalance === null || cfg.minRemainingBalance === ''
      ? null
      : Number(cfg.minRemainingBalance);
  const rawDefaultReserve = Number(cfg.defaultReserveTokens ?? def.config.defaultReserveTokens);
  const defaultReserveTokens =
    Number.isFinite(rawDefaultReserve) && rawDefaultReserve >= 1
      ? Math.floor(rawDefaultReserve)
      : def.config.defaultReserveTokens;

  const keyStates = {};
  if (rt.keyStates && typeof rt.keyStates === 'object') {
    for (const [kid, kstate] of Object.entries(rt.keyStates)) {
      if (kid && kstate && typeof kstate === 'object') {
        keyStates[kid] = sanitizeKeyState(kstate, kid);
      }
    }
  }

  return {
    config: {
      enabled: Boolean(cfg.enabled),
      action,
      balanceUrl: typeof cfg.balanceUrl === 'string' ? cfg.balanceUrl.trim() : '',
      balanceMethod,
      balanceJsonPath: typeof cfg.balanceJsonPath === 'string' ? cfg.balanceJsonPath.trim() : '',
      minRemainingBalance: Number.isFinite(minBal) ? minBal : 0,
      pollIntervalSec: Math.max(0, Number(cfg.pollIntervalSec ?? def.config.pollIntervalSec) || 0),
      maxDailyTokens: Math.max(0, Math.floor(Number(cfg.maxDailyTokens ?? 0) || 0)),
      maxTotalTokens: Math.max(0, Math.floor(Number(cfg.maxTotalTokens ?? 0) || 0)),
      defaultReserveTokens,
    },
    runtime: {
      tripped: Boolean(rt.tripped),
      tripReason: typeof rt.tripReason === 'string' ? rt.tripReason : '',
      trippedAt: typeof rt.trippedAt === 'string' ? rt.trippedAt : '',
      dailyDate: typeof rt.dailyDate === 'string' && rt.dailyDate ? rt.dailyDate : getTodayDateStr(),
      dailyTokens: Math.max(0, Math.floor(Number(rt.dailyTokens ?? 0) || 0)),
      totalTokens: Math.max(0, Math.floor(Number(rt.totalTokens ?? 0) || 0)),
      lastBalance: typeof rt.lastBalance === 'number' && Number.isFinite(rt.lastBalance) ? rt.lastBalance : null,
      lastBalancePath: typeof rt.lastBalancePath === 'string' ? rt.lastBalancePath : '',
      lastBalanceRaw: typeof rt.lastBalanceRaw === 'string' ? rt.lastBalanceRaw : '',
      lastCheckedAt: typeof rt.lastCheckedAt === 'string' ? rt.lastCheckedAt : '',
      lastCheckError: typeof rt.lastCheckError === 'string' ? rt.lastCheckError : '',
      keyStates,
    },
  };
}

function requestRaw({ url, method = 'GET', headers = {}, timeout = 15000 }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const mod = parsed.protocol === 'https:' ? https : http;
    const req = mod.request(
      parsed,
      { method, headers, timeout },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (c) => {
          total += c.length;
          if (total <= 512 * 1024) chunks.push(c);
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('额度查询请求超时')));
    req.on('error', reject);
    req.end();
  });
}

export function createQuotaGuard({
  filePath,
  getUpstreamBaseUrl,
  getApiKey,
  getPoolKeys,
  getCookie,
  onStateChange = () => {},
  onShutdown = () => {},
}) {
  let state = createDefaultState();
  try {
    if (filePath && fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      state = sanitizeState(parsed);
    }
  } catch {
    state = createDefaultState();
  }

  let pollTimer = null;
  let checkInFlight = null;
  const activeReservations = new Map(); // id -> { tokens, promptTokens, createdAt }
  let reservedTokens = 0;
  let nextReservationSeq = 1;

  function saveState() {
    if (!filePath) return;
    try {
      writeFileAtomic(filePath, `${JSON.stringify(state, null, 2)}\n`);
    } catch {
      // ignore disk write errors
    }
  }

  function rollDailyIfNeeded() {
    const today = getTodayDateStr();
    let changed = false;
    if (state.runtime.dailyDate !== today) {
      state.runtime.dailyDate = today;
      state.runtime.dailyTokens = 0;
      changed = true;
    }
    for (const ks of Object.values(state.runtime.keyStates)) {
      if (ks.dailyDate !== today) {
        ks.dailyDate = today;
        ks.dailyTokens = 0;
        changed = true;
      }
    }
    return changed;
  }

  function ensureKeyState(keyId, name = '') {
    if (!keyId) return null;
    if (!state.runtime.keyStates[keyId]) {
      state.runtime.keyStates[keyId] = createDefaultKeyState(name || keyId);
    } else if (name && state.runtime.keyStates[keyId].name !== name) {
      state.runtime.keyStates[keyId].name = name;
    }
    return state.runtime.keyStates[keyId];
  }

  function getActiveTargetKeys() {
    if (typeof getPoolKeys === 'function') {
      const list = getPoolKeys();
      if (Array.isArray(list) && list.length > 0) {
        return list.filter((k) => k && k.id && k.apiKey);
      }
    }
    const single = typeof getApiKey === 'function' ? getApiKey() : '';
    if (single) {
      return [{ id: '__legacy__', name: '默认Key(.env)', apiKey: single }];
    }
    return [];
  }

  function triggerTrip(reason) {
    const alreadyTripped = state.runtime.tripped;
    state.runtime.tripped = true;
    state.runtime.tripReason = reason || '达到额度上限，已自动熔断';
    if (!alreadyTripped || !state.runtime.trippedAt) {
      state.runtime.trippedAt = formatTimestamp();
    }
    saveState();
    onStateChange(getPublicState());
    if (state.config.action === 'shutdown') {
      setTimeout(() => onShutdown(state.runtime.tripReason), 50).unref?.();
    }
  }

  function checkTokenLimitsAndMaybeTrip() {
    if (!state.config.enabled) return null;
    rollDailyIfNeeded();
    if (state.config.maxDailyTokens > 0 && state.runtime.dailyTokens >= state.config.maxDailyTokens) {
      const reason = `今日已用Token (${state.runtime.dailyTokens}) 已达每日上限 (${state.config.maxDailyTokens})`;
      triggerTrip(reason);
      return reason;
    }
    if (state.config.maxTotalTokens > 0 && state.runtime.totalTokens >= state.config.maxTotalTokens) {
      const reason = `累计已用Token (${state.runtime.totalTokens}) 已达总上限 (${state.config.maxTotalTokens})`;
      triggerTrip(reason);
      return reason;
    }
    return null;
  }

  function checkBeforeRequest() {
    const rolled = rollDailyIfNeeded();
    if (rolled) saveState();
    if (!state.config.enabled) {
      return { allowed: true };
    }
    if (state.runtime.tripped) {
      return {
        allowed: false,
        reason: state.runtime.tripReason || '已达到额度上限，转发桥已熔断保护',
      };
    }
    const tokenReason = checkTokenLimitsAndMaybeTrip();
    if (tokenReason) {
      return { allowed: false, reason: tokenReason };
    }
    return { allowed: true };
  }

  function isKeyAllowed(keyId) {
    if (!state.config.enabled) return true;
    if (state.runtime.tripped) return false;
    if (!keyId) return true;
    return !(state.runtime.keyStates[keyId]?.tripped);
  }

  function recordUsage({ keyId = '', keyName = '', inputTokens = 0, outputTokens = 0, totalTokens = 0 } = {}) {
    rollDailyIfNeeded();
    const inTok = Math.max(0, Math.floor(Number(inputTokens) || 0));
    const outTok = Math.max(0, Math.floor(Number(outputTokens) || 0));
    const totTok = Math.max(0, Math.floor(Number(totalTokens) || 0));
    const delta = totTok > 0 ? totTok : inTok + outTok;
    if (delta <= 0) return;

    state.runtime.dailyTokens += delta;
    state.runtime.totalTokens += delta;

    if (keyId) {
      const ks = ensureKeyState(keyId, keyName);
      if (ks) {
        ks.dailyTokens += delta;
        ks.totalTokens += delta;
      }
    }

    const trippedReason = checkTokenLimitsAndMaybeTrip();
    if (!trippedReason) {
      saveState();
      onStateChange(getPublicState());
    }
  }

  function reserveBeforeRequest({
    promptTokens = 0,
    outputReserve = 0,
    estimatedTokens = 0,
    hasExplicitMaxTokens = false,
  } = {}) {
    const rolled = rollDailyIfNeeded();
    if (rolled) saveState();
    if (!state.config.enabled) {
      return { allowed: true, reservationId: null, reservedTokens: 0 };
    }
    if (state.runtime.tripped) {
      return {
        allowed: false,
        reason: state.runtime.tripReason || '已达到额度上限，转发桥已熔断保护',
      };
    }
    const tokenReason = checkTokenLimitsAndMaybeTrip();
    if (tokenReason) {
      return { allowed: false, reason: tokenReason };
    }

    const rawPrompt = Number(promptTokens) || 0;
    const rawEst = Number(estimatedTokens) || 0;
    const pTok = rawPrompt > 0 ? Math.floor(rawPrompt) : (rawEst > 0 ? 0 : 1);
    const fallbackOut = Number(outputReserve) || state.config.defaultReserveTokens || 512;
    const desired = Math.max(1, Math.floor(rawEst > 0 ? rawEst : pTok + fallbackOut));

    const remainingDaily =
      state.config.maxDailyTokens > 0
        ? Math.max(0, state.config.maxDailyTokens - (state.runtime.dailyTokens + reservedTokens))
        : Infinity;
    const remainingTotal =
      state.config.maxTotalTokens > 0
        ? Math.max(0, state.config.maxTotalTokens - (state.runtime.totalTokens + reservedTokens))
        : Infinity;
    const remaining = Math.min(remainingDaily, remainingTotal);

    let actualReserve = desired;
    if (remaining !== Infinity) {
      if (remaining <= 0) {
        return {
          allowed: false,
          reason: '当前在途请求预留额度已达上限，请等待在途请求完成后重试',
        };
      }
      if (pTok > remaining) {
        return {
          allowed: false,
          reason: `本次请求输入预估 (${pTok} tokens) 超过剩余可用额度 (${remaining} tokens)`,
        };
      }
      if (hasExplicitMaxTokens && desired > remaining) {
        return {
          allowed: false,
          reason: `本次请求预估上限 (${desired} tokens) 超过剩余可用额度 (${remaining} tokens)`,
        };
      }
      if (!hasExplicitMaxTokens && desired > remaining) {
        if (reservedTokens > 0) {
          return {
            allowed: false,
            reason: `当前已有在途请求占用额度，剩余可用额度 (${remaining} tokens) 不足以并发放行`,
          };
        }
        actualReserve = remaining;
      } else {
        actualReserve = desired;
      }
    }

    const reservationId = `r_${nextReservationSeq}`;
    nextReservationSeq += 1;
    activeReservations.set(reservationId, {
      tokens: actualReserve,
      promptTokens: pTok,
      createdAt: Date.now(),
    });
    reservedTokens += actualReserve;
    onStateChange(getPublicState());
    return { allowed: true, reservationId, reservedTokens: actualReserve };
  }

  function releaseReservation(reservationId) {
    if (!reservationId || !activeReservations.has(reservationId)) return false;
    const entry = activeReservations.get(reservationId);
    activeReservations.delete(reservationId);
    reservedTokens = Math.max(0, reservedTokens - entry.tokens);
    onStateChange(getPublicState());
    return true;
  }

  function settleReservation(
    reservationId,
    { keyId = '', keyName = '', inputTokens = 0, outputTokens = 0, totalTokens = 0 } = {}
  ) {
    if (reservationId !== null && reservationId !== undefined) {
      if (!activeReservations.has(reservationId)) return false;
      const entry = activeReservations.get(reservationId);
      activeReservations.delete(reservationId);
      reservedTokens = Math.max(0, reservedTokens - entry.tokens);
    }

    const inTok = Math.max(0, Math.floor(Number(inputTokens) || 0));
    const outTok = Math.max(0, Math.floor(Number(outputTokens) || 0));
    const totTok = Math.max(0, Math.floor(Number(totalTokens) || 0));
    const delta = totTok > 0 ? totTok : inTok + outTok;
    if (delta > 0) {
      recordUsage({ keyId, keyName, inputTokens: inTok, outputTokens: outTok, totalTokens: totTok });
    } else {
      onStateChange(getPublicState());
    }
    return true;
  }

  function resolveBalanceTargetUrl() {
    const raw = state.config.balanceUrl;
    if (!raw) return '';
    if (/^https?:\/\//i.test(raw)) return raw;
    const base = String(getUpstreamBaseUrl?.() || '').trim().replace(/\/+$/, '');
    if (!base) {
      throw new Error('未配置上游基础地址 (UPSTREAM_BASE_URL)，无法拼接相对余额路径');
    }
    return `${base}${raw.startsWith('/') ? raw : `/${raw}`}`;
  }

  async function checkSingleKeyBalance(targetUrl, keyObj, cookie) {
    const ks = ensureKeyState(keyObj.id, keyObj.name);
    const headers = {
      Accept: 'application/json',
      'Accept-Encoding': 'identity',
      Authorization: `Bearer ${keyObj.apiKey}`,
    };
    if (cookie) {
      headers.Cookie = cookie;
    }

    try {
      let res = await requestRaw({
        url: targetUrl,
        method: state.config.balanceMethod,
        headers,
        timeout: 15000,
      });

      let cookieScoped = false;
      if (
        res.status === 403 &&
        cookie &&
        /api key|management/i.test(res.text || '')
      ) {
        cookieScoped = true;
        const cookieOnlyHeaders = { ...headers };
        delete cookieOnlyHeaders.Authorization;
        res = await requestRaw({
          url: targetUrl,
          method: state.config.balanceMethod,
          headers: cookieOnlyHeaders,
          timeout: 15000,
        });
      }

      ks.lastCheckedAt = formatTimestamp();
      const ct = String(res.headers['content-type'] || '').toLowerCase();
      const isRedirect = res.status >= 300 && res.status < 400;
      const isHtml = ct.includes('text/html') || /^\s*</.test(res.text);

      if (isRedirect || isHtml) {
        const msg = `WebVPN会话已过期或接口返回HTML (${res.status})`;
        ks.lastCheckError = msg;
        return { ok: false, keyId: keyObj.id, name: keyObj.name, error: msg };
      }

      if (res.status < 200 || res.status >= 300) {
        const msg = `HTTP ${res.status}: ${res.text.slice(0, 120)}`;
        ks.lastCheckError = msg;
        return { ok: false, keyId: keyObj.id, name: keyObj.name, error: msg };
      }

      let parsed;
      try {
        parsed = JSON.parse(res.text);
      } catch {
        const msg = `未返回有效JSON: ${res.text.slice(0, 120)}`;
        ks.lastCheckError = msg;
        return { ok: false, keyId: keyObj.id, name: keyObj.name, error: msg };
      }

      state.runtime.lastBalanceRaw = res.text.slice(0, 240);
      const extracted = extractBalanceFromJson(parsed, state.config.balanceJsonPath);
      if (!extracted.ok) {
        ks.lastCheckError = extracted.error;
        return { ok: false, keyId: keyObj.id, name: keyObj.name, error: extracted.error };
      }

      ks.lastBalance = extracted.value;
      ks.lastBalancePath = extracted.path;
      ks.lastCheckError = '';

      const threshold = state.config.minRemainingBalance;
      if (
        state.config.enabled &&
        threshold !== null &&
        Number.isFinite(threshold) &&
        threshold >= 0 &&
        extracted.value <= threshold
      ) {
        ks.tripped = true;
        ks.tripReason = `剩余额度 (${extracted.value}) <= 阈值 (${threshold})`;
        if (!ks.trippedAt) ks.trippedAt = formatTimestamp();
      } else if (ks.tripped && ks.tripReason.startsWith('剩余额度')) {
        // 余额恢复到阈值以上时自动解除该 Key 的余额熔断
        ks.tripped = false;
        ks.tripReason = '';
        ks.trippedAt = '';
      }

      return {
        ok: true,
        keyId: keyObj.id,
        name: keyObj.name,
        balance: extracted.value,
        path: extracted.path,
        cookieScoped,
      };
    } catch (err) {
      ks.lastCheckedAt = formatTimestamp();
      ks.lastCheckError = err.message;
      return { ok: false, keyId: keyObj.id, name: keyObj.name, error: err.message };
    }
  }

  async function checkUpstreamBalance() {
    if (checkInFlight) return checkInFlight;

    checkInFlight = (async () => {
      let targetUrl = '';
      try {
        targetUrl = resolveBalanceTargetUrl();
      } catch (err) {
        state.runtime.lastCheckedAt = formatTimestamp();
        state.runtime.lastCheckError = err.message;
        saveState();
        onStateChange(getPublicState());
        return { ok: false, error: err.message, state: getPublicState() };
      }

      if (!targetUrl) {
        const msg = '未配置剩余额度查询接口 URL';
        state.runtime.lastCheckedAt = formatTimestamp();
        state.runtime.lastCheckError = msg;
        saveState();
        onStateChange(getPublicState());
        return { ok: false, error: msg, state: getPublicState() };
      }

      const targets = getActiveTargetKeys();
      if (targets.length === 0) {
        const msg = '未配置任何可用的 AI4S API Key';
        state.runtime.lastCheckedAt = formatTimestamp();
        state.runtime.lastCheckError = msg;
        saveState();
        onStateChange(getPublicState());
        return { ok: false, error: msg, state: getPublicState() };
      }

      const cookie = typeof getCookie === 'function' ? getCookie() : '';
      const results = [];
      const first = await checkSingleKeyBalance(targetUrl, targets[0], cookie);
      results.push(first);

      const isCookieScoped = Boolean(first.ok && first.cookieScoped);
      if (isCookieScoped) {
        const nowTs = state.runtime.keyStates[targets[0].id]?.lastCheckedAt || formatTimestamp();
        const threshold = state.config.minRemainingBalance;
        for (let i = 1; i < targets.length; i += 1) {
          const t = targets[i];
          const ks = ensureKeyState(t.id, t.name);
          ks.lastBalance = first.balance;
          ks.lastBalancePath = first.path;
          ks.lastCheckedAt = nowTs;
          ks.lastCheckError = '';
          if (
            state.config.enabled &&
            threshold !== null &&
            Number.isFinite(threshold) &&
            threshold >= 0 &&
            first.balance <= threshold
          ) {
            ks.tripped = true;
            ks.tripReason = `剩余额度 (${first.balance}) <= 阈值 (${threshold})`;
            if (!ks.trippedAt) ks.trippedAt = formatTimestamp();
          } else if (ks.tripped && ks.tripReason.startsWith('剩余额度')) {
            ks.tripped = false;
            ks.tripReason = '';
            ks.trippedAt = '';
          }
          results.push({
            ok: true,
            keyId: t.id,
            name: t.name,
            balance: first.balance,
            path: first.path,
            cookieScoped: true,
          });
        }
      } else {
        for (let i = 1; i < targets.length; i += 1) {
          results.push(await checkSingleKeyBalance(targetUrl, targets[i], cookie));
        }
      }

      state.runtime.lastCheckedAt = formatTimestamp();
      const okResults = results.filter((r) => r.ok);
      const errResults = results.filter((r) => !r.ok);

      if (okResults.length > 0) {
        const totalBal = isCookieScoped
          ? first.balance
          : okResults.reduce((sum, r) => sum + r.balance, 0);
        state.runtime.lastBalance = Number(totalBal.toFixed(6));
        state.runtime.lastBalancePath = okResults[0].path;
      }

      if (errResults.length > 0) {
        state.runtime.lastCheckError = errResults
          .map((e) => (targets.length > 1 ? `${e.name}: ${e.error}` : e.error))
          .join('；');
      } else {
        state.runtime.lastCheckError = '';
      }

      // 判断是否所有启用的 Key 都已熔断
      if (state.config.enabled) {
        const allTripped = targets.every((t) => state.runtime.keyStates[t.id]?.tripped);
        if (allTripped) {
          const reason =
            targets.length > 1
              ? `池内全部 ${targets.length} 个Key均已达额度下限`
              : state.runtime.keyStates[targets[0].id]?.tripReason || '剩余额度已达下限';
          triggerTrip(reason);
        } else {
          saveState();
          onStateChange(getPublicState());
        }
      } else {
        saveState();
        onStateChange(getPublicState());
      }

      const anyOk = okResults.length > 0;
      return {
        ok: anyOk,
        balance: anyOk ? state.runtime.lastBalance : null,
        path: okResults[0]?.path || '',
        error: anyOk ? '' : state.runtime.lastCheckError,
        results,
        state: getPublicState(),
      };
    })().finally(() => {
      checkInFlight = null;
    });

    return checkInFlight;
  }

  function resetPollingTimer() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (state.config.enabled && state.config.balanceUrl && state.config.pollIntervalSec > 0) {
      const ms = Math.max(5, state.config.pollIntervalSec) * 1000;
      pollTimer = setInterval(() => {
        checkUpstreamBalance().catch(() => {});
      }, ms);
      pollTimer.unref?.();
    }
  }

  function updateConfig(patch = {}) {
    if (patch.enabled !== undefined) state.config.enabled = Boolean(patch.enabled);
    if (patch.action === 'circuit_break' || patch.action === 'shutdown') {
      state.config.action = patch.action;
    }
    if (typeof patch.balanceUrl === 'string') {
      state.config.balanceUrl = patch.balanceUrl.trim();
    }
    if (patch.balanceMethod !== undefined) {
      state.config.balanceMethod = String(patch.balanceMethod).toUpperCase() === 'POST' ? 'POST' : 'GET';
    }
    if (typeof patch.balanceJsonPath === 'string') {
      state.config.balanceJsonPath = patch.balanceJsonPath.trim();
    }
    if (patch.minRemainingBalance !== undefined) {
      if (patch.minRemainingBalance === null || patch.minRemainingBalance === '') {
        state.config.minRemainingBalance = null;
      } else {
        const n = Number(patch.minRemainingBalance);
        if (!Number.isFinite(n)) throw new Error('最低剩余额度阈值必须是有效数字');
        state.config.minRemainingBalance = n;
      }
    }
    if (patch.pollIntervalSec !== undefined) {
      const sec = Number(patch.pollIntervalSec);
      if (!Number.isFinite(sec) || sec < 0) throw new Error('轮询间隔不能为负数');
      state.config.pollIntervalSec = Math.floor(sec);
    }
    if (patch.maxDailyTokens !== undefined) {
      const d = Number(patch.maxDailyTokens);
      if (!Number.isFinite(d) || d < 0) throw new Error('每日Token上限不能为负数');
      state.config.maxDailyTokens = Math.floor(d);
    }
    if (patch.maxTotalTokens !== undefined) {
      const t = Number(patch.maxTotalTokens);
      if (!Number.isFinite(t) || t < 0) throw new Error('累计Token上限不能为负数');
      state.config.maxTotalTokens = Math.floor(t);
    }
    if (patch.defaultReserveTokens !== undefined) {
      const r = Number(patch.defaultReserveTokens);
      if (!Number.isFinite(r) || r < 1) throw new Error('默认预留Token必须大于等于1');
      state.config.defaultReserveTokens = Math.floor(r);
    }

    saveState();
    resetPollingTimer();
    onStateChange(getPublicState());
    return getPublicState();
  }

  function resetUsage({ untrip = true } = {}) {
    state.runtime.dailyDate = getTodayDateStr();
    state.runtime.dailyTokens = 0;
    state.runtime.totalTokens = 0;
    for (const ks of Object.values(state.runtime.keyStates)) {
      ks.dailyDate = state.runtime.dailyDate;
      ks.dailyTokens = 0;
      ks.totalTokens = 0;
      if (untrip) {
        ks.tripped = false;
        ks.tripReason = '';
        ks.trippedAt = '';
      }
    }
    if (untrip) {
      state.runtime.tripped = false;
      state.runtime.tripReason = '';
      state.runtime.trippedAt = '';
    }
    saveState();
    onStateChange(getPublicState());
    return getPublicState();
  }

  function setTripped(tripped, reason = '') {
    if (tripped) {
      triggerTrip(reason || '已在控制台手动触发熔断');
    } else {
      state.runtime.tripped = false;
      state.runtime.tripReason = '';
      state.runtime.trippedAt = '';
      for (const ks of Object.values(state.runtime.keyStates)) {
        ks.tripped = false;
        ks.tripReason = '';
        ks.trippedAt = '';
      }
      saveState();
      onStateChange(getPublicState());
    }
    return getPublicState();
  }

  function getPublicState() {
    rollDailyIfNeeded();
    const clonedKeyStates = {};
    for (const [k, v] of Object.entries(state.runtime.keyStates)) {
      clonedKeyStates[k] = { ...v };
    }
    return {
      config: { ...state.config },
      runtime: {
        ...state.runtime,
        reservedTokens,
        inFlightCount: activeReservations.size,
        keyStates: clonedKeyStates,
      },
    };
  }

  function startPolling() {
    resetPollingTimer();
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  return {
    checkBeforeRequest,
    reserveBeforeRequest,
    settleReservation,
    releaseReservation,
    isKeyAllowed,
    recordUsage,
    checkUpstreamBalance,
    updateConfig,
    resetUsage,
    setTripped,
    getPublicState,
    startPolling,
    stopPolling,
  };
}
