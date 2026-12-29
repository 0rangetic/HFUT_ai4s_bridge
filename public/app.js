const $ = (id) => document.getElementById(id);
let dirtyUpstreamUrl = false;
let dirtyKeepalive = false;
let dirtyThinkingMode = false;
let dirtyContextTrim = false;
let dirtyQuotaForm = false;
let dirtyBurnerForm = false;
let lastBurnerRunning = false;
let lastAwardedRunId = '';
let pendingAwardRunId = '';
let lastErrorToastRunId = '';
let lastCompletedBurnerRuntime = null;
let latestPoolState = null;
let latestStatusSnapshot = null;
let eventSource = null;

function showAuthOverlay(msg = '') {
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  const overlay = $('adminAuthOverlay');
  if (overlay) overlay.classList.remove('hidden');
  const errEl = $('adminAuthError');
  if (errEl) {
    if (msg) {
      errEl.textContent = msg;
      errEl.classList.remove('hidden');
    } else {
      errEl.textContent = '';
      errEl.classList.add('hidden');
    }
  }
  const input = $('adminTokenInput');
  if (input) input.focus();
}

function hideAuthOverlay() {
  const overlay = $('adminAuthOverlay');
  if (overlay) overlay.classList.add('hidden');
  const errEl = $('adminAuthError');
  if (errEl) {
    errEl.textContent = '';
    errEl.classList.add('hidden');
  }
}

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.add('hidden'), 2600);
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && url !== '/api/auth/login') {
      showAuthOverlay('管理员登录已失效，请重新输入管理 Token');
    }
    throw new Error(data.error || data.detail || `HTTP ${res.status}`);
  }
  return data;
}

function setPill(el, cls, text) {
  el.className = `pill ${cls}`;
  el.textContent = text;
}

function updateRequiredFieldHighlights() {
  const cfg = latestStatusSnapshot?.config || {};
  const pool = latestStatusSnapshot?.poolSummary || {};

  const upstreamEl = $('upstreamBaseUrl');
  const cookieEl = $('webvpnCookie');
  const cookieHintEl = $('webvpnCookieHint');
  const keyEl = $('ai4sApiKey');
  const keyHintEl = $('ai4sKeyHint');
  const tokenEl = $('bridgeToken');
  const tokenHintEl = $('bridgeTokenHint');
  if (!upstreamEl || !cookieEl || !keyEl || !tokenEl) return;

  const upstreamVal = upstreamEl.value.trim();
  const isWebvpn = /webvpn|\/http\//i.test(upstreamVal);

  const missingUpstream = !upstreamVal;
  upstreamEl.classList.toggle('input-required-missing', missingUpstream);

  const missingCookie = isWebvpn && !cfg.webvpnCookieSet && !cookieEl.value.trim();
  cookieEl.classList.toggle('input-required-missing', missingCookie);
  if (cookieHintEl) {
    cookieHintEl.classList.toggle('hint-required-missing', missingCookie);
    cookieHintEl.textContent = missingCookie
      ? 'WebVPN模式必填：尚未配置Cookie，请使用顶部快速导入或手动粘贴'
      : cfg.webvpnCookieSet
        ? `当前已配置：${cfg.webvpnCookieMasked}`
        : '当前未设置';
  }

  const hasPoolKeys = Number(pool.totalKeys || 0) > 0;
  const missingKey = !cfg.ai4sApiKeySet && !hasPoolKeys && !keyEl.value.trim();
  keyEl.classList.toggle('input-required-missing', missingKey);
  if (keyHintEl) {
    keyHintEl.classList.toggle('hint-required-missing', missingKey);
  }

  const hasPoolClients = Number(pool.enabledClients || 0) > 0;
  const missingToken = !cfg.bridgeTokenSet && !hasPoolClients && !tokenEl.value.trim();
  tokenEl.classList.toggle('input-required-missing', missingToken);
  if (tokenHintEl) {
    tokenHintEl.classList.toggle('hint-required-missing', missingToken);
  }
}

function renderStatus(data) {
  latestStatusSnapshot = data;
  const { bridge, config, webvpn, metrics, clash, poolSummary, quota } = data;
  const tsUrl = bridge.tailscaleUrl || 'https://your-node.tailxxxxx.ts.net:8443';
  $('kpiTailscaleUrl').textContent = tsUrl;
  $('kpiBridgeMode').textContent = `${bridge.host}:${bridge.port} (${bridge.mode === 'webvpn' ? 'WebVPN模式' : '校内直连模式'})`;

  $('museOpenaiUrl').textContent = `${tsUrl}/v1`;
  $('museAnthropicUrl').textContent = tsUrl;
  $('museResponsesUrl').textContent = `${tsUrl}/v1/responses`;

  const vpnBadge = $('webvpnBadge');
  const kpiVpn = $('kpiWebvpnStatus');
  if (webvpn.status === 'online') {
    setPill(vpnBadge, 'pill-ok', 'WebVPN在线');
    kpiVpn.textContent = '会话有效';
  } else if (webvpn.status === 'expired') {
    setPill(vpnBadge, 'pill-err', 'WebVPN已过期');
    kpiVpn.textContent = '需要重登';
  } else if (webvpn.status === 'error') {
    setPill(vpnBadge, 'pill-warn', 'WebVPN连接异常');
    kpiVpn.textContent = '连接异常';
  } else if (webvpn.status === 'unconfigured') {
    setPill(vpnBadge, 'pill-warn', 'WebVPN未填Cookie');
    kpiVpn.textContent = '待填Cookie';
  } else {
    setPill(vpnBadge, 'pill-muted', 'WebVPN未检测');
    kpiVpn.textContent = '未检测';
  }
  const metaParts = [];
  if (webvpn.lastCheckedAt) metaParts.push(webvpn.lastCheckedAt);
  if (webvpn.lastMessage) metaParts.push(webvpn.lastMessage);
  if (Number(webvpn.cookieRenewCount || 0) > 0) {
    metaParts.push(`自动续期${webvpn.cookieRenewCount}次`);
  }
  $('kpiWebvpnMeta').textContent = metaParts.join(' · ') || '等待检测';

  renderWebvpnCreds(webvpn.creds);
  renderWebvpnLogin(webvpn.login);

  const total = metrics.totalRequests || 0;
  const rate = total > 0 ? Math.round((metrics.successRequests / total) * 100) : 0;
  $('kpiRequests').textContent = `${total}次`;
  $('kpiSuccessRate').textContent = total > 0 ? `成功${metrics.successRequests} · 成功率${rate}%` : '暂无请求';
  $('kpiLatency').textContent = `${metrics.avgLatencyMs || 0} ms`;

  const keyOk =
    poolSummary && poolSummary.totalKeys > 0
      ? `池Key ${poolSummary.healthyKeys}/${poolSummary.totalKeys}`
      : config.ai4sApiKeySet
        ? 'AI4S Key已填'
        : 'AI4S Key未填';
  const tokOk =
    poolSummary && poolSummary.totalClients > 0
      ? `成员Token ${poolSummary.enabledClients}/${poolSummary.totalClients}`
      : config.bridgeTokenSet
        ? 'Token已设'
        : 'Token未设';
  $('kpiSecretsState').textContent = `${keyOk} · ${tokOk}`;

  if (poolSummary) {
    const badgeCls =
      poolSummary.totalKeys === 0
        ? 'pill-muted'
        : poolSummary.healthyKeys > 0
          ? 'pill-ok'
          : 'pill-err';
    setPill(
      $('poolSummaryBadge'),
      badgeCls,
      `可用Key ${poolSummary.healthyKeys}/${poolSummary.totalKeys} · 成员 ${poolSummary.enabledClients}`
    );
    if (document.activeElement !== $('poolStrategySelect')) {
      $('poolStrategySelect').value = poolSummary.strategy || 'round_robin';
    }
  }

  // 表单状态同步（不覆盖用户尚未保存的编辑内容）
  if (!dirtyUpstreamUrl && document.activeElement !== $('upstreamBaseUrl')) {
    $('upstreamBaseUrl').value = config.upstreamBaseUrl || '';
  }
  if (!dirtyKeepalive && document.activeElement !== $('keepaliveMinutes')) {
    $('keepaliveMinutes').value = config.keepaliveMinutes ?? 10;
  }
  $('allowXApiKey').checked = Boolean(config.allowXApiKey);
  if (!dirtyThinkingMode && document.activeElement !== $('thinkingMode')) {
    $('thinkingMode').value = config.thinkingMode || 'default';
  }
  if (!dirtyContextTrim && document.activeElement !== $('contextTrimEnabled')) {
    $('contextTrimEnabled').checked = Boolean(config.contextTrimEnabled);
  }
  if (!dirtyContextTrim && document.activeElement !== $('contextMaxMessages')) {
    $('contextMaxMessages').value = config.contextMaxMessages ?? 10;
  }

  $('webvpnCookieHint').textContent = config.webvpnCookieSet
    ? `当前已配置：${config.webvpnCookieMasked}`
    : '当前未设置';
  setPill(
    $('cookieBadge'),
    config.webvpnCookieSet ? 'pill-ok' : 'pill-muted',
    config.webvpnCookieSet ? 'Cookie已加载' : 'Cookie未配置'
  );
  $('ai4sKeyHint').textContent = config.ai4sApiKeySet
    ? `当前已配置：${config.ai4sApiKeyMasked}`
    : '当前未设置（必填）';
  $('bridgeTokenHint').textContent = config.bridgeTokenSet
    ? `当前已配置：${config.bridgeTokenMasked}`
    : '当前未设置（必填）';
  updateRequiredFieldHighlights();

  // Clash Verge 状态
  if (clash) {
    $('clashSnippet').textContent = clash.snippet;
    if (clash.configured) {
      setPill($('clashBadge'), 'pill-ok', 'Merge.yaml已写入');
      $('clashDesc').textContent = `已检测到 ${clash.mergePath} 包含合工大直连规则。请在Clash Verge配置页刷新或切换一次配置使其生效。`;
    } else if (clash.exists) {
      setPill($('clashBadge'), 'pill-warn', '未检测到规则');
      $('clashDesc').textContent = `已找到 ${clash.mergePath}，但未检测到hfut.edu.cn直连规则，可复制下方片段加入。`;
    } else {
      setPill($('clashBadge'), 'pill-muted', '未找到Clash Verge');
      $('clashDesc').textContent = '未检测到Clash Verge Merge.yaml路径。';
    }
  }

  if (quota) {
    renderQuota(quota);
  }
  if (data.burner) {
    renderBurner(data.burner);
  }
}

