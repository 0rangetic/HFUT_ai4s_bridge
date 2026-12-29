import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { estimateTextTokens } from './quota-guard.mjs';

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

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function clampFloat(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

const FILLER_BLOCK =
  'The quick brown fox jumps over the lazy dog while distributed systems process structured batches of scientific data in steady rhythm. ' +
  'Modern compute clusters evaluate matrix multiplications, normalize activation tensors, and forward context representations across parallel layers. ' +
  'Engineers measure throughput, latency, memory bandwidth, and scheduling balance carefully to ensure stable operation under sustained workloads. ';

export function buildBurnPrompt(targetPromptTokens, options = {}) {
  const charsPerToken = clampFloat(options.charsPerToken, 0.8, 8.0, 4.0);
  const useNonce = options.useNonce !== false;
  const nonce =
    typeof options.nonce === 'string' && options.nonce.trim()
      ? options.nonce.trim()
      : crypto.randomBytes(6).toString('hex');

  const safeTargetTokens = Math.max(4, Math.floor(Number(targetPromptTokens) || 16));
  const suffix = '\nReply with OK.';
  const prefix = useNonce ? `[burn:${nonce}] ` : '';
  const desiredTotalChars = Math.max(16, Math.round(safeTargetTokens * charsPerToken));
  const bodyCharsNeeded = Math.max(0, desiredTotalChars - prefix.length - suffix.length);

  if (bodyCharsNeeded === 0) {
    return `${prefix}${suffix}`.slice(0, Math.max(16, desiredTotalChars));
  }

  const repeats = Math.ceil(bodyCharsNeeded / FILLER_BLOCK.length);
  const body = FILLER_BLOCK.repeat(repeats).slice(0, bodyCharsNeeded);
  return `${prefix}${body}${suffix}`;
}

export function calibrateCharsPerToken(prevRatio, promptChars, actualPromptTokens) {
  const safePrev = clampFloat(prevRatio, 0.8, 8.0, 4.0);
  const chars = Number(promptChars) || 0;
  const tokens = Number(actualPromptTokens) || 0;
  if (tokens < 32 || chars < 32) {
    return safePrev;
  }
  const observed = clampFloat(chars / tokens, 0.8, 8.0, safePrev);
  return Number((0.35 * safePrev + 0.65 * observed).toFixed(4));
}

export function computeNextChunkTokens(remainingTokens, maxChunkTokens, maxOutputTokens = 1) {
  const remaining = Math.floor(Number(remainingTokens) || 0);
  const maxChunk = clampInt(maxChunkTokens, 100, 120000, 30000);
  const maxOut = clampInt(maxOutputTokens, 1, 4096, 1);
  if (remaining <= 0) return 0;
  if (remaining <= maxOut) return 16;
  return Math.min(maxChunk, Math.max(16, remaining - maxOut));
}

function createDefaultState() {
  return {
    config: {
      model: 'GLM-5.3',
      targetTokens: 100000,
      targetKeyId: '',
      chunkTokens: 30000,
      maxOutputTokens: 1,
      concurrency: 1,
      delayMs: 200,
      scheduleMinutes: 0,
      antiCacheNonce: true,
      stopOnQuotaTripped: true,
    },
    runtime: {
      running: false,
      status: 'idle', // 'idle' | 'running' | 'completed' | 'stopped' | 'error'
      lastMessage: '',
      runId: '',
      runModel: '',
      runTargetKeyId: '',
      runTargetKeyName: '',
      runTargetTokens: 0,
      runBurnedTokens: 0,
      runRequests: 0,
      runErrors: 0,
      runStartedAt: '',
      runFinishedAt: '',
      currentTps: 0,
      charsPerToken: 4.0,
      dailyDate: getTodayDateStr(),
      dailyBurnedTokens: 0,
      totalBurnedTokens: 0,
      totalRuns: 0,
    },
  };
}

function sanitizeConfig(raw, base) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const model =
    typeof src.model === 'string' && src.model.trim()
      ? src.model.trim().slice(0, 120)
      : base.model;
  const targetKeyId =
    typeof src.targetKeyId === 'string' ? src.targetKeyId.trim().slice(0, 120) : base.targetKeyId;

  return {
    model,
    targetTokens: clampInt(src.targetTokens, 100, 100000000, base.targetTokens),
    targetKeyId,
    chunkTokens: clampInt(src.chunkTokens, 100, 120000, base.chunkTokens),
    maxOutputTokens: clampInt(src.maxOutputTokens, 1, 4096, base.maxOutputTokens),
    concurrency: clampInt(src.concurrency, 1, 5, base.concurrency),
    delayMs: clampInt(src.delayMs, 0, 60000, base.delayMs),
    scheduleMinutes: clampInt(src.scheduleMinutes, 0, 1440, base.scheduleMinutes),
    antiCacheNonce:
      src.antiCacheNonce !== undefined ? Boolean(src.antiCacheNonce) : base.antiCacheNonce,
    stopOnQuotaTripped:
      src.stopOnQuotaTripped !== undefined
        ? Boolean(src.stopOnQuotaTripped)
        : base.stopOnQuotaTripped,
  };
}

