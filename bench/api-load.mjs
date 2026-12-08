/**
 * 场景 1：关键 API 并发。
 *
 * 用法：node bench/api-load.mjs [--duration 15] [--connections 10,50]
 *
 * 每个端点 × 每个并发档位跑一轮 autocannon。端点按「数据库工作量」从轻到重：
 *   /healthz                  无 DB（进程 + 框架开销基线）
 *   /readyz                   PG + Redis 探活
 *   GET /v1/projects          鉴权 + 租户解析 + RLS 事务 + 1 条查询
 *   GET /v1/knowledge-bases   同上 + 聚合
 *   GET /v1/usage             配额快照：plan/subscription/usage_daily/usage_events/runs 多条聚合
 */
import { parseArgs } from 'node:util';
import { cannon, login, saveResult, startApi } from './lib.mjs';

const { values } = parseArgs({
  options: {
    duration: { type: 'string', default: '15' },
    connections: { type: 'string', default: '10,50' },
    port: { type: 'string', default: '4100' },
  },
});
const duration = Number(values.duration);
const levels = values.connections.split(',').map(Number);

const api = await startApi({ port: Number(values.port) });
try {
  const auth = await login(api.base);
  const targets = [
    { name: 'GET /healthz', path: '/healthz', auth: false },
    { name: 'GET /readyz', path: '/readyz', auth: false },
    { name: 'GET /v1/projects', path: '/v1/projects', auth: true },
    { name: 'GET /v1/knowledge-bases', path: '/v1/knowledge-bases', auth: true },
    { name: 'GET /v1/usage', path: '/v1/usage', auth: true },
  ];
  const rows = [];
  for (const t of targets) {
    for (const c of levels) {
      const r = await cannon({
        url: api.base + t.path,
        connections: c,
        duration,
        headers: t.auth ? auth.headers : {},
      });
      rows.push({ endpoint: t.name, ...r });
      console.log(
        `${t.name.padEnd(26)} c=${String(c).padStart(3)}  rps=${r.rps}  p50=${r.p50}  p95=${r.p95}  p99=${r.p99}  err=${r.errorRate}%  codes=${JSON.stringify(r.statusCodes)}`,
      );
    }
  }
  saveResult('api-load', { duration, rows });
} finally {
  await api.stop();
}