function renderWebvpnCreds(creds) {
  const userEl = $('webvpnUsername');
  const hintEl = $('webvpnCredsHint');
  if (!userEl || !hintEl) return;
  if (creds?.configured) {
    if (document.activeElement !== userEl && !userEl.dataset.dirty) {
      userEl.value = creds.username || '';
    }
    hintEl.textContent = `已本机保存账密：${creds.usernameMasked || creds.username}（点击一键登录直接弹出验证码窗口）`;
  } else {
    hintEl.textContent = '尚未保存统一身份认证账密（仅本机0600权限保存，不上传、不写日志）';
  }
}

let lastCaptchaModalOpen = false;

function renderWebvpnLogin(login) {
  const btnTop = $('btnWebvpnLoginTop');
  const btnMain = $('btnWebvpnLogin');
  const btnVisible = $('btnWebvpnLoginVisible');
  const btnCancel = $('btnWebvpnLoginCancel');
  const banner = $('webvpnLoginBanner');
  if (!btnMain || !btnCancel || !banner) return;

  const status = login?.status || 'idle';
  const active = ['launching', 'waiting_user', 'waiting_captcha', 'submitting', 'verifying'].includes(status);
  btnMain.disabled = active;
  if (btnTop) btnTop.disabled = active;
  if (btnVisible) btnVisible.disabled = active;

  let btnLabel = '一键登录WebVPN';
  if (active) {
    if (status === 'waiting_captcha') btnLabel = '等待输入验证码...';
    else if (status === 'submitting' || status === 'verifying') btnLabel = '正在校验会话...';
    else if (status === 'waiting_user') btnLabel = '等待窗口登录...';
    else btnLabel = '正在启动...';
  }
  btnMain.textContent = btnLabel;
  if (btnTop) btnTop.textContent = btnLabel;
  btnCancel.classList.toggle('hidden', !active);

  const msg = login?.message || '';
  if (!msg && status === 'idle') {
    if (login && login.browserFound === false) {
      banner.textContent = '未检测到本机Edge/Chrome浏览器，请使用下方cURL方式导入';
      banner.className = 'login-banner is-err';
    } else {
      banner.textContent = '';
      banner.className = 'login-banner hidden';
    }
  } else {
    banner.textContent = msg;
    if (status === 'success') {
      banner.className = 'login-banner is-ok';
    } else if (status === 'error') {
      banner.className = 'login-banner is-err';
    } else if (active) {
      banner.className = 'login-banner is-active';
    } else {
      banner.className = 'login-banner';
    }
  }

  // Secondary CAPTCHA modal handling
  const modal = $('captchaModalOverlay');
  const imgEl = $('captchaModalImg');
  const errEl = $('captchaModalError');
  const inputEl = $('captchaModalInput');
  const submitBtn = $('btnSubmitCaptcha');
  if (!modal || !imgEl || !errEl || !inputEl || !submitBtn) return;

  const showModal = status === 'waiting_captcha' || status === 'submitting';
  modal.classList.toggle('hidden', !showModal);
  if (showModal) {
    if (login?.captchaDataUrl && imgEl.src !== login.captchaDataUrl) {
      imgEl.src = login.captchaDataUrl;
    }
    const errText = login?.errorDetail || '';
    errEl.textContent = errText;
    errEl.classList.toggle('hidden', !errText);
    const busy = status === 'submitting';
    submitBtn.disabled = busy;
    submitBtn.textContent = busy ? '正在登录...' : '确认登录';
    if (!lastCaptchaModalOpen) {
      inputEl.value = '';
      setTimeout(() => inputEl.focus(), 50);
    }
  } else if (lastCaptchaModalOpen) {
    inputEl.value = '';
    imgEl.removeAttribute('src');
    errEl.textContent = '';
    errEl.classList.add('hidden');
  }
  lastCaptchaModalOpen = showModal;
}

