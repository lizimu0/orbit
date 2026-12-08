/**
 * 场景 2：数据库连接池耗尽。
 *
 * 用法：node bench/pool-exhaustion.mjs [--pool 2] [--pool-timeout 2] [--connections 10,100] [--duration 15]
 *
 * 做法：用**配置**把 API 的 Prisma 连接池压到很小（connection_limit / pool_timeout 是
 * Prisma 连接串参数），然后对多查询的 GET /v1/usage 施加远超池大小的并发。
 * 观察：
 *   - 排队时延如何随并发增长；
 *   - 超过 pool_timeout 后客户端拿到什么状态码 / 错误码（是否 503 + Retry-After，是否泄露内部信息）；
 *   - 压力撤掉后服务能否立即恢复（恢复轮）。
 */
import { parseArgs } from 'node:util';
import { cannon, login, saveResult, startApi, withPoolParams } from './lib.mjs';

const { values } = parseArgs({
  options: {
    pool: { type: 'string', default: '2' },
    'pool-timeout': { type: 'string', default: '2' },
    connections: { type: 'string', default: '10,100' },
    duration: { type: 'string', default: '15' },
    path: { type: 'string', default: '/v1/usage' },
    port: { type: 'string', default: '4101' },
  },
});

const runtimeUrl = process.env.RUNTIME_DATABASE_URL ?? process.env.DATABASE_URL;
if (!runtimeUrl) throw new Error('RUNTIME_DATABASE_URL / DATABASE_URL 未设置');
const poolParams = { connection_limit: values.pool, pool_timeout: values['pool-timeout'] };
const env = { RUNTIME_DATABASE_URL: withPoolParams(runtimeUrl, poolParams) };
if (!process.env.RUNTIME_DATABASE_URL) env.DATABASE_URL = env.RUNTIME_DATABASE_URL;

const api = await startApi({ port: Number(values.port), env });
try {
  const auth = await login(api.base);
  const rows = [];
  const levels = values.connections.split(',').map(Number);
  for (const c of levels) {
    const r = await cannon({
      url: api.base + values.path,
      connections: c,
      duration: Number(values.duration),
      headers: auth.headers,
      timeout: 30,
    });
    rows.push({ phase: `load c=${c}`, ...r });
    console.log(
      `c=${c}  rps=${r.rps}  p50=${r.p50}  p95=${r.p95}  p99=${r.p99}  err=${r.errorRate}%  codes=${JSON.stringify(r.statusCodes)}`,
    );
  }

  // 抓一个失败响应的样本，看错误码 / 头 / 是否泄露内部信息
  const burst = await Promise.all(
    Array.from({ length: Math.max(...levels) }, () =>
      fetch(api.base + values.path, { headers: auth.headers }).then(async (res) => ({
        status: res.status,
        retryAfter: res.headers.get('retry-after'),
        body: res.ok ? null : await res.text(),
      })),
    ),
  );
  const errorSample = burst.find((b) => b.status >= 400) ?? null;
  const burstCodes = {};
  for (const b of burst) burstCodes[b.status] = (burstCodes[b.status] ?? 0) + 1;
  console.log(`burst x${burst.length}（同时发出）codes=${JSON.stringify(burstCodes)}`);

  // 恢复轮：低并发，确认没有「池泄漏」
  const rec = await cannon({
    url: api.base + values.path,
    connections: 1,
    duration: 5,
    headers: auth.headers,
  });
  rows.push({ phase: 'recovery c=1', ...rec });
  console.log(`recovery  rps=${rec.rps}  p50=${rec.p50}  err=${rec.errorRate}%`);
  console.log('error sample:', JSON.stringify(errorSample));

  const logLines = api
    .stderr()
    .split('\n')
    .filter((l) => /P20(24|28)|pool|Timed out|transaction/i.test(l))
    .slice(0, 3);
  saveResult(`pool-exhaustion-pool${values.pool}`, {
    poolParams,
    path: values.path,
    rows,
    burstCodes,
    errorSample,
    logLines,
  });
} finally {
  await api.stop();
}
