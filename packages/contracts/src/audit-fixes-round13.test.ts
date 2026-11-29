import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 第十三轮审查的回归测试。
 *
 * 这一轮有个特点：**8 项里有 5 项是上几轮修复引入或未覆盖的**，
 * 所以测试的注释里都写清楚"这是谁在哪一轮修错/漏掉的"，
 * 防止再用同样的方式修回去。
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

describe('P1-1: 不变量检查必须能在 Linux 上跑', () => {
  const framework = read('packages/contracts/src/invariants/framework.ts');

  it('不能手动把 / 换成反斜杠', () => {
    /**
     * ── 为什么（实测）──
     *
     *   早期写的是 `relPath.replaceAll('/', '\\')` —— Windows 专用。
     *   在 Ubuntu CI 上会拼出：
     *     /home/runner/work/orbit/apps\api\src\modules\chat\service.ts
     *   这是**字面含反斜杠的文件名**，readFileSync 直接 ENOENT，
     *   整个 `pnpm check:invariants` 崩掉 → CI 完全阻断。
     *
     *   Windows 上永远发现不了：`path.join` 会把 `/` 自动归一成 `\`。
     *
     * 注意：要检查**剥掉注释后**的代码 —— 这个文件自己的注释里
     * 就引用了那个错误写法，直接全文匹配会误报。
     */
    const code = stripComments(framework);
    expect(code).not.toMatch(/replaceAll\(\s*'\/'\s*,\s*'\\\\'\s*\)/);
    expect(code).not.toMatch(/replace\(\s*\/\\\/\/g\s*,\s*'\\\\'\s*\)/);
  });

  it('用 path.join 交给平台处理分隔符', () => {
    expect(framework).toMatch(/return readFileSync\(join\(repoRoot, relPath\), 'utf8'\)/);
    expect(framework).toMatch(/from 'node:path'/);
  });
});

