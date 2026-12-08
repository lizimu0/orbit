/**
 * 压测公共工具：启动 API 子进程、登录、分位数统计、结果落盘。
 *
 * 只依赖仓库根 devDependencies（autocannon / pg）和已构建的 apps/api/dist。
 * 不 import 任何业务代码——压测对象是「真实进程 + 真实 PG/Redis」。
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const RESULTS_DIR = join(ROOT, 'bench', 'results');

export const DEMO_EMAIL = process.env.BENCH_EMAIL ?? 'demo@orbit.local';
export const DEMO_PASSWORD = process.env.BENCH_PASSWORD ?? 'orbit-demo-2026';

/** 迁移/超级用户连接（绕过 RLS，用于造数和校验）。 */
export function adminPool() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL 未设置（见 bench/README.md）');
  return new pg.Pool({ connectionString: stripPrismaParams(url), max: 4 });
}

/** pg 不认识 Prisma 专用的 query 参数（schema / connection_limit / pool_timeout） */
export function stripPrismaParams(url) {
  const u = new URL(url);
  for (const k of ['schema', 'connection_limit', 'pool_timeout']) u.searchParams.delete(k);
  return u.toString();
}

/** 在 URL 上覆盖 Prisma 连接池参数 */
export function withPoolParams(url, params) {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
  return u.toString();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 启动一个 API 进程（apps/api/dist/main.js），等 /healthz 通过后返回。
 * envOverrides 用来调连接池、限流等**配置**——不改代码。
 */
export async function startApi({ port = 4100, env = {} } = {}) {
  const child = spawn(process.execPath, [join(ROOT, 'apps/api/dist/main.js')], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      LOG_LEVEL: 'error',
      PORT: String(port),
      API_PORT: String(port),
      // 生产环境对象存储默认 s3（缺凭据会启动即失败）；单机压测未显式指定驱动时默认走本地共享卷
      STORAGE_DRIVER: process.env.STORAGE_DRIVER?.trim() || 'local',
      STORAGE_LOCAL_SHARED: process.env.STORAGE_LOCAL_SHARED?.trim() || 'true',
      // 压测要测的是服务本身，全局限流放开（鉴权/路由级限流保留）
      RATE_LIMIT_GLOBAL_PER_MIN: process.env.BENCH_GLOBAL_RATE_LIMIT ?? '100000000',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // pino 写 stdout，Node 警告写 stderr：两路合并保留最近 200KB，供场景脚本检索错误
  let stderr = '';
  const collect = (d) => {
    stderr += d.toString();
    if (stderr.length > 200_000) stderr = stderr.slice(-200_000);
  };
  child.stderr.on('data', collect);
  child.stdout.on('data', collect);
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null)
      throw new Error(`API 启动失败（exit ${child.exitCode}）：\n${stderr}`);
    try {
      const res = await fetch(`${base}/healthz`);
      if (res.ok) break;
    } catch {}
    await sleep(250);
    if (i === 119) throw new Error(`API 30s 内未就绪：\n${stderr}`);
  }
  return {
    base,
    child,
    stderr: () => stderr,
    async stop() {
      child.kill('SIGTERM');
      for (let i = 0; i < 40 && child.exitCode === null; i++) await sleep(100);
      if (child.exitCode === null) child.kill('SIGKILL');
    },
  };
}

/** 登录一次拿 accessToken + tenantId（登录接口有限流，压测期间复用） */
export async function login(base) {
  const res = await fetch(`${base}/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: DEMO_EMAIL, password: DEMO_PASSWORD }),
  });
  if (!res.ok) throw new Error(`登录失败 ${res.status}: ${await res.text()}`);
  const body = await res.json();
  if (!body.accessToken || !body.tenant?.id)
    throw new Error(`登录响应缺字段: ${JSON.stringify(body)}`);
  return {
    token: body.accessToken,
    tenantId: body.tenant.id,
    headers: { authorization: `Bearer ${body.accessToken}`, 'x-tenant-id': body.tenant.id },
  };
}

export function percentile(sorted, p) {
  if (sorted.length === 0) return Number.NaN;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

export function summarize(samplesMs) {
  const s = [...samplesMs].sort((a, b) => a - b);
  const r = (x) => Math.round(x * 100) / 100;
  return {
    n: s.length,
    p50: r(percentile(s, 50)),
    p95: r(percentile(s, 95)),
    p99: r(percentile(s, 99)),
    max: r(s[s.length - 1] ?? Number.NaN),
  };
}

export function saveResult(name, data) {
  mkdirSync(RESULTS_DIR, { recursive: true });
  const file = join(RESULTS_DIR, `${name}.json`);
  writeFileSync(
    file,
    `${JSON.stringify({ name, at: new Date().toISOString(), env: envInfo(), ...data }, null, 2)}\n`,
  );
  console.log(`→ ${file}`);
}

function envInfo() {
  return { node: process.version, platform: `${process.platform}-${process.arch}` };
}

/**
 * 跑一轮 autocannon，并用 'response' 事件收集每个请求的耗时，
 * 以便自己算 p95（autocannon 自带的分位只有 p90 / p97.5 / p99）。
 */
export async function cannon(opts) {
  const { default: autocannon } = await import('autocannon');
  const samples = [];
  const codes = {};
  const inst = autocannon({ ...opts });
  inst.on('response', (_client, statusCode, _bytes, responseTime) => {
    samples.push(responseTime);
    codes[statusCode] = (codes[statusCode] ?? 0) + 1;
  });
  const r = await inst;
  const lat = summarize(samples);
  const total = samples.length;
  const non2xx =
    total - Object.entries(codes).reduce((a, [c, n]) => (c.startsWith('2') ? a + n : a), 0);
  return {
    connections: r.connections,
    durationS: r.duration,
    requests: total,
    rps: Math.round((total / r.duration) * 10) / 10,
    p50: lat.p50,
    p95: lat.p95,
    p99: lat.p99,
    max: lat.max,
    socketErrors: r.errors,
    timeouts: r.timeouts,
    non2xx,
    errorRate:
      total + r.errors ? Math.round(((non2xx + r.errors) / (total + r.errors)) * 10000) / 100 : 0,
    statusCodes: codes,
  };
}
