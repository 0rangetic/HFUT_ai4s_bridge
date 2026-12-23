import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function readEnvPort() {
  const envPath = path.join(rootDir, '.env');
  if (!fs.existsSync(envPath)) return 18434;
  const text = fs.readFileSync(envPath, 'utf8');
  const m = text.match(/^ADMIN_PORT=(\d+)/m);
  return m ? Number(m[1]) : 18434;
}

const adminPort = Number(process.env.ADMIN_PORT || readEnvPort()) || 18434;
const models = ['DeepSeek-V4.1-Flash', 'GLM-5.3', 'GLM-5.3-Flash', 'Qwen3.8-Flash'];

function postBenchmark(model) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ model });
    const req = http.request(
      `http://127.0.0.1:${adminPort}/api/test/benchmark`,
      {
        method: 'POST',
        timeout: 120000,
        headers: {
          Host: `127.0.0.1:${adminPort}`,
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(body)),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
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
