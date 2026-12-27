import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseCookieString,
  serializeCookieMap,
  mergeSetCookieHeaders,
  extractCookiesForHost,
  detectInstalledBrowser,
  formatDisconnectReason,
  isStaticAssetPath,
  extractBalanceEndpointFromUrl,
  looksLikeQuotaEndpoint,
  pickQuotaPathFromOpenApi,
} from '../plugins/webvpn-session.mjs';

// 1. parseCookieString & serializeCookieMap
{
  const m1 = parseCookieString('Cookie: wengine_vpn_ticketwebvpn_hfut_edu_cn=abc123; show_vpn=0;');
  assert.equal(m1.get('wengine_vpn_ticketwebvpn_hfut_edu_cn'), 'abc123');
  assert.equal(m1.get('show_vpn'), '0');
  assert.equal(serializeCookieMap(m1), 'wengine_vpn_ticketwebvpn_hfut_edu_cn=abc123; show_vpn=0');

  const m2 = parseCookieString('bare_ticket_value_999');
  assert.equal(m2.get('wengine_vpn_ticketwebvpn_hfut_edu_cn'), 'bare_ticket_value_999');

  const m3 = parseCookieString('');
  assert.equal(m3.size, 0);
  console.log('[PASS] 1. parseCookieString & serializeCookieMap');
}

// 2. mergeSetCookieHeaders (add, rotate, delete via Max-Age=0 & past Expires, no-op)
{
  const initial = 'wengine_vpn_ticketwebvpn_hfut_edu_cn=old_tok; keep=1; drop1=x; drop2=y';
  const noop = mergeSetCookieHeaders(initial, [
    'wengine_vpn_ticketwebvpn_hfut_edu_cn=old_tok; Path=/; HttpOnly',
  ]);
  assert.equal(noop.changed, false);
  assert.deepEqual(noop.updatedNames, []);

  const updated = mergeSetCookieHeaders(initial, [
    'wengine_vpn_ticketwebvpn_hfut_edu_cn=new_tok; Path=/; HttpOnly',
    'extra=hello; Path=/',
    'drop1=gone; Max-Age=0; Path=/',
    'drop2=old; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/',
  ]);
  assert.equal(updated.changed, true);
  assert.deepEqual(
    updated.updatedNames.sort(),
    ['drop1', 'drop2', 'extra', 'wengine_vpn_ticketwebvpn_hfut_edu_cn']
  );
  const parsed = parseCookieString(updated.cookie);
  assert.equal(parsed.get('wengine_vpn_ticketwebvpn_hfut_edu_cn'), 'new_tok');
  assert.equal(parsed.get('keep'), '1');
  assert.equal(parsed.get('extra'), 'hello');
  assert.equal(parsed.has('drop1'), false);
  assert.equal(parsed.has('drop2'), false);
  console.log('[PASS] 2. mergeSetCookieHeaders add/rotate/delete/no-op');
}

// 3. extractCookiesForHost (exact, wildcard subdomain, expired, unrelated, priority)
{
  const nowSec = Math.floor(Date.now() / 1000);
  const cdpCookies = [
    { name: 'wengine_vpn_ticketwebvpn_hfut_edu_cn', value: 'exact_val', domain: 'webvpn.hfut.edu.cn', expires: nowSec + 3600 },
    { name: 'wengine_vpn_ticketwebvpn_hfut_edu_cn', value: 'wild_val', domain: '.hfut.edu.cn', expires: nowSec + 3600 },
    { name: 'sub_cookie', value: 'ok', domain: '.hfut.edu.cn', expires: -1 },
    { name: 'expired_cookie', value: 'dead', domain: 'webvpn.hfut.edu.cn', expires: nowSec - 10 },
    { name: 'other_site', value: 'nope', domain: 'example.com', expires: nowSec + 3600 },
  ];
  const str = extractCookiesForHost(cdpCookies, 'webvpn.hfut.edu.cn');
  const m = parseCookieString(str);
  assert.equal(m.get('wengine_vpn_ticketwebvpn_hfut_edu_cn'), 'exact_val');
  assert.equal(m.get('sub_cookie'), 'ok');
  assert.equal(m.has('expired_cookie'), false);
  assert.equal(m.has('other_site'), false);
  console.log('[PASS] 3. extractCookiesForHost domain matching & expiry filtering');
}

