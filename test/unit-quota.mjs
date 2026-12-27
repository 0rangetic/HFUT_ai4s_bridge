import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createQuotaGuard,
  estimateRequestTokens,
  estimateTextTokens,
  extractBalanceFromJson,
} from '../plugins/quota-guard.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfut-unit-quota-'));

try {
  // 1. estimateTextTokens & estimateRequestTokens
  {
    assert.equal(estimateTextTokens(''), 0);
    const zh = estimateTextTokens('你好世界测试一下');
    const en = estimateTextTokens('hello world test prompt');
    const code = estimateTextTokens('function add(a, b) { return a + b; }');
    assert.ok(zh >= 6 && zh <= 12, `Unexpected zh estimate: ${zh}`);
    assert.ok(en >= 4 && en <= 10, `Unexpected en estimate: ${en}`);
    assert.ok(code >= 6 && code <= 15, `Unexpected code estimate: ${code}`);

    const withMax = estimateRequestTokens(
      { model: 'Qwen3.8-Flash', messages: [{ role: 'user', content: 'hi' }], max_tokens: 40 },
      100,
      512
    );
    assert.equal(withMax.hasExplicitMaxTokens, true);
    assert.equal(withMax.outputReserve, 40);
    assert.equal(withMax.estimatedTokens, withMax.promptTokens + 40);

    const withOutputCap = estimateRequestTokens(
      { model: 'DeepSeek-V4.1-Flash', input: [{ type: 'message', content: [{ type: 'input_text', text: 'hello' }] }], max_output_tokens: 64 },
      120,
      512
    );
    assert.equal(withOutputCap.hasExplicitMaxTokens, true);
    assert.equal(withOutputCap.outputReserve, 64);

    const withoutMax = estimateRequestTokens(
      { model: 'GLM-5.3', system: 'You are helpful', messages: [{ role: 'user', content: '你好' }] },
      100,
      512
    );
    assert.equal(withoutMax.hasExplicitMaxTokens, false);
    assert.equal(withoutMax.outputReserve, 512);
    assert.equal(withoutMax.estimatedTokens, withoutMax.promptTokens + 512);
    console.log('[PASS] 1. estimateTextTokens & estimateRequestTokens');
  }

  // 2. Concurrent explicit max_tokens reservations stop at exact cap (maxDailyTokens)
  {
    const quotaFile = path.join(tmpDir, 'daily.json');
    const guard = createQuotaGuard({ filePath: quotaFile });
    guard.updateConfig({ enabled: true, maxDailyTokens: 100, maxTotalTokens: 0 });

    const r1 = guard.reserveBeforeRequest({ promptTokens: 5, outputReserve: 35, estimatedTokens: 40, hasExplicitMaxTokens: true });
    const r2 = guard.reserveBeforeRequest({ promptTokens: 5, outputReserve: 35, estimatedTokens: 40, hasExplicitMaxTokens: true });
    const r3 = guard.reserveBeforeRequest({ promptTokens: 5, outputReserve: 35, estimatedTokens: 40, hasExplicitMaxTokens: true });
    assert.equal(r1.allowed, true);
    assert.equal(r2.allowed, true);
    assert.equal(r3.allowed, false);

    const pub = guard.getPublicState();
    assert.equal(pub.runtime.reservedTokens, 80);
    assert.equal(pub.runtime.inFlightCount, 2);

    // Transient reservation fields must NOT be persisted to disk
    const persisted = JSON.parse(fs.readFileSync(quotaFile, 'utf8'));
    assert.equal(persisted.runtime.reservedTokens, undefined);
    assert.equal(persisted.runtime.inFlightCount, undefined);

    // releaseReservation restores budget and is idempotent
    assert.equal(guard.releaseReservation(r1.reservationId), true);
    assert.equal(guard.releaseReservation(r1.reservationId), false);
    assert.equal(guard.getPublicState().runtime.reservedTokens, 40);
    assert.equal(guard.getPublicState().runtime.inFlightCount, 1);

    const r4 = guard.reserveBeforeRequest({ promptTokens: 5, outputReserve: 35, estimatedTokens: 40, hasExplicitMaxTokens: true });
    assert.equal(r4.allowed, true);
    assert.equal(guard.getPublicState().runtime.reservedTokens, 80);

    guard.releaseReservation(r2.reservationId);
    guard.releaseReservation(r4.reservationId);
    assert.equal(guard.getPublicState().runtime.reservedTokens, 0);
    assert.equal(guard.getPublicState().runtime.inFlightCount, 0);
    console.log('[PASS] 2. Explicit max_tokens reservations, non-persistence & idempotent release');
  }

  // 3. Omitted max_tokens on small budget allows 1 serial request and rejects concurrent 2nd+
  {
    const quotaFile = path.join(tmpDir, 'serial.json');
    const guard = createQuotaGuard({ filePath: quotaFile });
    guard.updateConfig({ enabled: true, maxDailyTokens: 50, maxTotalTokens: 0, defaultReserveTokens: 512 });

    const r1 = guard.reserveBeforeRequest({ promptTokens: 5, outputReserve: 512, estimatedTokens: 517, hasExplicitMaxTokens: false });
    const r2 = guard.reserveBeforeRequest({ promptTokens: 5, outputReserve: 512, estimatedTokens: 517, hasExplicitMaxTokens: false });
    assert.equal(r1.allowed, true);
    assert.equal(r1.reservedTokens, 50);
    assert.equal(r2.allowed, false);

    guard.releaseReservation(r1.reservationId);

    // Prompt larger than remaining budget is rejected immediately
    const tooBig = guard.reserveBeforeRequest({ promptTokens: 60, outputReserve: 512, estimatedTokens: 572, hasExplicitMaxTokens: false });
    assert.equal(tooBig.allowed, false);
    assert.equal(guard.getPublicState().runtime.reservedTokens, 0);
    console.log('[PASS] 3. Omitted max_tokens small-budget serial gating & oversized prompt rejection');
  }

  // 4. maxTotalTokens reservation cap & settleReservation idempotency + trip trigger
  {
    const quotaFile = path.join(tmpDir, 'total.json');
    const guard = createQuotaGuard({ filePath: quotaFile });
    guard.updateConfig({ enabled: true, maxDailyTokens: 0, maxTotalTokens: 70 });

    const r1 = guard.reserveBeforeRequest({ promptTokens: 10, outputReserve: 30, estimatedTokens: 40, hasExplicitMaxTokens: true });
    const r2 = guard.reserveBeforeRequest({ promptTokens: 10, outputReserve: 30, estimatedTokens: 40, hasExplicitMaxTokens: true });
    assert.equal(r1.allowed, true);
    assert.equal(r2.allowed, false);

    // settleReservation releases reservation, records actual usage, and double settle is a no-op
    assert.equal(guard.settleReservation(r1.reservationId, { inputTokens: 10, outputTokens: 25, totalTokens: 35, keyId: 'k1', keyName: 'K1' }), true);
    assert.equal(guard.settleReservation(r1.reservationId, { inputTokens: 10, outputTokens: 25, totalTokens: 35, keyId: 'k1', keyName: 'K1' }), false);

    const after1 = guard.getPublicState();
    assert.equal(after1.runtime.reservedTokens, 0);
    assert.equal(after1.runtime.inFlightCount, 0);
    assert.equal(after1.runtime.totalTokens, 35);
    assert.equal(after1.runtime.dailyTokens, 35);
    assert.equal(after1.runtime.tripped, false);

    // Next request consumes 35 more -> total 70 >= 70 triggers trip
    const r3 = guard.reserveBeforeRequest({ promptTokens: 10, outputReserve: 25, estimatedTokens: 35, hasExplicitMaxTokens: true });
    assert.equal(r3.allowed, true);
    guard.settleReservation(r3.reservationId, { inputTokens: 10, outputTokens: 25, totalTokens: 35, keyId: 'k1', keyName: 'K1' });
    const after2 = guard.getPublicState();
    assert.equal(after2.runtime.totalTokens, 70);
    assert.equal(after2.runtime.tripped, true);
    assert.equal(guard.reserveBeforeRequest({ promptTokens: 1, outputReserve: 1, estimatedTokens: 2, hasExplicitMaxTokens: true }).allowed, false);
    console.log('[PASS] 4. maxTotalTokens cap, idempotent settleReservation & trip trigger');
  }

  // 5. Disabled quota guard does not reserve
  {
    const quotaFile = path.join(tmpDir, 'disabled.json');
    const guard = createQuotaGuard({ filePath: quotaFile });
    const r = guard.reserveBeforeRequest({ promptTokens: 1000, outputReserve: 1000, estimatedTokens: 2000, hasExplicitMaxTokens: true });
    assert.equal(r.allowed, true);
    assert.equal(r.reservationId, null);
    assert.equal(guard.getPublicState().runtime.reservedTokens, 0);
    assert.equal(guard.getPublicState().runtime.inFlightCount, 0);
    console.log('[PASS] 5. Disabled quota guard bypasses reservation');
  }

  // 6. extractBalanceFromJson handles HFUT AI4S /v2/billing/me (0 cash balance + daily_token_limit/used)
  {
    const a = extractBalanceFromJson({
      unlimited: false,
      balance: '0E-8',
      daily_token_limit: 100000000,
      daily_token_used: 2662712,
      monthly_token_limit: null,
      monthly_token_used: 8299575,
    });
    assert.deepEqual(a, {
      ok: true,
      value: 97337288,
      path: 'daily_token_limit - daily_token_used',
    });

    const b = extractBalanceFromJson({
      balance: 25.5,
      daily_token_limit: 100000000,
      daily_token_used: 2662712,
    });
    assert.deepEqual(b, { ok: true, value: 25.5, path: 'balance' });

    const c = extractBalanceFromJson(
      { balance: '0E-8', daily_token_limit: 100000000, daily_token_used: 2662712 },
      'balance'
    );
    assert.deepEqual(c, { ok: true, value: 0, path: 'balance' });
    console.log('[PASS] 6. extractBalanceFromJson HFUT AI4S token quota fallback');
  }

  console.log('ALL QUOTA UNIT TESTS PASSED (6/6)');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
