import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 第十二轮审查的 8 项修复回归测试。
 *
 * 全部是源码级断言 —— 这些缺陷都属于"某处少了一个条件 / 少传一个字段 /
 * 两个操作没在同一事务里"，行为测试很难覆盖（要构造并发、崩溃、RLS），
 * 源码断言能可靠防止改回去。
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

describe('P1-1: 超额计费必须采用合同额度（overrides）', () => {
  const billing = read('packages/db/src/billing-invoice.ts');

  it('合并 overrides.llmTokensPerMonth，而不是只看套餐默认额', () => {
    /**
     * 改回去会怎样：客户签了"5000 万 token 包干"的合同，
     * 管理员设了 overrides.llmTokensPerMonth = 50_000_000。
     *   - 配额校验（quota.ts 合并了 overrides）→ 放行
     *   - 出账却按套餐默认 200_000 算超额 → 4,980 万 token 全收超额费
     * 客户在合同额度内正常使用，却收到巨额超额账单。
     */
    expect(billing).toMatch(/const contractTokenLimit =/);
    expect(billing).toMatch(/overrides\.llmTokensPerMonth !== undefined/);
    expect(billing).toMatch(/usage\.platformTokens > contractTokenLimit/);
    // 旧实现（只看套餐额）不能残留
    expect(billing).not.toMatch(/planTokenLimit > 0 && usage\.platformTokens > planTokenLimit/);
  });

  it('overrides 类型包含 llmTokensPerMonth', () => {
    expect(billing).toMatch(/llmTokensPerMonth\?: number/);
  });

  it('-1 表示不限，仍然不收超额', () => {
    expect(billing).toMatch(/contractTokenLimit > 0/);
  });
});

describe('P1-2: 误作废的已收款账单必须被恢复', () => {
  const sql = read('packages/db/prisma/sql/09_invoice_partial_unique.sql');
  const body = stripComments(sql);

  it('有恢复逻辑：VOID + 收款痕迹 → PAID', () => {
    /**
     * 上一版脚本无条件作废所有重复项（含已收款的），且已部署出去过。
     * 只防"将来"不够 —— 已经处于错误状态的账单也要修回来。
     * 否则第 89 行的 `WHERE status <> 'VOID'` 永远排除它们，
     * 这些记录再也不会被任何逻辑碰到。
     */
    expect(body).toMatch(/SET status = 'PAID'/);
    expect(body).toMatch(/WHERE i\.status = 'VOID'/);
    expect(body).toMatch(/i\.paid_at IS NOT NULL OR i\.provider_ref IS NOT NULL/);
  });

  it('恢复前检查同周期是否已有有效账单（避免撞唯一索引）', () => {
    expect(body).toMatch(/AND NOT EXISTS \(/);
    expect(body).toMatch(/o\.status <> 'VOID'/);
  });

  it('无法自动恢复的情况要 WARNING 提示人工核对', () => {
    expect(body).toMatch(/RAISE WARNING/);
    expect(body).toMatch(/未自动恢复/);
  });
});

describe('P1-3: 上一审批的迟到重试不能放行下一审批', () => {
  const routes = read('apps/api/src/modules/agents/approval-routes.ts');

  it('请求 schema 强制要求 expectedApprovalSeq（不允许省略）', () => {
    /**
     * 做成可选时"不传就放行"，保护只在客户端愿意配合时生效 ——
     * 而忘记传恰恰是最容易发生的（新增调用方、复制粘贴旧代码）。
     * 安全开关不该有"不传就安全降级"的默认值。
     */
    expect(routes).toMatch(/expectedApprovalSeq: z\.number\(\)\.int\(\)\.min\(1\),/);
    expect(routes).not.toMatch(
      /expectedApprovalSeq: z\.number\(\)\.int\(\)\.min\(1\)\.optional\(\)/,
    );
  });

  it('前端与服务端都传/校验了这个字段', () => {
    const webApi = read('apps/web/src/lib/agent-api.ts');
    const webPage = read('apps/web/src/app/(dashboard)/runs/runs-view.tsx');
    const runRoutes = read('apps/api/src/modules/agents/routes.ts');
    // 前端必须传
    expect(webApi).toMatch(/expectedApprovalSeq: number;/);
    expect(webPage).toMatch(/expectedApprovalSeq: run\.approvalSeq \+ 1/);
    // 服务端 run 详情必须暴露 approvalSeq，否则前端无从计算
    expect(runRoutes).toMatch(/approvalSeq: z\.number\(\)\.int\(\)\.min\(0\)/);
    expect(runRoutes).toMatch(/approvalSeq: run\.approvalSeq/);
  });

  it('比较 run.approvalSeq 并拒绝过期请求（409）', () => {
    /**
     * 改回去会怎样：节点 1 审批通过后 Worker 走到节点 2 再次挂起，
     * 节点 1 的迟到重试到达 —— 状态确实是 AWAITING_APPROVAL，
     * 于是**节点 2 未经任何人确认就被放行**，后续工具/模型调用全部执行。
     */
    expect(routes).toMatch(/run\.approvalSeq >= expectedApprovalSeq/);
    expect(routes).toMatch(/APPROVAL_ALREADY_DECIDED/);
    expect(routes).toMatch(/409/);
  });

  it('响应回传 approvalSeq，供下次请求带回', () => {
    expect(routes).toMatch(/approvalSeq: z\.number\(\)\.int\(\)\.min\(0\)/);
    // 所有 code path 都要带上
    const returns = routes.match(/return \{[^}]*deduplicated[^}]*\}/g) ?? [];
    expect(returns.length).toBeGreaterThan(0);
    for (const r of returns) {
      expect(r, `return 语句缺少 approvalSeq: ${r.slice(0, 80)}`).toMatch(/approvalSeq/);
    }
  });
});