function sleepAbortable(ms, signal) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function extractErrorMessage(text, statusCode) {
  if (!text) return `HTTP ${statusCode}`;
  try {
    const parsed = JSON.parse(text);
    const msg = parsed?.error?.message || parsed?.message || parsed?.error;
    if (typeof msg === 'string' && msg.trim()) return msg.trim().slice(0, 200);
  } catch {
    // ignore
  }
  return String(text).replace(/\s+/g, ' ').trim().slice(0, 200) || `HTTP ${statusCode}`;
}

function defaultSendRequest({
  bridgeBaseUrl,
  internalSecret,
  model,
  targetKeyId,
  prompt,
  maxOutputTokens,
  signal,
  timeoutMs = 120000,
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('请求已取消');
      err.name = 'AbortError';
      return reject(err);
    }

    let url;
    try {
      url = new URL('/v1/chat/completions', bridgeBaseUrl);
    } catch {
      return reject(new Error(`无效的转发桥地址: ${bridgeBaseUrl}`));
    }

    const payload = Buffer.from(
      JSON.stringify({
        model,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxOutputTokens,
        stream: false,
        enable_thinking: false,
        thinking: { type: 'disabled' },
      }),
      'utf8'
    );

    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': String(payload.length),
      'x-bridge-internal-secret': internalSecret || '',
      'x-bridge-internal-skip-opt': '1',
    };
    if (targetKeyId) {
      headers['x-bridge-internal-target-key'] = targetKeyId;
    }

    const transport = url.protocol === 'https:' ? https : http;
    const req = transport.request(
      url,
      {
        method: 'POST',
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          cleanup();
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({
            status: res.statusCode || 0,
            text,
            json,
          });
        });
      }
    );

    const onAbort = () => {
      req.destroy(Object.assign(new Error('请求已取消'), { name: 'AbortError' }));
    };

    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('timeout', () => {
      req.destroy(new Error('消耗请求超时'));
    });

    req.on('error', (err) => {
      cleanup();
      reject(err);
    });

    req.write(payload);
    req.end();
  });
}

