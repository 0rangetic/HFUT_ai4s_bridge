import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildBurnPrompt,
  calibrateCharsPerToken,
  computeNextChunkTokens,
  createTokenBurner,
} from '../plugins/token-burner.mjs';

function makeTempFile(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfut-burner-test-'));
  return { dir, filePath: path.join(dir, name) };
}

async function runTests() {
  // 1. 纯函数：Prompt生成、校准与分片计算
  {
    const p1 = buildBurnPrompt(100, { charsPerToken: 4, useNonce: true, nonce: 'abc123' });
    assert.ok(p1.startsWith('[burn:abc123] '), '应包含随机盐前缀');
    assert.ok(p1.endsWith('Reply with OK.'), '应以简短指令结尾');
    assert.ok(Math.abs(p1.length - 400) <= 2, `期望长度约400，实际${p1.length}`);

    const ratio = calibrateCharsPerToken(4.0, 4000, 1600);
    assert.ok(ratio < 4.0 && ratio > 2.0, `比例应向2.5收敛，实际${ratio}`);

    assert.equal(computeNextChunkTokens(5000, 2000, 1), 2000);
    assert.equal(computeNextChunkTokens(1200, 2000, 1), 1199);
    assert.equal(computeNextChunkTokens(1, 2000, 1), 16);
    assert.equal(computeNextChunkTokens(0, 2000, 1), 0);
  }

  // 2. 分片达标停止 + 临时覆写模型/目标Token/定向Key + 持久化
  {
    const { dir, filePath } = makeTempFile('.burner.json');
    const calls = [];
    const burner = createTokenBurner({
      filePath,
      getBridgeBaseUrl: () => 'http://127.0.0.1:18433',
      resolveTargetKey: (id) =>
        id === 'k_target' ? { ok: true, id, name: '定向测试Key' } : { ok: false, error: 'Key不存在' },
      sendRequest: async ({ model, targetKeyId, prompt, maxOutputTokens }) => {
        calls.push({ model, targetKeyId, promptLen: prompt.length, maxOutputTokens });
        const fakePromptTokens = Math.max(100, Math.round(prompt.length / 2.5));
        return {
          status: 200,
          text: '{}',
          json: {
            usage: {
              prompt_tokens: fakePromptTokens,
              completion_tokens: 1,
              total_tokens: fakePromptTokens + 1,
            },
          },
        };
      },
    });

    const bad = await burner.startRun({ targetKeyId: 'k_missing', targetTokens: 5000 });
    assert.equal(bad.ok, false, '不存在的定向Key应被拒绝');

    const startRes = await burner.startRun({
      model: 'DeepSeek-V4.1-Flash',
      targetKeyId: 'k_target',
      targetTokens: 5000,
      chunkTokens: 2000,
      maxOutputTokens: 1,
      concurrency: 1,
      delayMs: 0,
    });
    assert.equal(startRes.ok, true);
    await burner.waitForIdle();

    const state = burner.getPublicState();
    assert.equal(state.runtime.running, false);
    assert.equal(state.runtime.status, 'completed');
    assert.equal(state.runtime.runModel, 'DeepSeek-V4.1-Flash');
    assert.equal(state.runtime.runTargetKeyId, 'k_target');
    assert.equal(state.runtime.runTargetKeyName, '定向测试Key');
    assert.ok(state.runtime.runBurnedTokens >= 5000, `应达标5000，实际${state.runtime.runBurnedTokens}`);
    assert.ok(state.runtime.charsPerToken < 3.5, '应根据usage自动校准charsPerToken');
    assert.ok(calls.length >= 2, '应按chunk拆分多次请求');
    assert.ok(calls.every((c) => c.targetKeyId === 'k_target' && c.model === 'DeepSeek-V4.1-Flash'));
    assert.ok(fs.existsSync(filePath), '应持久化状态到.burner.json');

    // 重新加载持久化状态
    const reloaded = createTokenBurner({ filePath });
    assert.equal(reloaded.getPublicState().runtime.totalBurnedTokens, state.runtime.totalBurnedTokens);
    assert.equal(reloaded.getPublicState().config.targetKeyId, 'k_target');
    assert.equal(reloaded.getPublicState().config.model, 'DeepSeek-V4.1-Flash');

    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 3. 遇到HTTP 429熔断自动停止
  {
    const { dir, filePath } = makeTempFile('.burner.json');
    let count = 0;
    const burner = createTokenBurner({
      filePath,
      sendRequest: async () => {
        count += 1;
        return {
          status: 429,
          text: JSON.stringify({ error: { message: '已达到额度上限，转发桥已自动熔断' } }),
          json: null,
        };
      },
    });

    await burner.startRun({
      model: 'GLM-5.3',
      targetTokens: 50000,
      chunkTokens: 10000,
      delayMs: 0,
      stopOnQuotaTripped: true,
    });
    await burner.waitForIdle();

    const state = burner.getPublicState();
    assert.equal(count, 1, '遇429熔断应立刻停止，不继续重试');
    assert.equal(state.runtime.status, 'stopped');
    assert.ok(state.runtime.lastMessage.includes('429'));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 4. 手动stopRun立刻通过AbortSignal中止
  {
    const { dir, filePath } = makeTempFile('.burner.json');
    let aborted = false;
    const burner = createTokenBurner({
      filePath,
      sendRequest: ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        }),
    });

    const res = await burner.startRun({
      model: 'GLM-5.3',
      targetTokens: 50000,
      chunkTokens: 10000,
      delayMs: 0,
    });
    assert.equal(res.ok, true);
    burner.stopRun('测试手动停止');
    await burner.waitForIdle();

    const state = burner.getPublicState();
    assert.equal(aborted, true, '应触发AbortSignal');
    assert.equal(state.runtime.running, false);
    assert.equal(state.runtime.status, 'stopped');
    assert.ok(state.runtime.lastMessage.includes('测试手动停止'));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('[OK] unit-burner passed all assertions');
}

runTests().catch((err) => {
  console.error('[FAIL] unit-burner:', err);
  process.exit(1);
});