describe('P1-4: 写终态失败不能让 run 卡在 RUNNING', () => {
  const worker = read('apps/worker/src/processors/agent-run.ts');

  it('failRun 有重试与指数退避', () => {
    /**
     * 改回去会怎样：数据库中断（连接池耗尽 / PG 重启）时 failRun 自己也失败，
     * 只留一行日志 → run 永久卡在 RUNNING。而最需要兜底的场景
     * 恰恰是它最容易失败的时候。
     */
    expect(worker).toMatch(/const MAX_ATTEMPTS = \d+/);
    expect(worker).toMatch(/for \(let attempt = 0; attempt < MAX_ATTEMPTS; attempt \+= 1\)/);
    expect(worker).toMatch(/500 \* 2 \*\* attempt/);
  });

  it('最终失败抛 RunPersistError 让 BullMQ 记录 job 失败', () => {
    expect(worker).toMatch(/throw new RunPersistError/);
    expect(worker).toMatch(/export class RunPersistError extends Error/);
  });

  it('不再静默吞掉（旧实现的 .catch() 只剩日志）', () => {
    expect(worker).not.toMatch(
      /\}\)\.catch\(\(error: unknown\) => \{\s*logger\.error\(\{ err: error, runId \}, '标记 run 失败状态时出错'\)/,
    );
  });
});

