import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * P1-6 账单与配额必须跟随订阅状态。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const read = (p: string): string => readFileSync(join(repoRoot, p), 'utf8');

const stripComments = (src: string): string =>
  src
    .split('\n')
    .filter((l) => {
      const t = l.trim();
      return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('--');
    })
    .join('\n');

describe('P1-6: 月租只在 ACTIVE 订阅时收取', () => {
  const billing = read('packages/db/src/billing-invoice.ts');

  it('SQL 读取 subscription_status', () => {
    expect(billing).toMatch(/s\.status::text AS subscription_status/);
  });

  it('计费逻辑按 ACTIVE 判断，不是无条件收', () => {
    /**
     * 早期无条件按 plans.monthly_usd 收：
     * TRIALING（试用期）就收全额月费，CANCELED 后继续收。
     * 实测：tA 改成 TRIALING 仍然出 $49 账单。
     */
    const code = stripComments(billing);
    expect(code).toMatch(/chargesMonthlyFee = subscriptionStatus === 'ACTIVE'/);
    // 月费依赖这个布尔判断。格式化可能把它拆成两行，所以只锚定变量名与判断名。
    expect(code).toMatch(/const monthlyUsd =/);
    expect(code).toMatch(/chargesMonthlyFee && tenant\.monthly_usd !== null/);
  });
});

describe('P1-6: VOID 账单不能永久阻塞重出账', () => {
  const billing = read('packages/db/src/billing-invoice.ts');
  const sql = read('packages/db/prisma/sql/09_invoice_partial_unique.sql');

  it('findPeriodInvoice 排除 VOID', () => {
    /**
     * 作废的语义是"算错了，作废重开"。不排除 VOID 的话，
     * 一旦误出账后作废，该周期永远无法重新出账 —— 那个月收入彻底丢失。
     */
    expect(billing).toMatch(/status: \{ not: 'VOID' \}/);
  });

  it('有部分唯一索引（排除 VOID）', () => {
    /**
     * 应用层"先查后插"是 TOCTOU：月结任务与手工触发并发时各插一张，
     * 同一周期被收两次钱。索引从根上消除竞态。
     */
    expect(sql).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS invoices_tenant_period_unique_idx/);
    expect(sql).toMatch(/WHERE status <> 'VOID'/);
  });

  it('建索引前清理历史重复（否则建不上）', () => {
    expect(sql).toMatch(/row_number\(\) OVER/);
    expect(sql).toMatch(/SET status = 'VOID'/);
  });
});

describe('P1-6: 配额也要跟随订阅状态', () => {
  const quota = read('apps/api/src/lib/quota.ts');

  it('读订阅 status 并在失效时回落', () => {
    /**
     * CANCELED 订阅继续享受 PRO 的 1000 万 token 配额 ——
     * 取消后不影响使用，直接影响付费转化。
     */
    expect(quota).toMatch(/status: true/);
    expect(quota).toMatch(/subscriptionActive/);
    expect(quota).toMatch(/status === 'ACTIVE' \|\| .*status === 'TRIALING'/);
  });

  it('overrides 必须清洗，不能直接 as', () => {
    /**
     * overrides 是任意 JSON：
     *   {"llmTokensPerMonth": "unlimited"} → 字符串非 nullish，`??` 不触发
     *   → limits 变成字符串 → `used > limit` 恒 false → 配额永久失效
     *   {"projects": -5} → 负数被 isUnlimited 判为"无限"
     */
    const code = stripComments(quota);
    expect(code).toMatch(/normalizePlanLimits\(subscription\?\.overrides, base\)/);
    expect(code).not.toMatch(/\(subscription\?\.overrides \?\? \{\}\) as Partial/);
  });
});
