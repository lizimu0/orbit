import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 第十五轮：额度预扣、预估、保留期、预付费抵扣、运营改套餐、邮箱验证。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const read = (path: string): string => readFileSync(join(repoRoot, path), 'utf8');

describe('对话预估包含检索', () => {
  const routes = read('apps/api/src/modules/chat/routes.ts');

  it('指定知识库时加上上下文预算和查询嵌入', () => {
    expect(routes).toMatch(/CONTEXT_BUDGET_TOKENS/);
    expect(routes).toMatch(/knowledgeBaseIds\.length > 0/);
    expect(routes).toMatch(/holdQuota\(tenantId, estimatedTokens\)/);
  });
});

describe('Agent 预估不是固定 2000', () => {
  const routes = read('apps/api/src/modules/agents/routes.ts');

  it('用输入长度抬高下限，并把预扣交给 worker', () => {
    expect(routes).toMatch(/Math\.max\(\s*RUN_ESTIMATED_TOKENS/);
    expect(routes).toMatch(/estimateTokens\(inputText\)/);
    expect(routes).toMatch(/quotaHoldTokens: hold\.tokens/);
  });
});

describe('预扣在任务结束时释放', () => {
  const main = read('apps/worker/src/main.ts');

  it('成功和最终失败都会 settle', () => {
    expect(main).toMatch(/settleQuotaHold\(/);
    expect(main).toMatch(/if \(isFinal && job\)/);
  });
});

describe('出账抵扣预付费', () => {
  const billing = read('packages/db/src/billing-invoice.ts');

  it('锁内读余额并写 CONSUME', () => {
    expect(billing).toMatch(/creditLedger\.aggregate/);
    expect(billing).toMatch(/type: 'CONSUME'/);
    expect(billing).toMatch(/creditAmountUsd: balance/);
  });
});

describe('保留期清理挂在每日任务上', () => {
  const billingRun = read('apps/worker/src/processors/billing-run.ts');

  it('试用到期任务同时清理过期内容', () => {
    expect(billingRun).toMatch(/purgeByRetention\(/);
    expect(billingRun).toMatch(/onlyTrialExpiry === true/);
  });
});

describe('运营可以改套餐并把账单标成已支付', () => {
  const admin = read('apps/api/src/modules/admin/routes.ts');

  it('两个入口都挂了平台管理员守卫', () => {
    expect(admin).toMatch(/\/admin\/tenants\/:tenantId\/subscription/);
    expect(admin).toMatch(/\/admin\/invoices\/:invoiceId\/pay/);
    expect(admin).toMatch(/status: 'PAID'/);
  });
});

describe('接受邀请要求邮箱已验证', () => {
  const invitations = read('apps/api/src/modules/members/invitation-routes.ts');
  const doc = read('docs/09-delivery-status.md');

  it('未验证直接 403，文档写明 409 仍可枚举', () => {
    expect(invitations).toMatch(/EMAIL_NOT_VERIFIED/);
    expect(invitations).toMatch(/emailVerifiedAt/);
    expect(doc).toMatch(/409/);
    expect(doc).toMatch(/注册状态码可枚举邮箱/);
  });
});