function renderQuota(quota) {
  if (!quota) return;
  const cfg = quota.config || {};
  const rt = quota.runtime || {};

  const badge = $('quotaStatusBadge');
  const tripBanner = $('quotaTripBanner');
  if (!cfg.enabled) {
    setPill(badge, 'pill-muted', '未启用');
    tripBanner.classList.add('hidden');
  } else if (rt.tripped) {
    setPill(badge, 'pill-err', '已熔断拦截');
    $('quotaTripReason').textContent = `熔断原因：${rt.tripReason || '已达额度上限'}（${rt.trippedAt || ''}）`;
    tripBanner.classList.remove('hidden');
  } else {
    setPill(badge, 'pill-ok', '监控保护中');
    tripBanner.classList.add('hidden');
  }

  $('quotaLastBalance').textContent =
    rt.lastBalance !== null && rt.lastBalance !== undefined ? String(rt.lastBalance) : '--';
  const keyEntries = Object.values(rt.keyStates || {});
  if (keyEntries.length > 1) {
    const summary = keyEntries
      .map((ks) => `${ks.name || 'Key'}:${ks.lastBalance ?? '--'}${ks.tripped ? '(已熔断)' : ''}`)
      .join(' | ');
    $('quotaCheckMeta').textContent = rt.lastCheckError
      ? `${summary} · 错误: ${rt.lastCheckError}`
      : `${rt.lastCheckedAt || ''} · ${summary}`;
  } else if (rt.lastCheckError) {
    $('quotaCheckMeta').textContent = `${rt.lastCheckedAt || '查询失败'} · ${rt.lastCheckError}`;
  } else if (rt.lastCheckedAt) {
    $('quotaCheckMeta').textContent = `${rt.lastCheckedAt}${rt.lastBalancePath ? ` · 字段: ${rt.lastBalancePath}` : ''}`;
  } else {
    $('quotaCheckMeta').textContent = '尚未查询';
  }

  $('quotaDailyTokens').textContent = Number(rt.dailyTokens || 0).toLocaleString();
  const dailyBaseHint =
    cfg.maxDailyTokens > 0 ? `每日上限：${Number(cfg.maxDailyTokens).toLocaleString()}` : '每日上限：不限制';
  $('quotaDailyLimitHint').textContent =
    rt.reservedTokens > 0
      ? `${dailyBaseHint} · 在途预留: ${Number(rt.reservedTokens).toLocaleString()}`
      : dailyBaseHint;

  $('quotaTotalTokens').textContent = Number(rt.totalTokens || 0).toLocaleString();
  $('quotaTotalLimitHint').textContent =
    cfg.maxTotalTokens > 0 ? `累计上限：${Number(cfg.maxTotalTokens).toLocaleString()}` : '累计上限：不限制';

  const quotaForm = $('quotaForm');
  const editingQuota = quotaForm && quotaForm.contains(document.activeElement);
  if (!dirtyQuotaForm && !editingQuota) {
    $('quotaEnabled').checked = Boolean(cfg.enabled);
    $('quotaAction').value = cfg.action || 'circuit_break';
    $('quotaBalanceUrl').value = cfg.balanceUrl || '';
    $('quotaBalanceMethod').value = cfg.balanceMethod || 'GET';
    $('quotaBalanceJsonPath').value = cfg.balanceJsonPath || '';
    $('quotaMinBalance').value =
      cfg.minRemainingBalance === null || cfg.minRemainingBalance === undefined ? '' : cfg.minRemainingBalance;
    $('quotaPollSec').value = cfg.pollIntervalSec ?? 60;
    $('quotaMaxDailyTokens').value = cfg.maxDailyTokens ?? 0;
    $('quotaMaxTotalTokens').value = cfg.maxTotalTokens ?? 0;
  }
}

function createLogRow(entry) {
  const tr = document.createElement('tr');
  const statusCls =
    entry.status >= 200 && entry.status < 300
      ? 'pill-ok'
      : entry.status === 401 || entry.status === 404
        ? 'pill-warn'
        : 'pill-err';

  tr.innerHTML = `
    <td>${escapeHtml(entry.time)}</td>
    <td><code>${escapeHtml(entry.method)} ${escapeHtml(entry.path)}</code></td>
    <td><code>${escapeHtml(entry.model || '-')}</code></td>
    <td>${escapeHtml(entry.clientName || '-')}</td>
    <td>${escapeHtml(entry.keyName || '-')}</td>
    <td><span class="pill ${statusCls}">${escapeHtml(String(entry.status))}</span></td>
    <td>${escapeHtml(String(entry.durationMs))} ms</td>
    <td>${escapeHtml(entry.kind || 'proxy')}</td>
  `;
  return tr;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderLogs(list) {
  const tbody = $('logsBody');
  tbody.innerHTML = '';
  for (const item of list) {
    tbody.appendChild(createLogRow(item));
  }
}

function prependLog(entry) {
  const tbody = $('logsBody');
  tbody.prepend(createLogRow(entry));
  while (tbody.children.length > 200) {
    tbody.removeChild(tbody.lastChild);
  }
}

function renderPool(pool) {
  if (!pool) return;
  latestPoolState = pool;
  refreshBurnerKeyOptions(pool);
  if (document.activeElement !== $('poolStrategySelect')) {
    $('poolStrategySelect').value = pool.strategy || 'round_robin';
  }
  $('poolLegacyKeyHint').textContent = pool.legacyKeyConfigured
    ? '已配置.env单Key（池为空时自动回退）'
    : '未配置.env单Key';
  $('poolLegacyTokenHint').textContent = pool.legacyTokenConfigured
    ? '全局BRIDGE_TOKEN仍可兼容使用'
    : '仅使用独立成员Token';

  const keysBody = $('poolKeysBody');
  keysBody.innerHTML = '';
  if (!pool.keys || pool.keys.length === 0) {
    keysBody.innerHTML = '<tr><td colspan="5" class="field-hint">暂无池内Key，请在上方添加</td></tr>';
  } else {
    for (const k of pool.keys) {
      const tr = document.createElement('tr');
      let pillCls = 'pill-ok';
      let statusText = '正常';
      if (!k.enabled) {
        pillCls = 'pill-muted';
        statusText = '已禁用';
      } else if (k.status === 'cooldown') {
        pillCls = 'pill-warn';
        statusText = `冷却(${k.cooldownRemainingSec}s)`;
      } else if (k.status === 'invalid') {
        pillCls = 'pill-err';
        statusText = '已失效';
      }
      const errTip = k.lastError ? ` title="${escapeHtml(k.lastError)}"` : '';
      tr.innerHTML = `
        <td><strong>${escapeHtml(k.name)}</strong></td>
        <td><code>${escapeHtml(k.apiKeyMasked)}</code></td>
        <td><span class="pill ${pillCls}"${errTip}>${escapeHtml(statusText)}</span></td>
        <td>${k.successCount} / ${k.errorCount}</td>
        <td class="actions-cell">
          <button class="btn-mini pool-key-action" data-action="test" data-id="${escapeHtml(k.id)}" type="button">测试</button>
          ${k.status !== 'healthy' ? `<button class="btn-mini pool-key-action" data-action="reset" data-id="${escapeHtml(k.id)}" type="button">恢复</button>` : ''}
          <button class="btn-mini pool-key-action" data-action="toggle" data-id="${escapeHtml(k.id)}" data-enabled="${k.enabled ? '1' : '0'}" type="button">${k.enabled ? '禁用' : '启用'}</button>
          <button class="btn-mini btn-danger-text pool-key-action" data-action="delete" data-id="${escapeHtml(k.id)}" type="button">删除</button>
        </td>
      `;
      keysBody.appendChild(tr);
    }
  }

  const clientsBody = $('poolClientsBody');
  clientsBody.innerHTML = '';
  if (!pool.clients || pool.clients.length === 0) {
    clientsBody.innerHTML = '<tr><td colspan="5" class="field-hint">暂无独立成员，请在上方添加</td></tr>';
  } else {
    for (const c of pool.clients) {
      const tr = document.createElement('tr');
      const statusPill = c.enabled
        ? '<span class="pill pill-ok">启用</span>'
        : '<span class="pill pill-muted">禁用</span>';
      tr.innerHTML = `
        <td><strong>${escapeHtml(c.name)}</strong> ${statusPill}</td>
        <td><code>${escapeHtml(c.tokenMasked)}</code></td>
        <td>${c.requestCount} (${c.successCount}/${c.errorCount})</td>
        <td class="field-hint">${escapeHtml(c.lastUsedAt || '-')}</td>
        <td class="actions-cell">
          <button class="btn-mini pool-client-action" data-action="toggle" data-id="${escapeHtml(c.id)}" data-enabled="${c.enabled ? '1' : '0'}" type="button">${c.enabled ? '禁用' : '启用'}</button>
          <button class="btn-mini btn-danger-text pool-client-action" data-action="delete" data-id="${escapeHtml(c.id)}" type="button">删除</button>
        </td>
      `;
      clientsBody.appendChild(tr);
    }
  }
}

async function refreshAll() {
  try {
    const [statusData, logsData, poolData] = await Promise.all([
      apiJson('/api/status'),
      apiJson('/api/logs'),
      apiJson('/api/pool'),
    ]);
    renderStatus(statusData);
    renderLogs(logsData.logs || []);
    renderPool(poolData);
  } catch (err) {
    showToast(`刷新失败：${err.message}`);
  }
}

function setAcceptanceState(type, ok, status, durationMs, detail) {
  const badge = $(`accStatus-${type}`);
  const desc = $(`accDetail-${type}`);
  if (ok === null) {
    setPill(badge, 'pill-warn', '测试中...');
  } else {
    setPill(badge, ok ? 'pill-ok' : 'pill-err', ok ? `通过 (${status})` : `失败 (${status})`);
  }
  desc.textContent = `${durationMs ? `${durationMs}ms · ` : ''}${detail}`;
}

async function runSingleAcceptance(type) {
  const model = $('testModel').value;
  const message = $('testMessage').value.trim() || '你好';
  setAcceptanceState(type, null, '', 0, '正在请求...');
  try {
    const res = await apiJson('/api/test/acceptance', {
      method: 'POST',
      body: JSON.stringify({ type, model, message }),
    });
    setAcceptanceState(type, res.ok, res.status, res.durationMs, res.detail || '');
    return res.ok;
  } catch (err) {
    setAcceptanceState(type, false, 500, 0, err.message);
    return false;
  }
}

async function runStreamAcceptance() {
  const model = $('testModel').value;
  const message = $('testMessage').value.trim() || '你好';
  const outEl = $('streamOutput');
  const tlEl = $('streamTimeline');
  outEl.textContent = '';
  tlEl.innerHTML = '';
  setAcceptanceState('stream', null, '', 0, '正在建立SSE流...');

  const res = await fetch('/api/test/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, message }),
  });

  if (!res.ok || !res.body) {
    setAcceptanceState('stream', false, res.status, 0, '无法建立流式连接');
    return false;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let ok = false;
  let totalMs = 0;
  let chunks = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split('\n\n');
    buffer = frames.pop() ?? '';

    for (const frame of frames) {
      const lines = frame.split('\n');
      let evt = 'message';
      let dataLine = '';
      for (const l of lines) {
        if (l.startsWith('event:')) evt = l.slice(6).trim();
        if (l.startsWith('data:')) dataLine = l.slice(5).trim();
      }
      if (!dataLine) continue;
      const payload = JSON.parse(dataLine);

      if (evt === 'chunk') {
        chunks = payload.index;
        if (payload.text) outEl.textContent += payload.text;
        const row = document.createElement('div');
        row.textContent = `#${payload.index} +${payload.elapsedMs}ms (间隔${payload.deltaMs}ms) ${JSON.stringify(payload.text || '')}`;
        tlEl.appendChild(row);
        tlEl.scrollTop = tlEl.scrollHeight;
      } else if (evt === 'done' || evt === 'end') {
        totalMs = payload.totalMs || 0;
        chunks = payload.chunks || chunks;
        ok = chunks > 0;
      } else if (evt === 'fail') {
        outEl.textContent = `错误 (${payload.status}): ${payload.message}`;
        setAcceptanceState('stream', false, payload.status || 502, 0, payload.message || '流式失败');
        return false;
      }
    }
  }

  setAcceptanceState(
    'stream',
    ok,
    ok ? 200 : 502,
    totalMs,
    ok ? `共收到${chunks}个流式分块` : '未收到有效SSE分块'
  );
  return ok;
}