// 4. formatDisconnectReason
{
  assert.equal(formatDisconnectReason({ err: Object.assign(new Error('t'), { code: 'ETIMEDOUT' }) }).code, 'network_timeout');
  assert.equal(formatDisconnectReason({ err: Object.assign(new Error('r'), { code: 'ECONNRESET' }) }).code, 'connection_reset');
  assert.equal(formatDisconnectReason({ status: 302, location: 'https://webvpn.hfut.edu.cn/login' }).status, 'expired');
  assert.equal(formatDisconnectReason({ status: 302, location: 'https://webvpn.hfut.edu.cn/login' }).code, 'session_redirect_login');
  assert.equal(formatDisconnectReason({ status: 200, contentType: 'text/html', preview: '<form action="/cas/login">' }).status, 'expired');
  assert.equal(formatDisconnectReason({ status: 200, contentType: 'text/html', preview: '<html>ok</html>' }).status, 'online');
  assert.equal(formatDisconnectReason({ status: 503 }).status, 'error');
  console.log('[PASS] 4. formatDisconnectReason classification');
}

// 5. detectInstalledBrowser override handling
{
  const tmpFile = path.join(os.tmpdir(), `mock-browser-${Date.now()}.mjs`);
  fs.writeFileSync(tmpFile, '// mock\n', 'utf8');
  try {
    const hit = detectInstalledBrowser(tmpFile);
    assert.equal(hit.found, true);
    assert.equal(hit.path, tmpFile);
    const miss = detectInstalledBrowser(path.join(os.tmpdir(), 'non-existent-browser-xyz.exe'));
    assert.equal(miss.found, false);
  } finally {
    fs.unlinkSync(tmpFile);
  }
  console.log('[PASS] 5. detectInstalledBrowser override detection');
}

// 6. isStaticAssetPath, extractBalanceEndpointFromUrl, looksLikeQuotaEndpoint
{
  assert.equal(isStaticAssetPath('/static/AlibabaPuHuiTi-3-85-Bold.541b720d.woff2'), true);
  assert.equal(isStaticAssetPath('/assets/app.js'), true);
  assert.equal(isStaticAssetPath('/favicon.ico'), true);
  assert.equal(isStaticAssetPath('/'), true);
  assert.equal(isStaticAssetPath('/api/user/quota'), false);

  assert.equal(
    extractBalanceEndpointFromUrl(
      'https://webvpn.hfut.edu.cn/http/77726476706e69737468656265737421a1a013d2746126022a5bc7fec802/api/user/quota?detail=1'
    ),
    '/api/user/quota?detail=1'
  );
  assert.equal(
    extractBalanceEndpointFromUrl(
      'https://webvpn.hfut.edu.cn/http/77726476706e69737468656265737421a1a013d2746126022a5bc7fec802/static/AlibabaPuHuiTi-3-85-Bold.541b720d.woff2'
    ),
    ''
  );
  assert.equal(extractBalanceEndpointFromUrl('https://webvpn.hfut.edu.cn/'), '');

  assert.equal(
    looksLikeQuotaEndpoint('/api/user/info', '{"user_id":478,"quotas":[],"total_cost":0,"updated_at":null,"enforced":false}'),
    true
  );
  assert.equal(
    looksLikeQuotaEndpoint('/api/user/quota', '{"ok":true}'),
    true
  );
  assert.equal(
    looksLikeQuotaEndpoint('/static/font.woff2', '{"quota":100}'),
    false
  );
  assert.equal(
    looksLikeQuotaEndpoint('/api/ping', '{"pong":true}'),
    false
  );
  assert.equal(
    pickQuotaPathFromOpenApi({
      paths: {
        '/v2/billing/quotas/{user_id}': { get: {} },
        '/v2/billing/me': { get: {} },
      },
    }),
    '/v2/billing/me'
  );
  assert.equal(
    pickQuotaPathFromOpenApi({
      paths: {
        '/v2/billing/quotas/{user_id}': { get: {} },
      },
    }),
    ''
  );
  console.log('[PASS] 6. Static asset filter & quota URL extraction/detection');
}

console.log('ALL WEBVPN UNIT TESTS PASSED (6/6)');
