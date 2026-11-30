import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 第十五轮复审：8 个 P1。
 *
 * 每条都对应一个**会实际造成损失**的路径，且都不能靠类型系统发现：
 *   - 数据被覆盖 / 被误删
 *   - 凭据进日志 / 链接可重放
 *   - 状态永久卡死
 *   - 额度被假占用
 *
 * 优先用源码级断言：这类缺陷"修好了"但下轮又被改回去的代价太高，
 * 而每一条的行为测试都要拖真实 PG/Redis，运行成本远高于断言。
 * 例外：能纯函数化的部分（账期键、保留期保护判定）用真实行为断言。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const read = (path: string): string => readFileSync(join(repoRoot, path), 'utf8');

/** 剥注释：本仓库注释里大量出现「早期是 xxx」的反面示例，不剥会假阳性 */
function stripComments(source: string): string {
  let out = '';
  let state: 'code' | 'line' | 'block' | 'single' | 'double' | 'backtick' = 'code';
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i] ?? '';
    const next = source[i + 1] ?? '';
    if (ch === '\n') {
      if (state === 'line') state = 'code';
      out += ch;
      continue;
    }
    switch (state) {
      case 'code':
        if (ch === '/' && next === '/') {
          state = 'line';
          out += '  ';
          i += 1;
        } else if (ch === '/' && next === '*') {
          state = 'block';
          out += '  ';
          i += 1;
        } else {
          if (ch === "'") state = 'single';
          else if (ch === '"') state = 'double';
          else if (ch === '`') state = 'backtick';
          out += ch;
        }
        break;
      case 'line':
        out += ' ';
        break;
      case 'block':
        if (ch === '*' && next === '/') {
          state = 'code';
          out += '  ';
          i += 1;
        } else out += ' ';
        break;
      case 'single':
        out += ch;
        if (ch === '\\' && next !== '') {
          out += next;
          i += 1;
        } else if (ch === "'") state = 'code';
        break;
      case 'double':
        out += ch;
        if (ch === '\\' && next !== '') {
          out += next;
          i += 1;
        } else if (ch === '"') state = 'code';
        break;
      case 'backtick':
        out += ch;
        if (ch === '\\' && next !== '') {
          out += next;
          i += 1;
        } else if (ch === '`') state = 'code';
        break;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// P1-1 降级当天清理试用期内容
// ---------------------------------------------------------------------------

describe('P1-1 降级当天不能按 FREE 保留期清空试用内容', () => {
  const retention = stripComments(read('packages/db/src/retention.ts'));
  const lifecycle = stripComments(read('packages/db/src/subscription-lifecycle.ts'));
  const billingRun = stripComments(read('apps/worker/src/processors/billing-run.ts'));

  it('保留期清理识别降级保护窗口并跳过', () => {
    // 降级与清理在同一任务里相邻执行：先降 FREE、再按 FREE 的 7 天删。
    // 试用 14 天 > FREE 保留 7 天 → 降级当天就把 7 天前的内容删光。
    // ⚠️ 第六轮复审后改为每租户独立事务 + 行锁，判定抽到 inDowngradeGrace()
    expect(retention).toMatch(/DOWNGRADE_GRACE_DAYS/);
    expect(retention).toMatch(/inDowngradeGrace\(/);
    expect(retention).toMatch(/skippedInGrace/);
    expect(retention).toMatch(/'grace'/);
  });

  it('保护窗口内的租户不计入删除数（干跑也不计入）', () => {
    // grace 判定必须在读取 expiredDocs **之前**返回，才会完全不统计
    const graceIdx = retention.indexOf("return { kind: 'grace' }");
    const docsIdx = retention.indexOf('const expiredDocs = await tx.document.findMany');
    expect(graceIdx).toBeGreaterThan(0);
    expect(docsIdx).toBeGreaterThan(0);
    expect(graceIdx).toBeLessThan(docsIdx);
  });

  it('降级时写入 downgradedAt（否则保护窗口无从判断）', () => {
    expect(lifecycle).toMatch(/downgradedAt:\s*now/);
  });

  it('worker 把跳过数量写进日志（否则运营看不到"为什么没清理"）', () => {
    expect(billingRun).toMatch(/skippedInGrace/);
  });
});

// ---------------------------------------------------------------------------
// P1-2 降级写入覆盖同期升级
// ---------------------------------------------------------------------------

describe('P1-2 降级不得覆盖同期的升级/续费', () => {
  const lifecycle = stripComments(read('packages/db/src/subscription-lifecycle.ts'));

  it('用条件 updateMany 而不是按 tenantId 无条件 update', () => {
    /**
     * 无条件写会在"读候选 → 写降级"的窗口里把用户刚付过钱的升级覆盖回 FREE。
     * 用户扣了款、档位却是 FREE，且没有任何报错。
     */
    expect(lifecycle).toMatch(/tx\.subscription\.updateMany\(/);
    expect(lifecycle).not.toMatch(/tx\.subscription\.update\(\{/);
  });

  it('条件里同时校验 status / 到期时间 / 原档位', () => {
    const idx = lifecycle.indexOf('tx.subscription.updateMany(');
    const block = lifecycle.slice(idx, idx + 600);
    expect(block).toMatch(/status:\s*'TRIALING'/);
    expect(block).toMatch(/currentPeriodEnd:\s*\{\s*lte:\s*now\s*\}/);
    expect(block).toMatch(/planTier:\s*candidate\.planTier/);
  });

  it('命中 0 行时跳过（说明期间状态已变），不记成"已降级"', () => {
    expect(lifecycle).toMatch(/applied\.count === 0/);
    expect(lifecycle).toMatch(/continue;/);
  });

  it('租户表的冗余档位列同样带条件（避免覆盖升级写下的 PRO）', () => {
    const idx = lifecycle.indexOf('tx.tenant.updateMany(');
    const block = lifecycle.slice(idx, idx + 300);
    expect(block).toMatch(/planTier: candidate\.planTier/);
  });
});

// ---------------------------------------------------------------------------
// P1-3 刷新事务缺少租户上下文
// ---------------------------------------------------------------------------

describe('P1-3 刷新事务必须设置租户上下文', () => {
  const service = stripComments(read('apps/api/src/modules/auth/service.ts'));

  it('轮换事务内显式 set_config app.current_tenant', () => {
    /**
     * sessions 是全局表（无 RLS），但 memberships / tenants 是 FORCE RLS。
     * 用裸 prisma.$transaction 时 GUC 为空 → membership 查出 null →
     * 新 token 不带 tenantId → 每 15 分钟刷新就丢一次租户上下文。
     *
     * 而 owner 连接下 RLS 不生效，本地开发和单测永远看不到这个问题。
     */
    expect(service).toMatch(/set_config\('app\.current_tenant'/);
    expect(service).toMatch(/set_config\('app\.bypass_rls',\s*'off'/);
  });

  it('设置发生在读 membership **之前**', () => {
    const setIdx = service.indexOf("set_config('app.current_tenant'");
    const readIdx = service.indexOf('loadTenantMembershipWithTx(tx');
    expect(setIdx).toBeGreaterThan(0);
    expect(readIdx).toBeGreaterThan(0);
    expect(setIdx).toBeLessThan(readIdx);
  });
});

// ---------------------------------------------------------------------------
// P1-4 SMTP 失败时把凭据写进日志
// ---------------------------------------------------------------------------

describe('P1-4 邮件失败时不得把一次性凭据写进日志', () => {
  const mail = stripComments(read('apps/api/src/lib/mail.ts'));

  it('日志正文由显式开关控制，默认不记录', () => {
    /**
     * 早期无条件 `text: input.text`。生产 SMTP 抖一下，
     * 日志里就会出现完整重置链接 —— 谁重置了密码谁就有一小时有效的改密链接，
     * 而日志通常被采集进集中存储，保留期远长于 1 小时。
     */
    expect(mail).toMatch(/logBodyInDev/);
    expect(mail).toMatch(/MAIL_LOG_BODY/);
    // 必须是条件展开，不能裸写 text
    expect(mail).toMatch(/\.\.\.\(logBodyInDev \? \{ text: input\.text \} : \{\}\)/);
  });

  it('生产环境该开关无效', () => {
    expect(mail).toMatch(/NODE_ENV !== 'production'/);
  });
});

// ---------------------------------------------------------------------------
// P1-5 重置链接缺少一次性消费
// ---------------------------------------------------------------------------

describe('P1-5 改密后旧重置链接必须失效', () => {
  const service = stripComments(read('apps/api/src/modules/auth/service.ts'));
  const jwt = stripComments(read('apps/api/src/lib/jwt.ts'));
  const schema = read('packages/db/prisma/schema.prisma');
  const migration = read(
    'packages/db/prisma/migrations/20261130120000_downgrade_grace_and_reset_token/migration.sql',
  );

  it('校验 token 的签发时间与 passwordChangedAt', () => {
    expect(service).toMatch(/passwordChangedAt/);
    expect(service).toMatch(/issuedAt/);
    expect(service).toMatch(/reset_token_consumed/);
  });

  it('改密时写入 passwordChangedAt', () => {
    // ⚠️ 已从 update 改成条件 updateMany（CAS），且函数变长 → 不再用固定窗口
    const start = service.indexOf('export async function resetPassword');
    const fn = service.slice(start);
    expect(fn).toMatch(/passwordChangedAt:\s*new Date\(\)/);
    expect(fn).toMatch(/updateMany/);
  });

  it('verifyPurposeToken 返回 issuedAt，且缺 iat 时拒绝（不放行）', () => {
    expect(jwt).toMatch(/issuedAt:\s*new Date\(/);
    expect(jwt).toMatch(/purpose_missing_iat/);
    // 不能因为缺字段就静默放行 —— 那等于绕开一次性约束
    expect(jwt).not.toMatch(/payload\.iat \? \{ issuedAt/);
  });

  it('schema 与迁移都有该列（否则运行时 ColumnNotFound）', () => {
    expect(schema).toMatch(/passwordChangedAt\s+DateTime\?/);
    expect(migration).toMatch(/ADD COLUMN "password_changed_at"/);
  });
});

// ---------------------------------------------------------------------------
// P1-6 重投任务无法恢复 RUNNING
// ---------------------------------------------------------------------------

describe('P1-6 stalled 重投必须能接管 RUNNING', () => {
  const agentRun = stripComments(read('apps/worker/src/processors/agent-run.ts'));

  it('认领：可接管的状态是 QUEUED 与 RUNNING（靠 owner 而非时间）', () => {
    /**
     * ⚠️ 第六轮复审后判据已从"时间窗口"改为"owner 标记"：
     *   BullMQ 的锁在 processor 执行前就持有，而 startedAt 是首次写库时才写，
     *   两者错位导致任何时间阈值都无法同时满足"接住合法重投"和"不误抢活 job"。
     *   详见 round15e.test.ts。
     */
    const idx = agentRun.indexOf('tx.run.updateMany(');
    const block = agentRun.slice(idx, idx + 900);
    expect(block).toMatch(/status: \{ in: \['QUEUED', 'RUNNING'\] \}/);
    expect(block).toMatch(/claimedByJobId/);
  });

  it('仍有遗弃判定，不能无条件认领 RUNNING', () => {
    // 无条件认领会让两个 worker 并行跑同一个 run（重复计费 + 重复副作用）。
    // 现在要求 owner 为 null（从未认领）或等于本 job（自己崩溃前的重投）。
    const idx = agentRun.indexOf('tx.run.updateMany(');
    const block = agentRun.slice(idx, idx + 900);
    expect(block).toMatch(/claimedByJobId: null/);
    expect(block).toMatch(/claimedByJobId: job\.id/);
  });
});

// ---------------------------------------------------------------------------
// P1-7 审批续跑缺少额度检查
// ---------------------------------------------------------------------------

describe('P1-7 审批续跑必须过额度闸门', () => {
  const approval = stripComments(read('apps/api/src/modules/agents/approval-routes.ts'));
  const configConstants = stripComments(read('packages/config/src/constants.ts'));

  it('额度闸门在写 QUEUED 之前，且不在事务内申请第二条连接', () => {
    /**
     * ⚠️ 第六轮复审把预扣从"事务内"挪到了"事务外预检"：
     *   holdQuota → assertQuota 会独立查库（要另一条连接），
     *   而事务已持有 FOR UPDATE 行锁 —— 单连接池下互相等死（P2028）。
     *
     *   现在：事务外只读预检决定"要不要预扣" → 事务内只断言"该有时真的有"。
     *   真正要守的不变量有两个：
     *     1. 预扣发生在写 QUEUED 之前（402 时状态不变）
     *     2. 事务内**不再**出现 holdQuota
     */
    const precheckIdx = approval.indexOf('const precheck = await withTenant');
    const queuedIdx = approval.indexOf("status: 'QUEUED',");
    expect(precheckIdx).toBeGreaterThan(0);
    expect(queuedIdx).toBeGreaterThan(precheckIdx);

    // 事务内不能再调 holdQuota（那是死锁来源）
    const txStart = approval.indexOf('const result = await withTenant(tenantId, async (tx)');
    const txEnd = approval.indexOf('await enqueueResume(', txStart);
    const txBody = approval.slice(txStart, txEnd > txStart ? txEnd : txStart + 8000);
    expect(txBody).not.toMatch(/await holdQuota\(/);
  });

  it('预扣随 job 交给 worker 释放', () => {
    const start = approval.indexOf('async function enqueueResume');
    const end = approval.indexOf('\n}', start);
    const fn = approval.slice(start, end > start ? end : start + 2000);
    expect(fn).toMatch(/quotaHoldTokens: quota\.tokens/);
    expect(fn).toMatch(/quotaHoldKey: quota\.key/);
  });

  it('未提交审批时释放预扣（402 不留幽灵额度）', () => {
    // ⚠️ 必须兼容"根本没预扣"（reject / 审批即终点）—— 那种情况 held 为 null
    expect(approval).toMatch(/approvalCommitted/);
    expect(approval).toMatch(/if \(!approvalCommitted && held\) await held\.release\(\)/);
  });

  it('估算下限与 POST /runs 共用同一常量（避免两处口径漂移）', () => {
    expect(configConstants).toMatch(/RUN_ESTIMATED_TOKENS = 2_000/);
    const routes = stripComments(read('apps/api/src/modules/agents/routes.ts'));
    expect(routes).toMatch(/from '@orbit\/config'/);
    expect(routes).not.toMatch(/^const RUN_ESTIMATED_TOKENS/m);
  });
});

// ---------------------------------------------------------------------------
// P1-8 释放额度时重新计算账期
// ---------------------------------------------------------------------------

describe('P1-8 释放预扣必须用入队时的账期键', () => {
  const workerHold = stripComments(read('apps/worker/src/quota-hold.ts'));
  const apiHold = stripComments(read('apps/api/src/lib/quota-hold.ts'));
  const docService = stripComments(read('apps/api/src/modules/documents/service.ts'));
  const docRoutes = stripComments(read('apps/api/src/modules/documents/routes.ts'));
  const agentRoutes = stripComments(read('apps/api/src/modules/agents/routes.ts'));

  it('releaseQuotaHold 接受显式 key，优先于按当前时间重算', () => {
    /**
     * 1/31 23:59 入队（键 ...:202601）→ 2/1 00:01 完成。
     * 若按 now 重算成 ...:202602，DECR 打在不存在的键上，
     * 1 月的预扣只能等 15 分钟 TTL 回收 —— 额度被假占用。
     */
    expect(workerHold).toMatch(/holdKey\?: string/);
    expect(workerHold).toMatch(/holdKey \?\? quotaHoldKey\(tenantId\)/);
    expect(workerHold).toMatch(/quotaHoldKey\?: string/);
  });

  it('API 侧 QuotaHold 暴露 key 供入队时带出', () => {
    expect(apiHold).toMatch(/readonly key: string/);
    // 返回值里要真的带上
    expect(apiHold).toMatch(/^\s+key,$/m);
  });

  it('两条入队路径都把 key 放进 job data', () => {
    expect(docRoutes).toMatch(/quotaHoldKey: hold\.key/);
    expect(docService).toMatch(/quotaHoldKey: params\.quotaHoldKey/);
    expect(agentRoutes).toMatch(/quotaHoldKey: hold\.key/);
  });

  it('worker 的 job 类型声明了该字段（否则运行时不传递也不报错）', () => {
    expect(stripComments(read('apps/worker/src/processors/document-ingest.ts'))).toMatch(
      /quotaHoldKey\?/,
    );
    expect(stripComments(read('apps/worker/src/processors/agent-run.ts'))).toMatch(
      /quotaHoldKey\?/,
    );
    expect(stripComments(read('apps/worker/src/main.ts'))).toMatch(/quotaHoldKey\?/);
  });
});

// ---------------------------------------------------------------------------
// 跨 P1 的一致性：迁移必须包含两个新列
// ---------------------------------------------------------------------------

describe('迁移与 schema 同步', () => {
  const migration = read(
    'packages/db/prisma/migrations/20261130120000_downgrade_grace_and_reset_token/migration.sql',
  );
  const schema = read('packages/db/prisma/schema.prisma');

  it('subscriptions.downgraded_at', () => {
    expect(migration).toMatch(/ADD COLUMN "downgraded_at"/);
    expect(schema).toMatch(/downgradedAt\s+DateTime\?/);
  });

  it('users.password_changed_at', () => {
    expect(migration).toMatch(/ADD COLUMN "password_changed_at"/);
    expect(schema).toMatch(/passwordChangedAt\s+DateTime\?/);
  });
});
