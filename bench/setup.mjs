/**
 * 压测前置：给 demo 租户加订阅级 override，放开套餐的 rateLimitPerMin。
 *
 * 为什么：FREE 套餐 30 次/分钟（04_plans.sql），不放开的话测到的只是
 * 「限流拒绝的吞吐」。这里用的是产品本身支持的 `subscriptions.overrides`，不改代码。
 *
 * 用法：node bench/setup.mjs          # 放开
 *       node bench/setup.mjs --reset  # 撤销 override
 */
import { adminPool, DEMO_EMAIL } from './lib.mjs';

const reset = process.argv.includes('--reset');
const pool = adminPool();
try {
  const { rows } = await pool.query(
    `SELECT m.tenant_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1 LIMIT 1`,
    [DEMO_EMAIL],
  );
  if (!rows[0]) throw new Error(`找不到 ${DEMO_EMAIL} 的租户，先跑 pnpm db:seed`);
  const tenantId = rows[0].tenant_id;
  const sql = reset
    ? `UPDATE subscriptions SET overrides = overrides - 'rateLimitPerMin' WHERE tenant_id = $1`
    : `UPDATE subscriptions SET overrides = overrides || '{"rateLimitPerMin": 1000000000}'::jsonb WHERE tenant_id = $1`;
  const r = await pool.query(sql, [tenantId]);
  if (r.rowCount !== 1) throw new Error(`租户 ${tenantId} 没有 subscription 行`);
  console.log(`${reset ? '已撤销' : '已设置'} rateLimitPerMin override：tenant=${tenantId}`);
} finally {
  await pool.end();
}