export function createTokenBurner({
  filePath,
  getBridgeBaseUrl,
  internalSecret = '',
  resolveTargetKey = () => ({ ok: true, id: '', name: '自动按中转池调度' }),
  sendRequest = null,
  onStateChange = () => {},
  onLog = () => {},
} = {}) {
  const state = createDefaultState();
  let abortController = null;
  let scheduleTimer = null;
  let activeRunPromise = null;
  let stopRequestedReason = '';

  function ensureDailyReset() {
    const today = getTodayDateStr();
    if (state.runtime.dailyDate !== today) {
      state.runtime.dailyDate = today;
      state.runtime.dailyBurnedTokens = 0;
    }
  }

  function loadState() {
    if (!filePath || !fs.existsSync(filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      state.config = sanitizeConfig(raw?.config, state.config);
      const rt = raw?.runtime && typeof raw.runtime === 'object' ? raw.runtime : {};
      state.runtime = {
        ...state.runtime,
        status: ['idle', 'completed', 'stopped', 'error'].includes(rt.status) ? rt.status : 'idle',
        lastMessage: typeof rt.lastMessage === 'string' ? rt.lastMessage : '',
        runId: typeof rt.runId === 'string' ? rt.runId : '',
        runModel: typeof rt.runModel === 'string' ? rt.runModel : '',
        runTargetKeyId: typeof rt.runTargetKeyId === 'string' ? rt.runTargetKeyId : '',
        runTargetKeyName: typeof rt.runTargetKeyName === 'string' ? rt.runTargetKeyName : '',
        runTargetTokens: Math.max(0, Math.floor(Number(rt.runTargetTokens) || 0)),
        runBurnedTokens: Math.max(0, Math.floor(Number(rt.runBurnedTokens) || 0)),
        runRequests: Math.max(0, Math.floor(Number(rt.runRequests) || 0)),
        runErrors: Math.max(0, Math.floor(Number(rt.runErrors) || 0)),
        runStartedAt: typeof rt.runStartedAt === 'string' ? rt.runStartedAt : '',
        runFinishedAt: typeof rt.runFinishedAt === 'string' ? rt.runFinishedAt : '',
        currentTps: Math.max(0, Math.floor(Number(rt.currentTps) || 0)),
        charsPerToken: clampFloat(rt.charsPerToken, 0.8, 8.0, 4.0),
        dailyDate: typeof rt.dailyDate === 'string' && rt.dailyDate ? rt.dailyDate : getTodayDateStr(),
        dailyBurnedTokens: Math.max(0, Math.floor(Number(rt.dailyBurnedTokens) || 0)),
        totalBurnedTokens: Math.max(0, Math.floor(Number(rt.totalBurnedTokens) || 0)),
        totalRuns: Math.max(0, Math.floor(Number(rt.totalRuns) || 0)),
      };
      state.runtime.running = false;
      ensureDailyReset();
    } catch {
      // ignore corrupted file and start with defaults
    }
  }

  function saveState() {
    if (!filePath) return;
    try {
      writeFileAtomic(filePath, `${JSON.stringify(state, null, 2)}\n`);
    } catch {
      // ignore persistence error
    }
  }

  function getPublicState() {
    ensureDailyReset();
    return {
      config: { ...state.config },
      runtime: { ...state.runtime },
    };
  }

  function stopScheduler() {
    if (scheduleTimer) {
      clearInterval(scheduleTimer);
      scheduleTimer = null;
    }
  }

  function startScheduler() {
    stopScheduler();
    const mins = state.config.scheduleMinutes;
    if (!mins || mins <= 0) return;
    scheduleTimer = setInterval(() => {
      if (state.runtime.running) return;
      startRun().catch(() => {});
    }, mins * 60 * 1000);
    if (typeof scheduleTimer.unref === 'function') {
      scheduleTimer.unref();
    }
  }

  function updateConfig(patch = {}) {
    state.config = sanitizeConfig(patch, state.config);
    saveState();
    startScheduler();
    onStateChange(getPublicState());
    return getPublicState();
  }

  function stopRun(reason = '用户手动停止') {
    if (!state.runtime.running && !abortController) {
      return { ok: true, stopped: false, burner: getPublicState() };
    }
    stopRequestedReason = reason || '用户手动停止';
    state.runtime.lastMessage = stopRequestedReason;
    if (abortController && !abortController.signal.aborted) {
      abortController.abort();
    }
    onStateChange(getPublicState());
    return { ok: true, stopped: true, burner: getPublicState() };
  }

  function resetStats() {
    if (state.runtime.running) {
      return { ok: false, error: '消耗任务正在运行中，请先停止后再重置统计' };
    }
    ensureDailyReset();
    state.runtime.status = 'idle';
    state.runtime.lastMessage = '';
    state.runtime.runId = '';
    state.runtime.runModel = '';
    state.runtime.runTargetKeyId = '';
    state.runtime.runTargetKeyName = '';
    state.runtime.runTargetTokens = 0;
    state.runtime.runBurnedTokens = 0;
    state.runtime.runRequests = 0;
    state.runtime.runErrors = 0;
    state.runtime.runStartedAt = '';
    state.runtime.runFinishedAt = '';
    state.runtime.currentTps = 0;
    state.runtime.dailyBurnedTokens = 0;
    state.runtime.totalBurnedTokens = 0;
    state.runtime.totalRuns = 0;
    saveState();
    onStateChange(getPublicState());
    return { ok: true, burner: getPublicState() };
  }

  async function startRun(overrides = {}) {
    if (state.runtime.running) {
      return { ok: false, error: '当前已有消耗任务正在运行，请先停止' };
    }

    const nextConfig = sanitizeConfig(overrides, state.config);
    if (!nextConfig.model || !nextConfig.model.trim()) {
      return { ok: false, error: '请填写或选择要消耗的模型名称' };
    }
    if (!Number.isFinite(nextConfig.targetTokens) || nextConfig.targetTokens < 100) {
      return { ok: false, error: '目标消耗Token数至少为100' };
    }

    let resolvedKey = { ok: true, id: '', name: '自动按中转池调度' };
    if (nextConfig.targetKeyId) {
      resolvedKey = resolveTargetKey(nextConfig.targetKeyId);
      if (!resolvedKey || !resolvedKey.ok) {
        return { ok: false, error: resolvedKey?.error || '指定的API Key不可用' };
      }
    }

    // 同步保存启动前选定的参数，便于下次沿用
    state.config = nextConfig;
    ensureDailyReset();

    const runConfig = { ...state.config };
    const runId = `burn_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const startMs = Date.now();
    stopRequestedReason = '';

    state.runtime.running = true;
    state.runtime.status = 'running';
    state.runtime.lastMessage = `正在使用 ${runConfig.model}（${resolvedKey.name}）消耗 ${runConfig.targetTokens.toLocaleString()} Token...`;
    state.runtime.runId = runId;
    state.runtime.runModel = runConfig.model;
    state.runtime.runTargetKeyId = runConfig.targetKeyId;
    state.runtime.runTargetKeyName = resolvedKey.name;
    state.runtime.runTargetTokens = runConfig.targetTokens;
    state.runtime.runBurnedTokens = 0;
    state.runtime.runRequests = 0;
    state.runtime.runErrors = 0;
    state.runtime.runStartedAt = formatTimestamp(new Date(startMs));
    state.runtime.runFinishedAt = '';
    state.runtime.currentTps = 0;
    state.runtime.totalRuns += 1;

    abortController = new AbortController();
    const { signal } = abortController;
    saveState();
    onStateChange(getPublicState());
    onLog({
      method: 'BURNER',
      path: '/start',
      model: runConfig.model,
      status: 200,
      durationMs: 0,
      kind: 'system',
    });

    const requester = sendRequest || defaultSendRequest;
    let inFlightReserved = 0;
    let consecutiveErrors = 0;
    let fatalReason = '';
    let fatalStatus = '';

    async function workerLoop() {
      while (!signal.aborted) {
        const remaining = runConfig.targetTokens - state.runtime.runBurnedTokens - inFlightReserved;
        if (remaining <= 0) break;

        const targetChunk = computeNextChunkTokens(
          remaining,
          runConfig.chunkTokens,
          runConfig.maxOutputTokens
        );
        if (targetChunk <= 0) break;

        const reserved = Math.min(remaining, targetChunk + runConfig.maxOutputTokens);
        inFlightReserved += reserved;

        const prompt = buildBurnPrompt(targetChunk, {
          charsPerToken: state.runtime.charsPerToken,
          useNonce: runConfig.antiCacheNonce,
        });

        let released = false;
        const releaseReserve = () => {
          if (!released) {
            released = true;
            inFlightReserved = Math.max(0, inFlightReserved - reserved);
          }
        };

        try {
          const bridgeBaseUrl = typeof getBridgeBaseUrl === 'function' ? getBridgeBaseUrl() : '';
          const resp = await requester({
            bridgeBaseUrl,
            internalSecret,
            model: runConfig.model,
            targetKeyId: runConfig.targetKeyId,
            prompt,
            maxOutputTokens: runConfig.maxOutputTokens,
            signal,
          });
          releaseReserve();

          if (signal.aborted) break;

          const status = Number(resp?.status || 0);
          if (status >= 200 && status < 300) {
            consecutiveErrors = 0;
            const usage = resp?.json?.usage || resp?.json?.response?.usage || null;
            const promptTok = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? 0) || 0;
            const outTok = Number(usage?.completion_tokens ?? usage?.output_tokens ?? 0) || 0;
            const totalTok =
              Number(usage?.total_tokens ?? 0) ||
              (promptTok + outTok) ||
              (estimateTextTokens(prompt) + runConfig.maxOutputTokens);

            if (promptTok >= 32) {
              state.runtime.charsPerToken = calibrateCharsPerToken(
                state.runtime.charsPerToken,
                prompt.length,
                promptTok
              );
            }

            ensureDailyReset();
            state.runtime.runBurnedTokens += totalTok;
            state.runtime.dailyBurnedTokens += totalTok;
            state.runtime.totalBurnedTokens += totalTok;
            state.runtime.runRequests += 1;
            const elapsedSec = Math.max(0.05, (Date.now() - startMs) / 1000);
            state.runtime.currentTps = Math.round(state.runtime.runBurnedTokens / elapsedSec);
            state.runtime.lastMessage = `消耗中：${state.runtime.runBurnedTokens.toLocaleString()} / ${runConfig.targetTokens.toLocaleString()} Token（${state.runtime.currentTps.toLocaleString()} tok/s）`;
            onStateChange(getPublicState());
          } else {
            state.runtime.runErrors += 1;
            consecutiveErrors += 1;
            const errMsg = extractErrorMessage(resp?.text, status);
            state.runtime.lastMessage = `请求失败（HTTP ${status}）：${errMsg}`;

            if (status === 429 && runConfig.stopOnQuotaTripped) {
              fatalReason = `触发额度熔断或限流（HTTP 429）：${errMsg}`;
              fatalStatus = 'stopped';
              abortController.abort();
              break;
            }
            if (consecutiveErrors >= 3) {
              fatalReason = `连续失败${consecutiveErrors}次已自动停止：${errMsg}`;
              fatalStatus = 'error';
              abortController.abort();
              break;
            }
            onStateChange(getPublicState());
          }
        } catch (err) {
          releaseReserve();
          if (signal.aborted || err?.name === 'AbortError') break;
          state.runtime.runErrors += 1;
          consecutiveErrors += 1;
          const msg = err?.message || '网络异常';
          state.runtime.lastMessage = `请求异常：${msg}`;
          if (consecutiveErrors >= 3) {
            fatalReason = `连续异常${consecutiveErrors}次已自动停止：${msg}`;
            fatalStatus = 'error';
            abortController.abort();
            break;
          }
          onStateChange(getPublicState());
        }

        if (signal.aborted) break;
        if (state.runtime.runBurnedTokens >= runConfig.targetTokens) break;
        if (runConfig.delayMs > 0) {
          await sleepAbortable(runConfig.delayMs, signal);
        }
      }
    }

    const workers = Array.from({ length: runConfig.concurrency }, () => workerLoop());
    activeRunPromise = Promise.allSettled(workers).then(() => {
      const elapsedSec = Math.max(0.05, (Date.now() - startMs) / 1000);
      state.runtime.currentTps = Math.round(state.runtime.runBurnedTokens / elapsedSec);
      state.runtime.running = false;
      state.runtime.runFinishedAt = formatTimestamp();

      if (fatalReason) {
        state.runtime.status = fatalStatus || 'stopped';
        state.runtime.lastMessage = fatalReason;
      } else if (stopRequestedReason) {
        state.runtime.status = 'stopped';
        state.runtime.lastMessage = `${stopRequestedReason}（已消耗 ${state.runtime.runBurnedTokens.toLocaleString()} Token）`;
      } else if (state.runtime.runBurnedTokens >= runConfig.targetTokens) {
        state.runtime.status = 'completed';
        state.runtime.lastMessage = `已完成：消耗 ${state.runtime.runBurnedTokens.toLocaleString()} / ${runConfig.targetTokens.toLocaleString()} Token，平均 ${state.runtime.currentTps.toLocaleString()} tok/s`;
      } else {
        state.runtime.status = 'stopped';
        state.runtime.lastMessage = `任务结束（已消耗 ${state.runtime.runBurnedTokens.toLocaleString()} Token）`;
      }

      abortController = null;
      activeRunPromise = null;
      saveState();
      onStateChange(getPublicState());
      onLog({
        method: 'BURNER',
        path: `/${state.runtime.status}`,
        model: runConfig.model,
        status: state.runtime.status === 'error' ? 500 : 200,
        durationMs: Math.round(elapsedSec * 1000),
        kind: 'system',
      });
    });

    return { ok: true, burner: getPublicState() };
  }

  function shutdown() {
    stopScheduler();
    if (abortController && !abortController.signal.aborted) {
      stopRequestedReason = '服务退出';
      abortController.abort();
    }
  }

  function waitForIdle() {
    return activeRunPromise || Promise.resolve();
  }

  loadState();

  return {
    getPublicState,
    updateConfig,
    startRun,
    stopRun,
    resetStats,
    startScheduler,
    stopScheduler,
    shutdown,
    waitForIdle,
  };
}