async function runBenchmarkForModel(model) {
  const row = document.querySelector(`#benchBody tr[data-model="${model}"]`);
  if (!row) return;
  const statusTd = row.querySelector('.bench-status');
  const ttftTd = row.querySelector('.bench-ttft');
  const totalTd = row.querySelector('.bench-total');
  const tokensTd = row.querySelector('.bench-tokens');
  const genTpsTd = row.querySelector('.bench-gentps');
  const overallTpsTd = row.querySelector('.bench-overalltps');

  statusTd.innerHTML = '<span class="pill pill-warn">测速中...</span>';
  try {
    const res = await apiJson('/api/test/benchmark', {
      method: 'POST',
      body: JSON.stringify({ model }),
    });
    if (res.ok) {
      statusTd.innerHTML = `<span class="pill pill-ok">成功 (${res.status})</span>`;
      ttftTd.textContent = res.ttftMs != null ? `${res.ttftMs} ms` : '--';
      totalTd.textContent = `${res.totalMs} ms`;
      tokensTd.textContent = `${res.completionTokens}${res.tokensEstimated ? ' (估算)' : ''}`;
      genTpsTd.innerHTML =
        res.bufferedBurst || res.genTps == null
          ? '<span class="field-hint" title="响应短于WebVPN缓冲阈值导致整包到达，请以综合TPS为准">整包到达</span>'
          : `<strong>${res.genTps}</strong>`;
      overallTpsTd.textContent = String(res.overallTps);
    } else {
      statusTd.innerHTML = `<span class="pill pill-err" title="${escapeHtml(res.error || '')}">失败 (${res.status})</span>`;
      ttftTd.textContent = '--';
      totalTd.textContent = `${res.totalMs || 0} ms`;
      tokensTd.textContent = res.error || '--';
      genTpsTd.textContent = '--';
      overallTpsTd.textContent = '--';
    }
  } catch (err) {
    statusTd.innerHTML = '<span class="pill pill-err">异常</span>';
    tokensTd.textContent = err.message;
  }
}

