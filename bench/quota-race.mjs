/**
 * 场景 4：用量计费 / 配额扣减的并发竞争。
 *
 * 用法：node bench/quota-race.mjs [--burst 25] [--slots 5]
 *
 * 对象：POST /v1/runs（创建 Agent 运行）。它在入口处做两道配额检查：
 *   A. runsPerMonth —— 「本月运行次数」：assertQuota 里 `runs.count() >= limit` 的读-判断，
 *      与随后 `run.create` 不在同一事务、也没有任何锁/预占。
 *   B. llmTokensPerMonth —— 「本月 token」：holdQuota 先在 Redis 里 INCRBY 预占，再判断。
 *
 * 每个子场景把对应额度设成「刚好还剩 --slots 个名额」（通过 subscriptions.overrides，
 * 产品自带的覆盖机制），然后同时发 --burst 个请求，统计成功数是否超过名额。
 * 期望：成功数 ≤ slots。超出即为超卖（over-admission）。
 *
 * 注意：POST /v1/runs 有路由级限流 60 次/分钟（按 IP），两个子场景合计 2×burst，
 * burst 默认 25；一分钟内重复运行会被 429 干扰，脚本会把 429 单独列出。
 * 需要 worker **不在运行**（否则 run 会被消费并写入 usage，改变基线）。
 */
import { connect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { parseArgs } from 'node:util';
import { adminPool, login, saveResult, startApi } from './lib.mjs';

const { values } = parseArgs({
  options: {
    burst: { type: 'string', default: '25' },
    slots: { type: 'string', default: '5' },
    port: { type: 'string', default: '4102' },
  },
});
const BURST = Number(values.burst);
const SLOTS = Number(values.slots);
const RUN_ESTIMATED_TOKENS = 2000; // packages/config/src/constants.ts（输入很短时取该下限）
const HOLD_PREFIX = 'orbit:quota:hold:';

/** 按 RESP2 帧界解析单条回复，避免 TCP 分包或 AUTH 流水线导致提前截断。 */
function parseRespReply(buf, offset) {
  if (offset >= buf.length) return null;
  const crlf = buf.indexOf('\r\n', offset);
  if (crlf === -1) return null;
  const prefix = String.fromCharCode(buf[offset]);
  const line = buf.subarray(offset + 1, crlf).toString('utf8');
  if (prefix === '+' || prefix === '-' || prefix === ':') {
    return { type: prefix, value: prefix === ':' ? Number(line) : line, next: crlf + 2 };
  }
  if (prefix === '$') {
    const len = Number(line);
    if (len === -1) return { type: '$', value: null, next: crlf + 2 };
    const end = crlf + 2 + len;
    if (buf.length < end + 2) return null;
    return { type: '$', value: buf.subarray(crlf + 2, end).toString('utf8'), next: end + 2 };
  }
  throw new Error(`不支持的 RESP 前缀：${prefix}`);
}

/** 极简 RESP 客户端：只为压测前清理/读取预占 key，不引入额外依赖 */
function redisCmd(...args) {
  const u = new URL(process.env.REDIS_URL ?? 'redis://localhost:6379');
  const cmds = [];
  if (u.password) {
    cmds.push(
      u.username
        ? ['AUTH', decodeURIComponent(u.username), decodeURIComponent(u.password)]
        : ['AUTH', decodeURIComponent(u.password)],
    );
  }
  const db = u.pathname.replace(/^\//, '');
  if (db) cmds.push(['SELECT', db]);
  cmds.push(args);

  return new Promise((resolve, reject) => {
    const port = Number(u.port || 6379);
    const s =
      u.protocol === 'rediss:'
        ? tlsConnect({ port, host: u.hostname, servername: u.hostname })
        : connect(port, u.hostname);
    let buf = Buffer.alloc(0);
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      s.destroy();
      if (err) reject(err);
      else resolve(val);
    };
    s.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      try {
        let offset = 0;
        const replies = [];
        while (replies.length < cmds.length) {
          const parsed = parseRespReply(buf, offset);
          if (!parsed) return;
          replies.push(parsed);
          offset = parsed.next;
        }
        const errReply = replies.find((r) => r.type === '-');
        if (errReply) {
          finish(new Error(`Redis 错误：${errReply.value}`));
          return;
        }
        finish(null, replies[replies.length - 1].value);
      } catch (e) {
        finish(e);
      }
    });
    s.on('error', (e) => finish(e));
    s.on('close', () => finish(new Error('Redis 连接在收到完整响应前关闭')));
    const payload = cmds
      .map(
        (a) =>
          `*${a.length}\r\n${a.map((x) => `$${Buffer.byteLength(String(x))}\r\n${x}\r\n`).join('')}`,
      )
      .join('');
    s.write(payload);
  });
}