describe('P1-2: 事务内不能再开事务', () => {
  const tenant = read('apps/api/src/middleware/tenant.ts');
  const service = read('apps/api/src/modules/auth/service.ts');

  it('提供 WithTx 版本，并在内部复用同一个 tx', () => {
    /**
     * 改回去会怎样：`loadTenantMembership` 用 `withTenant()` 自己开事务。
     * 在 `prisma.$transaction` 内调用它 = 一次刷新占**两条连接**。
     * 并发刷新打满连接池 → P2028 超时，而此时旧 token 已撤销、
     * 新 token 未签发 → 用户被迫重新登录。
     */
    expect(tenant).toMatch(/export async function loadTenantMembershipWithTx\(/);
    expect(tenant).toMatch(/loadTenantMembershipWithTx\(tx, tenantId, userId\)/);
    // 薄包装：普通版本内部调 WithTx，逻辑只有一份
    expect(tenant).toMatch(
      /return withTenant\(tenantId, async \(tx\) => loadTenantMembershipWithTx/,
    );
  });

  it('refresh 轮换用 WithTx 版本', () => {
    expect(service).toMatch(/loadTenantMembershipWithTx\(tx, session\.tenantId, session\.userId\)/);
    // 事务内不能出现会自己开事务的那个
    const txBlock = service.slice(
      service.indexOf('prisma.$transaction(async (tx) =>'),
      service.indexOf('if (!rotated)'),
    );
    expect(txBlock).not.toMatch(/await loadTenantMembership\(/);
  });
});

describe('P1-3: 不能 UPDATE append-only 表', () => {
  const sql = read('packages/db/prisma/sql/08_backfill_platform_audit.sql');
  const body = stripComments(sql);
  const rls = read('packages/db/prisma/sql/02_rls.sql');

  it('platform_audit_logs 有 BEFORE UPDATE 触发器（这是前提）', () => {
    expect(rls).toMatch(
      /CREATE TRIGGER platform_audit_logs_append_only\s+BEFORE UPDATE OR DELETE ON platform_audit_logs/,
    );
  });

  it('回填脚本因此只能用 DO NOTHING', () => {
    /**
     * 实测报错：`table platform_audit_logs is append-only, UPDATE is not allowed`
     *
     * `sql:apply` 每次部署重放 → `DO UPDATE` 会让**每次部署都失败**。
     * 第十二轮为了补 target_tenant_id 改成了 DO UPDATE，那是 P0。
     */
    expect(body).toMatch(/ON CONFLICT \("id"\) DO NOTHING/);
    expect(body).not.toMatch(/DO UPDATE/);
    // 也不能为了 UPDATE 去关掉那张表的触发器
    expect(body).not.toMatch(/DISABLE TRIGGER "platform_audit_logs_append_only"/);
  });
});

describe('P1-4: 恢复账单必须有金额守卫', () => {
  const sql = read('packages/db/prisma/sql/09_invoice_partial_unique.sql');
  const body = stripComments(sql);

  it('恢复条件包含 total_usd > 0', () => {
    /**
     * 改回去会怎样：有 `paid_at` 不等于金额可信。
     * 一张 `total_usd = 0` 的 VOID 账单被标 PAID 后，
     * 平台看板的 `paidUsd` 会混入零元单，平均值/转化率全部失真。
     *
     * 实测（fixture）：
     *   金额 500 + 收款痕迹 → VOID → PAID
     *   金额 0   + 收款痕迹 → 保持 VOID（守卫生效）
     */
    expect(body).toMatch(/AND i\.total_usd IS NOT NULL/);
    expect(body).toMatch(/AND i\.total_usd > 0/);
  });

  it('金额可疑的记录要 WARNING，不能静默', () => {
    expect(body).toMatch(/suspicious_count/);
    expect(body).toMatch(/金额 <= 0/);
  });
});

describe('P1-5: 超重试窗口后要有补偿', () => {
  const worker = read('apps/worker/src/processors/agent-run.ts');
  const main = read('apps/worker/src/main.ts');

  it('导出 reapOrphanedRun，且只在 RUNNING 时改', () => {
    /**
     * 改回去会怎样：`failRun` 的 4 次重试（约 3.5s）只覆盖瞬时中断。
     * 数据库不可用超过这个窗口 → job failed，但 run **仍是 RUNNING**：
     * 前端永远转圈、费用已产生、没人会再碰它。
     *
     * 而 agent-run 的 attempts 是 1（不自动重试），没有第二次机会。
     */
    expect(worker).toMatch(/export async function reapOrphanedRun\(/);
    // 条件更新：不能覆盖别处已经写入的终态
    expect(worker).toMatch(/status: 'RUNNING' \}/);
    expect(worker).toMatch(/WORKER_LOST/);
  });

  it('worker 的 failed 事件里调用它', () => {
    expect(main).toMatch(/queueName === QUEUE_NAMES\.AGENT_RUN && isFinal && job/);
    expect(main).toMatch(/reapOrphanedRun\(\{/);
    expect(main).toMatch(/import \{ type AgentRunJob, agentRunProcessor, reapOrphanedRun \}/);
  });

  it('agent-run 队列确实不自动重试（这是补偿的必要性前提）', () => {
    const queue = read('apps/api/src/lib/queue.ts');
    expect(queue).toMatch(/'agent-run': \{ attempts: 1, backoffMs: 0 \}/);
  });
});

describe('P2-1: 同一审批的成功重试不能被拒成 409', () => {
  const routes = read('apps/api/src/modules/agents/approval-routes.ts');

  it('序号校验只在 run 又挂起时生效', () => {
    /**
     * ── 两种"序号已追上"必须分开 ──
     *
     *   A) 同一审批的重复提交（客户端超时重发）
     *      第一次已生效 → approvalSeq 从 N-1 变 N → 重试传 N
     *      run 状态已不等待审批 → 这是**成功**的重复，该走幂等返回
     *
     *   B) 上一节点的迟到重试
     *      run 又变成 AWAITING_APPROVAL（在等下一个节点）→ 必须拒绝
     *
     *   早期只看序号，把 A 也拒成 409 —— 用户以为失败，实际已生效。
     */
    expect(routes).toMatch(/const isWaitingAgain = run\.status === 'AWAITING_APPROVAL'/);
    expect(routes).toMatch(/run\.approvalSeq >= expectedApprovalSeq && isWaitingAgain/);
  });
});

describe('P2-2: Worker 的检索 embedding 必须计费', () => {
  const worker = read('apps/worker/src/processors/agent-run.ts');
  const engine = read('apps/worker/src/processors/graph-engine.ts');

  it('usage 类型里带 embedding 字段', () => {
    expect(engine).toMatch(/embedding\?: \{/);
    expect(engine).toMatch(/priced: boolean/);
  });

  it('检索节点保存 embedding 用量并带出', () => {
    /**
     * 改回去会怎样：`gateway.embed()` 只取 `embeddings[0]`，
     * `usage` 与 `costUsd` 直接丢弃 —— 每次检索都在花钱，一分不记：
     * 看板成本少一块、账单不发超额费、配额也不算。
     */
    expect(worker).toMatch(/embeddingUsage = \{/);
    expect(worker).toMatch(/tokens: embedResult\.usage\.inputTokens/);
    expect(worker).toMatch(/priced: embedResult\.priced/);
  });

  it('记账处写 EMBEDDING_TOKENS 事件', () => {
    expect(worker).toMatch(/kind: 'EMBEDDING_TOKENS'/);
    expect(worker).toMatch(/idempotencyKey: `run-step:\$\{step\.id\}:embedding`/);
  });
});

describe('P2-3: 额度为 0 时仍要收超额费', () => {
  const billing = read('packages/db/src/billing-invoice.ts');

  it('判据是 >= 0，不是 > 0', () => {
    /**
     * 语义：0 = 额度为 0（任何用量都算超额）；-1 = 不限。
     *
     * 早期写 `> 0` → 额度 0 被当成"没有额度" → overageTokens 恒 0
     * → 合同额度为 0 的客户（试用、纯 BYO、约定全按量计费）
     *   整月用量**一分超额费都不收**。与注释写的语义完全相反。
     */
    expect(billing).toMatch(
      /contractTokenLimit >= 0 && usage\.platformTokens > contractTokenLimit/,
    );
    expect(billing).not.toMatch(/contractTokenLimit > 0 && usage\.platformTokens/);
  });
});
