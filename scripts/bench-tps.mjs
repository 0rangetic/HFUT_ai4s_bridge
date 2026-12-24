import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function readEnvValue(key) {
  const envPath = path.join(rootDir, '.env');
  if (!fs.existsSync(envPath)) return '';
  const text = fs.readFileSync(envPath, 'utf8');
  const m = text.match(new RegExp(`^${key}=(.*)$`, 'm'));
  if (!m) return '';
  let val = m[1].trim();
  if (
    (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
    (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
  ) {
    val = val.slice(1, -1);
  }
  return val;
}

function readEnvPort() {
  const v = readEnvValue('ADMIN_PORT');
  return v && /^\d+$/.test(v) ? Number(v) : 18434;
}

function readAdminToken() {
  if (process.env.ADMIN_TOKEN && process.env.ADMIN_TOKEN.trim()) {
    return process.env.ADMIN_TOKEN.trim();
  }
  const fromEnv = readEnvValue('ADMIN_TOKEN');
  if (fromEnv) return fromEnv;
  const tokenFileSetting = process.env.ADMIN_TOKEN_FILE || readEnvValue('ADMIN_TOKEN_FILE') || '.admin_token';
  const tokenFilePath = path.isAbsolute(tokenFileSetting)
    ? tokenFileSetting
    : path.resolve(rootDir, tokenFileSetting);
  try {
    if (fs.existsSync(tokenFilePath)) {
      return fs.readFileSync(tokenFilePath, 'utf8').trim();
    }
  } catch {
    // ignore read error
  }
  return '';
}

const adminPort = Number(process.env.ADMIN_PORT || readEnvPort()) || 18434;
const adminToken = readAdminToken();
const models = ['DeepSeek-V4.1-Flash', 'GLM-5.3', 'GLM-5.3-Flash', 'Qwen3.8-Flash'];

function postBenchmark(model) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ model });
    const headers = {
      Host: `127.0.0.1:${adminPort}`,
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(body)),
    };
    if (adminToken) {
      headers['X-Admin-Token'] = adminToken;
    }
    const req = http.request(
      `http://127.0.0.1:${adminPort}/api/test/benchmark`,
      {
        method: 'POST',
        timeout: 120000,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (res.statusCode === 401) {
              return resolve({
                model,
                ok: false,
                status: 401,
                error: parsed.error || '管理接口鉴权失败，请设置 ADMIN_TOKEN 或确保 .admin_token 可读',
              });
            }
            resolve(parsed);
          } catch (e) {
            reject(e);
          }
        });
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

async function main() {
  console.log(`正在向 http://127.0.0.1:${adminPort} 发起4模型TPS测速...\n`);
  const results = [];
  for (const model of models) {
    process.stdout.write(`测速 ${model} ... `);
    try {
      const r = await postBenchmark(model);
      results.push(r);
      if (r.ok) {
        const genText = r.genTps != null ? r.genTps : '整包到达(见综合TPS)';
        console.log(
          `OK | TTFT=${r.ttftMs}ms | 总耗时=${r.totalMs}ms | Tokens=${r.completionTokens}${r.tokensEstimated ? '(估算)' : ''} | 生成TPS=${genText} | 综合TPS=${r.overallTps}`
        );
      } else {
        console.log(`FAIL (${r.status}) | ${r.error}`);
        if (r.status === 401) {
          console.error('\n[提示] 请先启动桥接服务，或通过 ADMIN_TOKEN 环境变量 / .env / .admin_token 提供管理 Token。');
        }
      }
    } catch (err) {
      console.log(`ERROR | ${err.message}`);
      results.push({ model, ok: false, status: 502, error: err.message });
    }
  }
  console.log('\n--- JSON 汇总 ---');
  console.log(JSON.stringify(results, null, 2));
}

main();