const admin = adminPool();
const api = await startApi({ port: Number(values.port) });
const out = { burst: BURST, slots: SLOTS, scenarios: [] };
let originalOverrides = null;
let hasOriginalOverrides = false;
let tenantId = null;
try {
  const auth = await login(api.base);
  tenantId = auth.tenantId;
  const { rows: subs } = await admin.query(
    'SELECT overrides FROM subscriptions WHERE tenant_id = $1',
    [tenantId],
  );
  if (!subs[0]) throw new Error(`租户 ${tenantId} 没有 subscription 行（先跑 pnpm db:seed）`);
  originalOverrides = subs[0].overrides;
  hasOriginalOverrides = true;
  const { rows: agents } = await admin.query(
    'SELECT id FROM agents WHERE tenant_id = $1 AND active_version_id IS NOT NULL LIMIT 1',
    [tenantId],
  );
  if (!agents[0]) throw new Error('demo 租户没有已发布的 Agent（pnpm db:seed 会创建）');
  const agentId = agents[0].id;

  const now = new Date();
  const monthKey = `${HOLD_PREFIX}${tenantId}:${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}`;

  async function usage() {
    const r = await fetch(`${api.base}/v1/usage`, { headers: auth.headers });
    if (!r.ok) throw new Error(`/v1/usage ${r.status}`);
    return r.json();
  }

  async function setOverrides(patch) {
    await admin.query(`UPDATE subscriptions SET overrides = $2::jsonb WHERE tenant_id = $1`, [
      tenantId,
      JSON.stringify({ ...originalOverrides, ...patch }),
    ]);
  }

  async function burst(label) {
    const before = await admin.query('SELECT count(*)::int AS n FROM runs WHERE tenant_id = $1', [
      tenantId,
    ]);
    const t = performance.now();
    const results = await Promise.all(
      Array.from({ length: BURST }, (_, i) =>
        fetch(`${api.base}/v1/runs`, {
          method: 'POST',
          headers: { ...auth.headers, 'content-type': 'application/json' },
          body: JSON.stringify({ agentId, input: { q: `bench ${label} ${i}` } }),
        }).then(async (r) => ({
          status: r.status,
          body: r.status >= 300 ? await r.json().catch(() => null) : null,
        })),
      ),
    );
    const ms = Math.round(performance.now() - t);
    const after = await admin.query('SELECT count(*)::int AS n FROM runs WHERE tenant_id = $1', [
      tenantId,
    ]);
    const codes = {};
    for (const r of results) codes[r.status] = (codes[r.status] ?? 0) + 1;
    const accepted = results.filter((r) => r.status === 200 || r.status === 202).length;
    const rateLimited = codes[429] ?? 0;
    const sample402 = results.find((r) => r.status === 402)?.body?.error?.details ?? null;
    return {
      accepted,
      runsCreated: after.rows[0].n - before.rows[0].n,
      codes,
      rateLimited,
      wallMs: ms,
      sample402,
    };
  }

  // --- A. runsPerMonth ---
  await redisCmd('DEL', monthKey);
  await setOverrides({ rateLimitPerMin: 1e9, llmTokensPerMonth: -1, runsPerMonth: 0 });
  // 拿到当前 runsUsed 后把上限设成 runsUsed + SLOTS
  await new Promise((r) => setTimeout(r, 50));
  const u0 = await usage();
  const runsLimit = u0.runsUsed + SLOTS;
  await setOverrides({ rateLimitPerMin: 1e9, llmTokensPerMonth: -1, runsPerMonth: runsLimit });
  const a = await burst('runs');
  const u1 = await usage();
  out.scenarios.push({
    name: 'A runsPerMonth',
    limit: runsLimit,
    usedBefore: u0.runsUsed,
    usedAfter: u1.runsUsed,
    allowed: SLOTS,
    overAdmitted: Math.max(0, a.runsCreated - SLOTS),
    ...a,
  });
  console.log(
    `A runsPerMonth：名额 ${SLOTS}，并发 ${BURST} → 接受 ${a.accepted}，实际新建 run ${a.runsCreated}，用量 ${u0.runsUsed}→${u1.runsUsed}/${runsLimit}  codes=${JSON.stringify(a.codes)}`,
  );

  // --- B. llmTokensPerMonth（Redis 预占）---
  await redisCmd('DEL', monthKey);
  await setOverrides({ rateLimitPerMin: 1e9, runsPerMonth: -1, llmTokensPerMonth: 0 });
  const u2 = await usage();
  const tokLimit = u2.tokensUsed + SLOTS * RUN_ESTIMATED_TOKENS;
  await setOverrides({ rateLimitPerMin: 1e9, runsPerMonth: -1, llmTokensPerMonth: tokLimit });
  const b = await burst('tokens');
  const heldRaw = await redisCmd('GET', monthKey);
  const held = heldRaw === null ? 0 : Number(heldRaw);
  out.scenarios.push({
    name: 'B llmTokensPerMonth',
    limit: tokLimit,
    tokensUsedBefore: u2.tokensUsed,
    allowed: SLOTS,
    overAdmitted: Math.max(0, b.runsCreated - SLOTS),
    redisHeldAfter: held,
    ...b,
  });
  console.log(
    `B llmTokensPerMonth：名额 ${SLOTS}（每次预占 ${RUN_ESTIMATED_TOKENS}），并发 ${BURST} → 接受 ${b.accepted}，新建 run ${b.runsCreated}，Redis 预占=${held}  codes=${JSON.stringify(b.codes)}`,
  );

  saveResult('quota-race', out);
} finally {
  if (tenantId && hasOriginalOverrides) {
    await admin.query('UPDATE subscriptions SET overrides = $2::jsonb WHERE tenant_id = $1', [
      tenantId,
      originalOverrides === null ? null : JSON.stringify(originalOverrides),
    ]);
  }
  // 清掉压测产生的 QUEUED run 及其预占，避免影响后续轮次
  if (tenantId) {
    await admin.query(
      `DELETE FROM runs WHERE tenant_id = $1 AND status = 'QUEUED' AND input::text LIKE '%bench %'`,
      [tenantId],
    );
    const now = new Date();
    await redisCmd(
      'DEL',
      `${HOLD_PREFIX}${tenantId}:${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}`,
    ).catch(() => {});
  }
  await api.stop();
  await admin.end();
}
