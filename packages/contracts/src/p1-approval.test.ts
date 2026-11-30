import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * P1-4 审批流并发与时序缺陷。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const read = (p: string): string => readFileSync(join(repoRoot, p), 'utf8');

const stripComments = (src: string): string =>
  src
    .split('\n')
    .filter((l) => {
      const t = l.trim();
      return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*');
    })
    .join('\n');

describe('P1-4: 审批并发 TOCTOU', () => {
  const routes = read('apps/api/src/modules/agents/approval-routes.ts');

  it('事务开头用 FOR UPDATE 锁住该 run', () => {
    /**
     * 早期是 findFirst 读状态 → 后面无条件 update。
     * 两个并发 approve/reject 都读到 AWAITING_APPROVAL → 都通过检查
     * → 后一个覆盖前一个，审批结果丢失，还可能投递两次。
     */
    const code = stripComments(routes);
    const idx = code.indexOf('$queryRaw');
    expect(idx, '审批事务里必须有行锁查询').toBeGreaterThan(0);
    const block = code.slice(idx, idx + 300);
    expect(block).toMatch(/FOR UPDATE/);
    expect(block).toMatch(/runs WHERE id = \$\{runId\}/);
  });

  it('幂等分支返回真实状态，不发明映射', () => {
    /**
     * 早期两处错乱：
     *   已 SUCCEEDED 的运行重复提交 → 返回 FAILED
     *   已 RUNNING → 返回 QUEUED
     */
    const code = stripComments(routes);
    expect(code).not.toMatch(/'SUCCEEDED' \? \('FAILED' as const\)/);
    expect(code).toMatch(/'SUCCEEDED' as const/);
    expect(code).toMatch(/'RUNNING' as const/);
  });

  it('终点审批返回 SUCCEEDED，与写库一致', () => {
    // 写库 SUCCEEDED 却返回 QUEUED → 前端一直轮询一个已结束的运行
    const idx = routes.indexOf("status: 'SUCCEEDED',");
    expect(idx).toBeGreaterThan(0);
    const after = routes.slice(idx, idx + 2500);
    // 允许跨行（对象字面量里多了一个 deliveryIds 字段）
    expect(after).toMatch(/status: 'SUCCEEDED' as const/);
  });

  it('响应 schema 包含 SUCCEEDED 与 RUNNING', () => {
    const m = /status: z\.enum\(\[([^\]]+)\]\)/.exec(routes);
    expect(m).not.toBeNull();
    expect(m?.[1]).toContain('SUCCEEDED');
    expect(m?.[1]).toContain('RUNNING');
  });

  it('两处终态都广播 Webhook', () => {
    /**
     * 早期拒绝（FAILED）与终点通过（SUCCEEDED）都不发事件 ——
     * 订阅方只能轮询一个永不再变化的状态。
     */
    const count = (routes.match(/broadcastEvent\(tx, tenantId, \{/g) ?? []).length;
    expect(count, '拒绝与终点各一次').toBeGreaterThanOrEqual(2);
    expect(routes).toMatch(/event: 'run\.succeeded'/);
    expect(routes).toMatch(/event: 'run\.failed'/);
  });
});

describe('P1-4: Worker 不能复活终态运行', () => {
  const worker = read('apps/worker/src/processors/agent-run.ts');

  it('用条件 updateMany 认领（可执行状态 + owner 标记）', () => {
    /**
     * 早期无条件 `update({ data: { status: 'RUNNING' } })`：
     * 已被审批拒绝（FAILED）或用户取消（CANCELLED）的 run
     * 会被残留 job 改回 RUNNING 并继续执行。
     *
     * ⚠️ 第十五轮复审后判据演进：
     *   · 只认 QUEUED → stalled 重投接不住，run 永久 RUNNING
     *   · 靠 startedAt 时间窗 → 锁在 processor 前就持有、startedAt 更晚写，
     *     错位使任何阈值都不可能同时"接住重投"和"不误抢活 job"
     *   · 现在：可执行状态（QUEUED / RUNNING）+ owner 标记（claimedByJobId）
     */
    const idx = worker.indexOf('const claimed = await tx.run.updateMany');
    expect(idx, '必须有条件认领').toBeGreaterThan(0);
    const block = worker.slice(idx, idx + 900);
    expect(block).toMatch(/status: \{ in: \['QUEUED', 'RUNNING'\] \}/);
    expect(block).toMatch(/claimedByJobId/);
    expect(block).toMatch(/claimed\.count !== 1/);
  });

  it('抢不到时直接返回（不继续执行）', () => {
    const idx = worker.indexOf('claimed.count !== 1');
    const after = worker.slice(idx, idx + 600);
    expect(after).toMatch(/return null/);
  });
});