function bindEvents() {
  document.addEventListener('click', async (e) => {
    const copyBtn = e.target.closest('.copy-btn');
    if (copyBtn) {
      const targetId = copyBtn.getAttribute('data-copy-target');
      const text = $(targetId)?.textContent?.trim() || '';
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        showToast('已复制到剪贴板');
      } catch {
        showToast('复制失败，请手动选中复制');
      }
      return;
    }

    const accBtn = e.target.closest('.run-acc-btn');
    if (accBtn) {
      await runSingleAcceptance(accBtn.getAttribute('data-type'));
      return;
    }

    const benchBtn = e.target.closest('.run-bench-btn');
    if (benchBtn) {
      await runBenchmarkForModel(benchBtn.getAttribute('data-model'));
      return;
    }

    const keyActBtn = e.target.closest('.pool-key-action');
    if (keyActBtn) {
      const action = keyActBtn.getAttribute('data-action');
      const id = keyActBtn.getAttribute('data-id');
      try {
        if (action === 'test') {
          showToast('正在测试Key连通性...');
          const res = await apiJson('/api/pool/keys/test', {
            method: 'POST',
            body: JSON.stringify({ id }),
          });
          renderPool(res.pool);
          showToast(res.ok ? `Key测试通过 (${res.latencyMs}ms)` : `Key测试失败 (${res.status}): ${res.message}`);
        } else if (action === 'reset') {
          const res = await apiJson('/api/pool/keys/reset', {
            method: 'POST',
            body: JSON.stringify({ id }),
          });
          renderPool(res.pool);
          showToast('已恢复Key为正常状态');
        } else if (action === 'toggle') {
          const enabled = keyActBtn.getAttribute('data-enabled') !== '1';
          const res = await apiJson('/api/pool/keys/toggle', {
            method: 'POST',
            body: JSON.stringify({ id, enabled }),
          });
          renderPool(res.pool);
        } else if (action === 'delete') {
          const res = await apiJson('/api/pool/keys/delete', {
            method: 'POST',
            body: JSON.stringify({ id }),
          });
          renderPool(res.pool);
          showToast('已删除Key');
        }
      } catch (err) {
        showToast(`操作失败：${err.message}`);
      }
      return;
    }

    const clientActBtn = e.target.closest('.pool-client-action');
    if (clientActBtn) {
      const action = clientActBtn.getAttribute('data-action');
      const id = clientActBtn.getAttribute('data-id');
      try {
        if (action === 'toggle') {
          const enabled = clientActBtn.getAttribute('data-enabled') !== '1';
          const res = await apiJson('/api/pool/clients/toggle', {
            method: 'POST',
            body: JSON.stringify({ id, enabled }),
          });
          renderPool(res.pool);
        } else if (action === 'delete') {
          const res = await apiJson('/api/pool/clients/delete', {
            method: 'POST',
            body: JSON.stringify({ id }),
          });
          renderPool(res.pool);
          showToast('已删除成员Token');
        }
      } catch (err) {
        showToast(`操作失败：${err.message}`);
      }
    }
  });

  $('poolStrategySelect').addEventListener('change', async (e) => {
    try {
      const res = await apiJson('/api/pool/strategy', {
        method: 'POST',
        body: JSON.stringify({ strategy: e.target.value }),
      });
      renderPool(res.pool);
      showToast(`已切换调度策略为：${e.target.value === 'round_robin' ? '轮询均摊' : '顺序消耗'}`);
    } catch (err) {
      showToast(`切换失败：${err.message}`);
    }
  });

  $('poolKeyForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const name = $('poolKeyName').value.trim();
      const apiKey = $('poolKeyValue').value.trim();
      const res = await apiJson('/api/pool/keys', {
        method: 'POST',
        body: JSON.stringify({ name, apiKey }),
      });
      $('poolKeyName').value = '';
      $('poolKeyValue').value = '';
      renderPool(res.pool);
      showToast(`已添加Key：${name}`);
    } catch (err) {
      showToast(`添加Key失败：${err.message}`);
    }
  });

  $('poolClientForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const name = $('poolClientName').value.trim();
      const token = $('poolClientToken').value.trim();
      const res = await apiJson('/api/pool/clients', {
        method: 'POST',
        body: JSON.stringify({ name, token }),
      });
      $('poolClientName').value = '';
      $('poolClientToken').value = '';
      $('poolFreshTokenValue').textContent = res.token;
      $('poolFreshTokenBanner').classList.remove('hidden');
      renderPool(res.pool);
      showToast(`已添加成员：${name}`);
    } catch (err) {
      showToast(`添加成员失败：${err.message}`);
    }
  });

  $('btnRefresh').addEventListener('click', refreshAll);

  const triggerWebvpnLogin = async (mode = 'auto') => {
    try {
      const res = await apiJson('/api/webvpn/login/start', {
        method: 'POST',
        body: JSON.stringify({ mode }),
      });
      if (res.login) renderWebvpnLogin(res.login);
      if (res.alreadyRunning) {
        showToast('登录流程已在进行中');
      } else if (res.login?.mode === 'headless') {
        showToast('正在后台加载验证码，稍后将弹出验证码输入框');
      } else {
        showToast('已启动WebVPN登录窗口，登录成功后将自动关闭');
      }
    } catch (err) {
      showToast(`启动登录失败：${err.message}`);
    }
  };

  if ($('webvpnUsername')) {
    $('webvpnUsername').addEventListener('input', () => {
      $('webvpnUsername').dataset.dirty = '1';
    });
  }

  if ($('btnSaveWebvpnCreds')) {
    $('btnSaveWebvpnCreds').addEventListener('click', async () => {
      try {
        const res = await apiJson('/api/webvpn/creds', {
          method: 'POST',
          body: JSON.stringify({
            username: $('webvpnUsername').value.trim(),
            password: $('webvpnPassword').value,
          }),
        });
        $('webvpnUsername').dataset.dirty = '';
        $('webvpnPassword').value = '';
        renderWebvpnCreds(res.creds);
        showToast('WebVPN账号密码已保存至本机');
      } catch (err) {
        showToast(`保存账密失败：${err.message}`);
      }
    });
  }

  if ($('btnClearWebvpnCreds')) {
    $('btnClearWebvpnCreds').addEventListener('click', async () => {
      try {
        const res = await apiJson('/api/webvpn/creds', {
          method: 'POST',
          body: JSON.stringify({ clear: true }),
        });
        $('webvpnUsername').dataset.dirty = '';
        $('webvpnUsername').value = '';
        $('webvpnPassword').value = '';
        renderWebvpnCreds(res.creds);
        showToast('已清空本机保存的WebVPN账密');
      } catch (err) {
        showToast(`清空账密失败：${err.message}`);
      }
    });
  }

  if ($('btnWebvpnLoginTop')) {
    $('btnWebvpnLoginTop').addEventListener('click', () => triggerWebvpnLogin('auto'));
  }
  if ($('btnWebvpnLogin')) {
    $('btnWebvpnLogin').addEventListener('click', () => triggerWebvpnLogin('auto'));
  }
  if ($('btnWebvpnLoginVisible')) {
    $('btnWebvpnLoginVisible').addEventListener('click', () => triggerWebvpnLogin('visible'));
  }

  const cancelWebvpnLogin = async () => {
    try {
      const res = await apiJson('/api/webvpn/login/cancel', { method: 'POST', body: '{}' });
      if (res.login) renderWebvpnLogin(res.login);
      showToast('已取消WebVPN登录');
    } catch (err) {
      showToast(`取消登录失败：${err.message}`);
    }
  };

  if ($('btnWebvpnLoginCancel')) {
    $('btnWebvpnLoginCancel').addEventListener('click', cancelWebvpnLogin);
  }
  if ($('btnCancelCaptcha')) {
    $('btnCancelCaptcha').addEventListener('click', cancelWebvpnLogin);
  }

  const doRefreshCaptcha = async () => {
    try {
      const res = await apiJson('/api/webvpn/login/refresh-captcha', { method: 'POST', body: '{}' });
      if (res.login) renderWebvpnLogin(res.login);
      $('captchaModalInput').focus();
    } catch (err) {
      showToast(`刷新验证码失败：${err.message}`);
    }
  };

  if ($('btnRefreshCaptcha')) {
    $('btnRefreshCaptcha').addEventListener('click', doRefreshCaptcha);
  }
  if ($('captchaModalImg')) {
    $('captchaModalImg').addEventListener('click', doRefreshCaptcha);
  }
  if ($('captchaModalForm')) {
    $('captchaModalForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const code = $('captchaModalInput').value.trim();
      if (!code) return;
      try {
        const res = await apiJson('/api/webvpn/login/submit-captcha', {
          method: 'POST',
          body: JSON.stringify({ captcha: code }),
        });
        if (res.login) renderWebvpnLogin(res.login);
        if (res.ok) {
          showToast('WebVPN登录成功，Cookie已热生效');
          await refreshAll();
        } else if (res.retryCaptcha) {
          $('captchaModalInput').value = '';
          $('captchaModalInput').focus();
        }
      } catch (err) {
        showToast(`提交验证码失败：${err.message}`);
      }
    });
  }

  $('btnKeepalive').addEventListener('click', async () => {
    try {
      const res = await apiJson('/api/keepalive', { method: 'POST', body: '{}' });
      showToast(`保活检测完成：${res.webvpn?.lastMessage || ''}`);
      await refreshAll();
    } catch (err) {
      showToast(`保活失败：${err.message}`);
    }
  });

  $('btnParseCurl').addEventListener('click', async () => {
    try {
      const res = await apiJson('/api/parse-curl', {
        method: 'POST',
        body: JSON.stringify({ curl: $('curlInput').value }),
      });
      if (res.upstreamBaseUrl) {
        $('upstreamBaseUrl').value = res.upstreamBaseUrl;
        dirtyUpstreamUrl = true;
      }
      if (res.webvpnCookie) $('webvpnCookie').value = res.webvpnCookie;
      if (res.hasBalanceUrl && $('quotaBalanceUrl')) {
        $('quotaBalanceUrl').value = res.balanceUrl;
        if ($('quotaBalanceMethod')) $('quotaBalanceMethod').value = res.balanceMethod || 'GET';
        dirtyQuotaForm = true;
      }
      updateRequiredFieldHighlights();
      showToast(
        res.hasUrl || res.hasCookie || res.hasBalanceUrl
          ? `解析成功${res.hasBalanceUrl ? '（已同步填入额度查询URL）' : ''}，请点击“保存配置”使其生效`
          : '未识别到URL或Cookie'
      );
    } catch (err) {
      showToast(`解析失败：${err.message}`);
    }
  });

  $('btnWengineEstimate').addEventListener('click', async () => {
    try {
      const res = await apiJson('/api/wengine-encode', {
        method: 'POST',
        body: JSON.stringify({ target: 'http://172.31.243.207' }),
      });
      $('upstreamBaseUrl').value = res.url;
      dirtyUpstreamUrl = true;
      updateRequiredFieldHighlights();
      showToast('已填入默认Wengine映射地址（若学校密钥不同请用cURL导入）');
    } catch (err) {
      showToast(`估算失败：${err.message}`);
    }
  });

  $('btnModeDirect').addEventListener('click', () => {
    $('upstreamBaseUrl').value = 'http://172.31.243.207';
    dirtyUpstreamUrl = true;
    updateRequiredFieldHighlights();
    showToast('已切换为校内直连地址，点击保存即可生效');
  });

  $('upstreamBaseUrl').addEventListener('input', () => {
    dirtyUpstreamUrl = true;
    updateRequiredFieldHighlights();
  });
  $('webvpnCookie').addEventListener('input', updateRequiredFieldHighlights);
  $('ai4sApiKey').addEventListener('input', updateRequiredFieldHighlights);
  $('bridgeToken').addEventListener('input', updateRequiredFieldHighlights);
  $('keepaliveMinutes').addEventListener('input', () => {
    dirtyKeepalive = true;
  });
  $('thinkingMode').addEventListener('change', () => {
    dirtyThinkingMode = true;
  });
  $('contextTrimEnabled').addEventListener('change', () => {
    dirtyContextTrim = true;
  });
  $('contextMaxMessages').addEventListener('input', () => {
    dirtyContextTrim = true;
  });

  $('btnClearCookie').addEventListener('click', async () => {
    try {
      const res = await apiJson('/api/config', {
        method: 'POST',
        body: JSON.stringify({ clearWebvpnCookie: true }),
      });
      $('webvpnCookie').value = '';
      renderStatus(res.status);
      showToast('已清空WebVPN Cookie');
    } catch (err) {
      showToast(`清空失败：${err.message}`);
    }
  });

  $('btnGenToken').addEventListener('click', async () => {
    try {
      const res = await apiJson('/api/generate-token', {
        method: 'POST',
        body: JSON.stringify({ save: true }),
      });
      $('freshTokenValue').textContent = res.token;
      $('freshTokenBanner').classList.remove('hidden');
      showToast('已生成并保存新BRIDGE_TOKEN');
      await refreshAll();
    } catch (err) {
      showToast(`生成失败：${err.message}`);
    }
  });

  $('configForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const payload = {
        upstreamBaseUrl: $('upstreamBaseUrl').value.trim(),
        keepaliveMinutes: Number($('keepaliveMinutes').value),
        allowXApiKey: $('allowXApiKey').checked,
        thinkingMode: $('thinkingMode').value,
        contextTrimEnabled: $('contextTrimEnabled').checked,
        contextMaxMessages: Number($('contextMaxMessages').value),
      };
      const cookieVal = $('webvpnCookie').value.trim();
      const keyVal = $('ai4sApiKey').value.trim();
      const tokVal = $('bridgeToken').value.trim();
      if (cookieVal) payload.webvpnCookie = cookieVal;
      if (keyVal) payload.ai4sApiKey = keyVal;
      if (tokVal) payload.bridgeToken = tokVal;

      const res = await apiJson('/api/config', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      $('webvpnCookie').value = '';
      $('ai4sApiKey').value = '';
      $('bridgeToken').value = '';
      dirtyUpstreamUrl = false;
      dirtyKeepalive = false;
      dirtyThinkingMode = false;
      dirtyContextTrim = false;
      renderStatus(res.status);
      showToast('配置已保存并立即热生效');
    } catch (err) {
      showToast(`保存失败：${err.message}`);
    }
  });

  $('btnRunStreamOnly').addEventListener('click', runStreamAcceptance);

  $('btnRunAllAcceptance').addEventListener('click', async () => {
    await runSingleAcceptance('direct');
    await runSingleAcceptance('bridge');
    await runStreamAcceptance();
    await runSingleAcceptance('noauth');
    await runSingleAcceptance('notfound');
    showToast('5项验收测试执行完毕');
  });

  $('btnRunBenchAll').addEventListener('click', async () => {
    const models = ['DeepSeek-V4.1-Flash', 'GLM-5.3', 'GLM-5.3-Flash', 'Qwen3.8-Flash'];
    for (const m of models) {
      await runBenchmarkForModel(m);
    }
    showToast('全部4个模型TPS测速完成');
  });

  $('quotaForm').addEventListener('input', () => {
    dirtyQuotaForm = true;
  });
  $('quotaForm').addEventListener('change', () => {
    dirtyQuotaForm = true;
  });

  $('quotaForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const minBalRaw = $('quotaMinBalance').value.trim();
      const payload = {
        enabled: $('quotaEnabled').checked,
        action: $('quotaAction').value,
        balanceUrl: $('quotaBalanceUrl').value.trim(),
        balanceMethod: $('quotaBalanceMethod').value,
        balanceJsonPath: $('quotaBalanceJsonPath').value.trim(),
        minRemainingBalance: minBalRaw === '' ? null : Number(minBalRaw),
        pollIntervalSec: Number($('quotaPollSec').value || 0),
        maxDailyTokens: Number($('quotaMaxDailyTokens').value || 0),
        maxTotalTokens: Number($('quotaMaxTotalTokens').value || 0),
      };
      const res = await apiJson('/api/quota/config', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      dirtyQuotaForm = false;
      renderQuota(res.quota);
      showToast('额度保护设置已保存并热生效');
    } catch (err) {
      showToast(`保存失败：${err.message}`);
    }
  });

  $('btnCheckQuota').addEventListener('click', async () => {
    try {
      const res = await apiJson('/api/quota/check', { method: 'POST', body: '{}' });
      renderQuota(res.quota);
      if (res.ok) {
        showToast(`查询成功，当前剩余额度：${res.balance}`);
      } else {
        showToast(`查询失败：${res.error}`);
      }
    } catch (err) {
      showToast(`查询失败：${err.message}`);
    }
  });

  if ($('btnQuotaDiscover')) {
    $('btnQuotaDiscover').addEventListener('click', async () => {
      try {
        const res = await apiJson('/api/quota/discover', {
          method: 'POST',
          body: JSON.stringify({ save: true }),
        });
        if (res.quota) renderQuota(res.quota);
        if (res.ok) {
          dirtyQuotaForm = false;
          $('quotaBalanceUrl').value = res.balanceUrl;
          $('quotaBalanceMethod').value = res.balanceMethod || 'GET';
          showToast(`已自动提取并保存额度URL：${res.balanceUrl}`);
        } else {
          showToast(`未找到额度URL：${res.error || '请手动填写'}`);
        }
      } catch (err) {
        showToast(`自动提取失败：${err.message}`);
      }
    });
  }

  $('btnUntripQuota').addEventListener('click', async () => {
    try {
      const res = await apiJson('/api/quota/trip', {
        method: 'POST',
        body: JSON.stringify({ tripped: false }),
      });
      renderQuota(res.quota);
      showToast('已解除熔断，恢复API转发');
    } catch (err) {
      showToast(`操作失败：${err.message}`);
    }
  });

  $('btnResetQuota').addEventListener('click', async () => {
    try {
      const res = await apiJson('/api/quota/reset', {
        method: 'POST',
        body: JSON.stringify({ untrip: true }),
      });
      renderQuota(res.quota);
      showToast('已重置本地Token统计并解除熔断');
    } catch (err) {
      showToast(`重置失败：${err.message}`);
    }
  });

  $('btnTripQuota').addEventListener('click', async () => {
    try {
      const res = await apiJson('/api/quota/trip', {
        method: 'POST',
        body: JSON.stringify({ tripped: true, reason: '控制台手动触发熔断' }),
      });
      renderQuota(res.quota);
      showToast('已手动触发熔断拦截');
    } catch (err) {
      showToast(`操作失败：${err.message}`);
    }
  });

  bindBurnerEvents();
}

