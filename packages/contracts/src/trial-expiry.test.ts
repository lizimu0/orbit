import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 试用到期降级（第十四轮，产品决策：降级到 FREE、不清空数据）。
 *
 * 这里做**源码级**断言（不连真实 DB），行为验证在 `.data/probe-trial.ts`
 * 里手工跑过：干跑 1 个 → 真跑 1 个 → 重跑 0 个（幂等），
 * 且未误伤 ACTIVE 且已过期的已付费订阅。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const read = (p: string): string => readFileSync(join(repoRoot, p), 'utf8');

function stripComments(source: string): string {
  return source
    .split('\n')
    .filter((line) => {
      const t = line.trim();
      return (
        !t.startsWith('--') && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
      );
    })
    .join('\n');
}

describe('试用到期降级：语义', () => {
  const lifecycle = read('packages/db/src/subscription-lifecycle.ts');
  const code = stripComments(lifecycle);

  it('只处理 TRIALING 且已过期的订阅', () => {
    /**
     * 改回去会怎样：若把 ACTIVE 也纳入，已付费用户的订阅会因"周期结束"
     * 被降级到 FREE —— 那是把正常续费周期当成试用到期。
     */
    expect(code).toMatch(/status: 'TRIALING'/);
    expect(code).toMatch(/currentPeriodEnd: \{ lte: now \}/);
  });

  it('降级到 FREE 且状态置为 ACTIVE（不是 CANCELED）', () => {
    /**
     * FREE 是一个**有效的长期档位**。置为 CANCELED 会让其他逻辑
     * 把它当作"已流失"，语义不对（用户仍能正常登录使用）。
     */
    expect(code).toMatch(/planTier: 'FREE'/);
    expect(code).toMatch(/status: 'ACTIVE'/);
    // 不能置成 CANCELED
    expect(code).not.toMatch(/status: 'CANCELED'/);
  });

  it('不清空任何数据（只改订阅与租户档位）', () => {
    // 降级不等于删数据：项目/知识库/成员全部保留，只是不能再新增超限部分
    expect(code).not.toMatch(/\.delete\(/);
    expect(code).not.toMatch(/\.deleteMany\(/);
  });

  it('同步 tenants.plan_tier（冗余列）', () => {
    /**
     * 两处存储是历史遗留。`billing-invoice` 用 COALESCE 以订阅为准，
     * 但不更新租户列会让管理端列表显示旧档位。
     */
    expect(code).toMatch(/tx\.tenant\.updateMany\(/);
    expect(code).toMatch(/data: \{ planTier: 'FREE' \}/);
  });

  it('支付能力，记录降级前档位便于追溯', () => {
    // 日志里只有"改了 N 行"是不够的，要能查到"这个租户原来是 PRO"
    expect(code).toMatch(/fromTier: candidate\.planTier/);
  });

  it('跨租户维护任务必须 bypass RLS', () => {
    // 没有单一租户上下文；用 withTenant 会拿不到其他租户的行
    expect(code).toMatch(/withBypass\(async \(tx\) =>/);
  });
});

describe('试用到期降级：调度', () => {
  const main = read('apps/worker/src/main.ts');
  const billing = read('apps/worker/src/processors/billing-run.ts');

  it('每日独立调度（不能只在每月 1 号）', () => {
    /**
     * 试用到期是**任意日期**发生的。若只在月度出账时处理，
     * 一个 5 号到期的试用会多享受近一个月免费额度。
     */
    expect(main).toMatch(/'daily-trial-expiry'/);
    expect(main).toMatch(/\{ pattern: '7 4 \* \* \*' \}/);
  });

  it('每日任务跳过出账（避免每天给所有租户算一遍账）', () => {
    expect(main).toMatch(/onlyTrialExpiry: true/);
    expect(billing).toMatch(/if \(job\.data\.onlyTrialExpiry === true\)/);
  });

  it('降级在出账**之前**（否则按旧档位算钱）', () => {
    const downgradeIdx = billing.indexOf('await downgradeExpiredTrials(');
    const invoiceIdx = billing.indexOf('await listBillableTenants(');
    expect(downgradeIdx).toBeGreaterThan(0);
    expect(invoiceIdx).toBeGreaterThan(downgradeIdx);
  });

  it('降级失败不阻断出账', () => {
    /**
     * 两者是独立的账务动作。阻断降级会让所有客户的账单都出不来，
     * 代价远大于"试用户晚一天降级"。
     */
    const catchIdx = billing.indexOf('试用到期降级失败，继续出账');
    expect(catchIdx).toBeGreaterThan(0);
  });
});