describe('P1-5: 抢占与换发必须在同一事务', () => {
  const service = read('apps/api/src/modules/auth/service.ts');

  it('轮换包在 prisma.$transaction 里', () => {
    /**
     * 改回去会怎样：updateMany（撤销旧会话）与 create（建新会话）
     * 各自提交。中间任何中断（崩溃 / 连接池耗尽 / 滚动重启）都会留下
     * "旧会话已撤销、新会话不存在" —— 用户此后每次刷新都 401。
     */
    expect(service).toMatch(/const rotated = await prisma\.\$transaction\(async \(tx\) => \{/);
    expect(service).toMatch(/tx\.session\.updateMany\(/);
    expect(service).toMatch(
      /createSessionAndTokens\(\s*session\.userId,\s*tenant,\s*meta,\s*session\.familyId,\s*tx\s*\)/,
    );
  });

  it('抢占失败时不动家族（返回 null 而非撤销）', () => {
    const idx = service.indexOf('if (claimed.count !== 1) return null;');
    expect(idx).toBeGreaterThan(0);
    /**
     * 只检查**代码**，不检查注释 —— 这里的大段注释正好在解释
     * "为什么不能 revokeFamily"，含该词是正常的。
     */
    const block = stripComments(service.slice(Math.max(0, idx - 400), idx + 400));
    expect(block).not.toMatch(/revokeFamily/);
  });

  it('createSessionAndTokens 支持注入事务', () => {
    expect(service).toMatch(/tx\?: Prisma\.TransactionClient/);
    expect(service).toMatch(/const db = tx \?\? prisma;/);
  });
});

describe('P2-1: Agent 检索失败不能在事务内重试向量', () => {
  const worker = read('apps/worker/src/processors/agent-run.ts');

  it('检索节点传 skipVectorOnMissingQueryVector', () => {
    /**
     * chat 路径上一轮已修，worker 的检索节点漏了 ——
     * 同样的坑：事务内调外部 HTTP，占连接 60s、撞 15s 超时。
     */
    expect(worker).toMatch(/skipVectorOnMissingQueryVector: true/);
  });
});

describe('P2-2: embedding 的 priced 标记必须真正传递', () => {
  const chat = read('apps/api/src/modules/chat/service.ts');

  it('embeddingUsage 带上 priced（现在是必填字段，漏传编译失败）', () => {
    /**
     * 第十二轮的缺陷：类型里 `priced?:` 可选、构造点没传 →
     * 恒 undefined → 恒 false → 所有 embedding 都被标成"未定价"。
     *
     * 第十三轮把 `EmbeddingUsage.priced` 改成**必填**：
     * 漏传不再是运行时问题，而是 `TS2741`。实测删掉该行 tsc 立刻报错。
     */
    expect(chat).toMatch(/priced: embedded\.priced,/);
    // 类型层：必填而非可选
    expect(chat).toMatch(/export interface EmbeddingUsage \{[\s\S]*?priced: boolean;/);
    expect(chat).not.toMatch(/priced\?: boolean/);
  });

  it('两处 priced 都是必填，且内部结构统一引用单一类型', () => {
    /**
     * "字段定义了两处、其中一处漏传"是这类缺陷的根源。
     *
     * 现在有两个**语义不同**的类型，都必填：
     *   · `QueryEmbedding`  —— 注入接口的返回（外部实现必须给出结论）
     *   · `EmbeddingUsage`  —— 内部传递的结构
     * 而 handler / persistAssistantTurn 的参数都引用 `EmbeddingUsage`，
     * 不再各写一份对象字面量（那正是漏传的温床）。
     */
    expect(chat).not.toMatch(/priced\?: boolean/);
    // 内部结构被统一引用，而不是在多处重复展开
    expect(chat).toMatch(/embeddingUsage\?: EmbeddingUsage;/g);
    expect(chat).toMatch(/export interface EmbeddingUsage \{/);
  });

  it('记账处仍用真实标记，不硬编码', () => {
    expect(chat).toMatch(/priced: params\.embeddingUsage\.priced === true/);
  });
});

describe('P2-3: 审计回填不能 UPDATE（append-only 触发器会拒）', () => {
  const sql = read('packages/db/prisma/sql/08_backfill_platform_audit.sql');
  const body = stripComments(sql);

  it('**必须是 DO NOTHING** —— `platform_audit_logs` 有 BEFORE UPDATE 触发器', () => {
    /**
     * ── 这里曾经"修错过"（第十三轮 P1-3）──
     *
     *   第十二轮为了解决"旧记录 target_tenant_id 永远补不上"，
     *   把 `DO NOTHING` 改成了 `DO UPDATE`。
     *
     *   但 `platform_audit_logs` 上有：
     *     CREATE TRIGGER platform_audit_logs_append_only
     *       BEFORE DELETE OR UPDATE ON platform_audit_logs
     *       FOR EACH ROW EXECUTE FUNCTION app.reject_mutation();
     *
     *   实测报错：
     *     ERROR: table platform_audit_logs is append-only, UPDATE is not allowed
     *
     *   而 `sql:apply` 每次部署都重放这个脚本 ——
     *   于是**每次部署都会失败**，整个服务起不来。
     *
     *   一个"补字段"的好意变成了 P0：平台审计的防篡改
     *   比"归属字段补全"重要得多，不该为补字段去关掉触发器。
     */
    expect(body).toMatch(/ON CONFLICT \("id"\) DO NOTHING/);
    expect(body).not.toMatch(/DO UPDATE/);
  });

  it('无法自动修正的记录要 WARNING 报出来（只报不修）', () => {
    // 静默当它不存在是最坏的选择：运维永远不知道有多少条要人工核对
    expect(body).toMatch(/RAISE WARNING/);
    expect(body).toMatch(/target_tenant_id 为空/);
  });
});