const BURNER_PRESET_MODELS = new Set([
  'GLM-5.3',
  'DeepSeek-V4.1-Flash',
  'GLM-5.3-Flash',
  'Qwen3.8-Flash',
]);

function refreshBurnerKeyOptions(pool) {
  const sel = $('burnerTargetKey');
  if (!sel || !pool) return;
  const prevValue = sel.value;
  sel.innerHTML = '';

  const autoOpt = document.createElement('option');
  autoOpt.value = '';
  autoOpt.textContent = '自动按中转池调度';
  sel.appendChild(autoOpt);

  if (Array.isArray(pool.keys)) {
    for (const k of pool.keys) {
      const opt = document.createElement('option');
      opt.value = k.id;
      let suffix = '';
      if (!k.enabled) suffix = ' [已禁用]';
      else if (k.status === 'cooldown') suffix = ` [冷却${k.cooldownRemainingSec || 0}s]`;
      else if (k.status === 'invalid') suffix = ' [失效]';
      opt.textContent = `${k.name || k.id} (${k.apiKeyMasked || 'sk-...'} )${suffix}`.replace(' )', ')');
      sel.appendChild(opt);
    }
  }

  if (pool.legacyKeyConfigured) {
    const legOpt = document.createElement('option');
    legOpt.value = '__legacy__';
    legOpt.textContent = '默认Key(.env)';
    sel.appendChild(legOpt);
  }

  const stillExists = Array.from(sel.options).some((o) => o.value === prevValue);
  if (stillExists) {
    sel.value = prevValue;
  }
}

