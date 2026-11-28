import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * P0-3 配额体系的防回归测试。
 *
 * 这一轮的核心问题：`Plan.limits` 里配了限额，但**没有任何代码执行它**。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const read = (p: string): string => readFileSync(join(repoRoot, p), 'utf8');

describe('配额：实时聚合与 token 口径', () => {
  const quota = read('apps/api/src/lib/quota.ts');

  it('当日用量查 usage_events，不等 hourly rollup', () => {
    /**
     * `usage_daily` 每小时第 5 分钟才汇总 → 只查它会有 1 小时免费盲窗。
     * 用户在汇总前可以超额使用而不被拦。
     */
    expect(quota).toMatch(/tx\.usageEvent\.groupBy/);
    expect(quota).toMatch(/todayStart/);
  });

  it('token 口径包含 EMBEDDING 与 CACHED', () => {
    /**
     * 早期只算 LLM_INPUT/OUTPUT：
     *   - 文档入库的 embedding 完全不占配额 → 可无限上传
     *   - 缓存命中的输入不计入 → 可刷缓存绕配额
     */
    expect(quota).toMatch(/EMBEDDING_TOKENS/);
    expect(quota).toMatch(/LLM_CACHED_TOKENS/);
    expect(quota).toMatch(/TOKEN_KINDS/);
  });
});

describe('配额：资源限额真的被执行', () => {
  const quota = read('apps/api/src/lib/quota.ts');

  it('快照包含三类资源占用', () => {
    expect(quota).toMatch(/projectsUsed/);
    expect(quota).toMatch(/kbBytesUsed/);
    expect(quota).toMatch(/seatsUsed/);
  });

  it('有 assertResourceQuota 且三个维度都实现', () => {
    expect(quota).toMatch(/export async function assertResourceQuota/);
    expect(quota).toMatch(/dimension === 'projects'/);
    expect(quota).toMatch(/dimension === 'kbBytes'/);
    // seats 在最后一支，直接看关键词
    expect(quota).toMatch(/seatsLimit/);
  });
});

describe('配额：调用点必须存在', () => {
  it('POST /v1/runs 校验配额（Agent 链路此前完全绕过）', () => {
    /**
     * 早期 assertQuota 只在 /v1/chat 调用。
     * Agent 运行完全免费：runsPerMonth 与 llmTokensPerMonth 都不检查，
     * 而单次运行可执行最多 100 步 LLM 调用。
     */
    const routes = read('apps/api/src/modules/agents/routes.ts');
    expect(routes).toMatch(/assertQuota\(tenantId/);
    expect(routes).toMatch(/RUN_ESTIMATED_TOKENS/);
  });

  it('创建项目校验 projects 限额', () => {
    const routes = read('apps/api/src/modules/projects/routes.ts');
    expect(routes).toMatch(/assertResourceQuota\(tenantId, 'projects', 1\)/);
  });

  it('上传文档校验 kbBytes 限额', () => {
    const routes = read('apps/api/src/modules/documents/routes.ts');
    expect(routes).toMatch(/assertResourceQuota\(tenantId, 'kbBytes'/);
  });

  it('接受邀请校验 seats 限额，且在事务外', () => {
    const routes = read('apps/api/src/modules/members/invitation-routes.ts');
    expect(routes).toMatch(/assertResourceQuota\(invitation\.tenantId, 'seats', 1\)/);
    // 不能在 withTenant 内调用（会另占连接，高并发下死锁）
    const idx = routes.indexOf("assertResourceQuota(invitation.tenantId, 'seats', 1)");
    const beforeText = routes.slice(Math.max(0, idx - 600), idx);
    expect(beforeText, 'seats 校验应在事务外').not.toMatch(
      /withTenant\([^)]*async \(tx\) => \{\s*$/,
    );
  });
});

describe('邀请：租户停用后不能接受', () => {
  const routes = read('apps/api/src/modules/members/invitation-routes.ts');

  it('校验 tenant.status === ACTIVE', () => {
    expect(routes).toMatch(/invitation\.tenant\.status !== 'ACTIVE'/);
    expect(routes).toMatch(/TENANT_INACTIVE/);
  });
});