function getSelectedBurnerModel() {
  const sel = $('burnerModel');
  const custom = $('burnerCustomModel');
  if (!sel) return 'GLM-5.3';
  if (sel.value === '__custom__') {
    return (custom?.value || '').trim();
  }
  return sel.value;
}

function setSelectedBurnerModel(modelName) {
  const sel = $('burnerModel');
  const custom = $('burnerCustomModel');
  if (!sel) return;
  const m = (modelName || 'GLM-5.3').trim();
  if (BURNER_PRESET_MODELS.has(m)) {
    sel.value = m;
    if (custom) custom.classList.add('hidden');
  } else {
    sel.value = '__custom__';
    if (custom) {
      custom.value = m;
      custom.classList.remove('hidden');
    }
  }
}

function collectBurnerPayload() {
  return {
    targetKeyId: $('burnerTargetKey')?.value || '',
    model: getSelectedBurnerModel(),
    targetTokens: Number($('burnerTargetTokens')?.value || 0),
    chunkTokens: Number($('burnerChunkTokens')?.value || 30000),
    maxOutputTokens: Number($('burnerMaxOutputTokens')?.value || 1),
    concurrency: Number($('burnerConcurrency')?.value || 1),
    delayMs: Number($('burnerDelayMs')?.value || 0),
    scheduleMinutes: Number($('burnerScheduleMinutes')?.value || 0),
    antiCacheNonce: Boolean($('burnerAntiCacheNonce')?.checked),
    stopOnQuotaTripped: Boolean($('burnerStopOnQuota')?.checked),
  };
}

function syncBurnerStartButton(isRunning = lastBurnerRunning) {
  const btn = $('btnBurnerStart');
  if (!btn) return;
  const accepted = Boolean($('burnerDisclaimerAccept')?.checked);
  btn.disabled = Boolean(isRunning) || !accepted;
}

function renderBurner(burner) {
  if (!burner) return;
  const cfg = burner.config || {};
  const rt = burner.runtime || {};

  const badge = $('burnerStatusBadge');
  if (badge) {
    if (rt.running) {
      setPill(badge, 'pill-warn', '消耗中');
    } else if (rt.status === 'completed') {
      setPill(badge, 'pill-ok', '已完成');
    } else if (rt.status === 'error') {
      setPill(badge, 'pill-err', '异常停止');
    } else if (rt.status === 'stopped') {
      setPill(badge, 'pill-muted', '已停止');
    } else {
      setPill(badge, 'pill-muted', '空闲');
    }
  }

  if ($('burnerMessageBanner')) {
    $('burnerMessageBanner').textContent = rt.lastMessage || '尚未启动消耗任务';
  }

  const burned = Number(rt.runBurnedTokens || 0);
  const target = Number(rt.runTargetTokens || 0);
  if ($('burnerRunProgress')) {
    $('burnerRunProgress').textContent = `${burned.toLocaleString()} / ${target.toLocaleString()}`;
  }
  if ($('burnerRunMeta')) {
    $('burnerRunMeta').textContent = `模型：${rt.runModel || '-'} · 定向Key：${rt.runTargetKeyName || '-'} · 成功${rt.runRequests || 0}/失败${rt.runErrors || 0}`;
  }
  if ($('burnerCurrentTps')) {
    $('burnerCurrentTps').textContent = `${Number(rt.currentTps || 0).toLocaleString()} tok/s`;
  }
  if ($('burnerRatioHint')) {
    const ratio = Number(rt.charsPerToken || 4).toFixed(2);
    $('burnerRatioHint').textContent = `校准比例：${ratio} char/tok`;
  }
  if ($('burnerDailyTotal')) {
    $('burnerDailyTotal').textContent = `${Number(rt.dailyBurnedTokens || 0).toLocaleString()} / ${Number(rt.totalBurnedTokens || 0).toLocaleString()}`;
  }
  if ($('burnerTotalRunsHint')) {
    $('burnerTotalRunsHint').textContent = `累计运行：${Number(rt.totalRuns || 0)}次`;
  }

  const pct = target > 0 ? Math.min(100, Math.round((burned / target) * 100)) : 0;
  if ($('burnerProgressFill')) {
    $('burnerProgressFill').style.width = `${pct}%`;
  }
  if ($('burnerProgressPct')) {
    $('burnerProgressPct').textContent = `${pct}%`;
  }

  syncBurnerStartButton(Boolean(rt.running));
  if ($('btnBurnerStop')) $('btnBurnerStop').disabled = !rt.running;

  if (!rt.running && burned > 0) {
    lastCompletedBurnerRuntime = { ...rt };
  }
  if ($('btnBurnerAward')) {
    $('btnBurnerAward').disabled = !lastCompletedBurnerRuntime;
  }
  const justFinishedThisRun = lastBurnerRunning === true || (Boolean(rt.runId) && rt.runId === pendingAwardRunId);
  if (
    !rt.running &&
    rt.status === 'completed' &&
    burned > 0 &&
    rt.runId &&
    rt.runId !== lastAwardedRunId &&
    justFinishedThisRun
  ) {
    lastAwardedRunId = rt.runId;
    if (pendingAwardRunId === rt.runId) pendingAwardRunId = '';
    openBurnerAward(rt);
  } else if (
    !rt.running &&
    rt.status === 'error' &&
    rt.runId &&
    rt.runId !== lastErrorToastRunId &&
    justFinishedThisRun
  ) {
    lastErrorToastRunId = rt.runId;
    if (pendingAwardRunId === rt.runId) pendingAwardRunId = '';
    showToast(rt.lastMessage || '消耗任务执行失败');
  }
  lastBurnerRunning = Boolean(rt.running);

  const form = $('burnerForm');
  const editing = form && form.contains(document.activeElement);
  if (!dirtyBurnerForm && !editing) {
    if (latestPoolState) refreshBurnerKeyOptions(latestPoolState);
    const keySel = $('burnerTargetKey');
    if (keySel && Array.from(keySel.options).some((o) => o.value === (cfg.targetKeyId || ''))) {
      keySel.value = cfg.targetKeyId || '';
    }
    setSelectedBurnerModel(cfg.model || 'GLM-5.3');
    if ($('burnerTargetTokens')) $('burnerTargetTokens').value = cfg.targetTokens ?? 100000;
    if ($('burnerChunkTokens')) $('burnerChunkTokens').value = cfg.chunkTokens ?? 30000;
    if ($('burnerMaxOutputTokens')) $('burnerMaxOutputTokens').value = cfg.maxOutputTokens ?? 1;
    if ($('burnerConcurrency')) $('burnerConcurrency').value = cfg.concurrency ?? 1;
    if ($('burnerDelayMs')) $('burnerDelayMs').value = cfg.delayMs ?? 200;
    if ($('burnerScheduleMinutes')) $('burnerScheduleMinutes').value = cfg.scheduleMinutes ?? 0;
    if ($('burnerAntiCacheNonce')) $('burnerAntiCacheNonce').checked = cfg.antiCacheNonce !== false;
    if ($('burnerStopOnQuota')) $('burnerStopOnQuota').checked = cfg.stopOnQuotaTripped !== false;
  }
}

function bindBurnerEvents() {
  const form = $('burnerForm');
  if (!form) return;

  form.addEventListener('input', () => {
    dirtyBurnerForm = true;
  });
  form.addEventListener('change', () => {
    dirtyBurnerForm = true;
  });

  if ($('burnerModel')) {
    $('burnerModel').addEventListener('change', () => {
      const custom = $('burnerCustomModel');
      if (!custom) return;
      if ($('burnerModel').value === '__custom__') {
        custom.classList.remove('hidden');
        custom.focus();
      } else {
        custom.classList.add('hidden');
      }
    });
  }

  if ($('btnBurnerPresetGlm')) {
    $('btnBurnerPresetGlm').addEventListener('click', () => {
      setSelectedBurnerModel('GLM-5.3');
      $('burnerChunkTokens').value = 30000;
      $('burnerMaxOutputTokens').value = 1;
      $('burnerConcurrency').value = 1;
      dirtyBurnerForm = true;
      showToast('已切换为GLM-5.3预设');
    });
  }

  if ($('btnBurnerPresetDs')) {
    $('btnBurnerPresetDs').addEventListener('click', () => {
      setSelectedBurnerModel('DeepSeek-V4.1-Flash');
      $('burnerChunkTokens').value = 48000;
      $('burnerMaxOutputTokens').value = 1;
      $('burnerConcurrency').value = 2;
      dirtyBurnerForm = true;
      showToast('已切换为DeepSeek预设');
    });
  }

  document.querySelectorAll('.burner-add-tok').forEach((btn) => {
    btn.addEventListener('click', () => {
      const amount = Number(btn.dataset.tokens || 0);
      if (amount > 0 && $('burnerTargetTokens')) {
        $('burnerTargetTokens').value = amount;
        dirtyBurnerForm = true;
      }
    });
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const payload = collectBurnerPayload();
      const res = await apiJson('/api/burner/config', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      dirtyBurnerForm = false;
      renderBurner(res.burner);
      showToast('消耗装置配置已保存');
    } catch (err) {
      showToast(`保存失败：${err.message}`);
    }
  });

  if ($('burnerDisclaimerAccept')) {
    $('burnerDisclaimerAccept').addEventListener('change', () => {
      syncBurnerStartButton(lastBurnerRunning);
    });
  }
  syncBurnerStartButton(false);

  $('btnBurnerStart').addEventListener('click', async () => {
    if (!$('burnerDisclaimerAccept')?.checked) {
      showToast('请先阅读并勾选同意免责声明');
      return;
    }
    try {
      const payload = collectBurnerPayload();
      const res = await apiJson('/api/burner/start', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      dirtyBurnerForm = false;
      pendingAwardRunId = res.burner?.runtime?.runId || '';
      renderBurner(res.burner);
      showToast(`已启动消耗任务：${payload.model}（目标${Number(payload.targetTokens).toLocaleString()} Token）`);
    } catch (err) {
      showToast(`启动失败：${err.message}`);
    }
  });

  $('btnBurnerStop').addEventListener('click', async () => {
    try {
      const res = await apiJson('/api/burner/stop', {
        method: 'POST',
        body: JSON.stringify({ reason: '控制台手动停止' }),
      });
      renderBurner(res.burner);
      showToast('已发送紧急停止指令');
    } catch (err) {
      showToast(`停止失败：${err.message}`);
    }
  });

  $('btnBurnerReset').addEventListener('click', async () => {
    try {
      const res = await apiJson('/api/burner/reset', {
        method: 'POST',
        body: '{}',
      });
      renderBurner(res.burner);
      showToast('已重置消耗统计');
    } catch (err) {
      showToast(`重置失败：${err.message}`);
    }
  });

  if ($('btnBurnerAward')) {
    $('btnBurnerAward').addEventListener('click', () => {
      if (lastCompletedBurnerRuntime) {
        openBurnerAward(lastCompletedBurnerRuntime);
      }
    });
  }

  const modal = $('burnerAwardModal');
  if (modal) {
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeBurnerAward();
    });
  }
  if ($('btnAwardClose')) {
    $('btnAwardClose').addEventListener('click', closeBurnerAward);
  }
  if ($('btnAwardCopy')) {
    $('btnAwardCopy').addEventListener('click', async () => {
      const rt = lastCompletedBurnerRuntime || {};
      const tokens = Number(rt.runBurnedTokens || 0).toLocaleString();
      const model = rt.runModel || '-';
      const key = rt.runTargetKeyName || '自动按中转池调度';
      const tps = Number(rt.currentTps || 0).toLocaleString();
      const time = rt.runFinishedAt || new Date().toLocaleString();
      const text = `恭喜！您已浪费 ${tokens} token！（模型：${model}，定向Key：${key}，平均速率：${tps} tok/s，时间：${time}）`;
      try {
        await navigator.clipboard.writeText(text);
        showToast('证书已复制到剪贴板');
      } catch {
        showToast('复制失败，请手动选中复制');
      }
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && $('burnerAwardModal') && !$('burnerAwardModal').classList.contains('hidden')) {
      closeBurnerAward();
    }
  });
}

function openBurnerAward(rt) {
  const modal = $('burnerAwardModal');
  if (!modal || !rt) return;
  if ($('awardTokensVal')) $('awardTokensVal').textContent = Number(rt.runBurnedTokens || 0).toLocaleString();
  if ($('awardModel')) $('awardModel').textContent = rt.runModel || '-';
  if ($('awardKey')) $('awardKey').textContent = rt.runTargetKeyName || '自动按中转池调度';
  if ($('awardTps')) $('awardTps').textContent = `${Number(rt.currentTps || 0).toLocaleString()} tok/s`;
  if ($('awardReqs')) $('awardReqs').textContent = `${Number(rt.runRequests || 0)}次`;
  if ($('awardTime')) $('awardTime').textContent = rt.runFinishedAt || new Date().toLocaleString();
  modal.classList.remove('hidden');
}

function closeBurnerAward() {
  const modal = $('burnerAwardModal');
  if (modal) modal.classList.add('hidden');
}

function connectEvents() {
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  const es = new EventSource('/api/events');
  eventSource = es;
  es.addEventListener('status', (e) => {
    try {
      renderStatus(JSON.parse(e.data));
    } catch {
      // ignore
    }
  });
  es.addEventListener('log', (e) => {
    try {
      prependLog(JSON.parse(e.data));
    } catch {
      // ignore
    }
  });
  es.onerror = async () => {
    try {
      const r = await fetch('/api/auth/check');
      const j = await r.json().catch(() => ({}));
      if (!j.authenticated) {
        showAuthOverlay('管理员登录已失效，请重新输入管理 Token');
      }
    } catch {
      // ignore transient network error
    }
  };
}

function bindAuthForm() {
  const form = $('adminAuthForm');
  if (!form) return;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const token = $('adminTokenInput').value.trim();
    if (!token) return;
    try {
      await apiJson('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ token }),
      });
      $('adminTokenInput').value = '';
      hideAuthOverlay();
      await refreshAll();
      connectEvents();
      showToast('验证成功，已进入控制台');
    } catch (err) {
      showAuthOverlay(err.message || '管理 Token 无效');
    }
  });
}

async function bootstrap() {
  const params = new URLSearchParams(window.location.search);
  const authError = params.get('auth_error') === '1';
  if (authError) {
    params.delete('auth_error');
    const qs = params.toString();
    window.history.replaceState({}, '', `${window.location.pathname}${qs ? `?${qs}` : ''}`);
  }

  try {
    const res = await fetch('/api/auth/check');
    const data = await res.json().catch(() => ({}));
    if (data.authenticated) {
      hideAuthOverlay();
      await refreshAll();
      connectEvents();
      return;
    }
  } catch {
    // fall through to show auth overlay
  }
  showAuthOverlay(authError ? '登录链接中的管理 Token 无效，请重新输入' : '');
}

bindEvents();
bindAuthForm();
bootstrap();
