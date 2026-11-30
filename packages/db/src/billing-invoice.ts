import {
  type BillingInput,
  billingPeriod,
  buildInvoiceNumber,
  calculateInvoice,
  DEFAULT_MARKUP,
  DEFAULT_OVERAGE_PER_MTOK,
  type InvoiceCalculation,
  previousMonth,
  round6,
} from './billing-calc.js';
import { prisma, type TenantTx, withBypass, withTenant } from './index.js';

/**
 * 账单生成（数据库层）。
 *
 * 为什么放在 @orbit/db 而不是 worker：
 *   1. api 的手工出账接口也要用它——跨应用 import 会造成构建耦合
 *      （api 不该依赖 worker 的源码树）；
 *   2. 它只操作数据库与纯计算，没有外部副作用，属于「数据访问层」职责；
 *   3. worker 的月结任务只是**遍历租户**再调用这里，遍历逻辑留在 worker。
 *
 * 核心不变量：
 *   - **幂等**：同租户同周期只生成一张账单（先查后写）
 *   - **不可变**：写入后 lineItems 是快照，不提供修改入口
 *   - **可审计**：出账后写 audit_logs（append-only）
 */

export interface GenerateInvoiceParams {
  tenantId: string;
  /** 周期所属月份（任意日期，内部会规整到该月 1 日） */
  periodStart: Date;
  /** 干跑：只计算不写库 */
  dryRun?: boolean;
}

export interface GenerateInvoiceResult {
  created: boolean;
  reason?: string;
  invoiceId?: string;
  number?: string;
  totalUsd?: number;
  lineItems?: unknown[];
  /** 干跑或未创建时给出计算明细，便于核对 */
  preview?: InvoiceCalculation;
}

interface TenantBillingRow {
  id: string;
  slug: string;
  plan_tier: string;
  seats: number;
  monthly_usd: string | null;
  overrides: Record<string, unknown> | null;
  /**
   * 订阅状态（SubscriptionStatus 的文本形式）。
   *
   * ⚠️ 必须读它来决定**是否收月租**（P1-6）。
   * 早期完全没读：TRIALING / CANCELED / INCOMPLETE 的订阅每月照收全额月费。
   */
  subscription_status: string | null;
  /** 套餐内含的 token 额度（-1 表示不限，NULL 表示无套餐记录） */
  plan_token_limit: string | null;
}

/** 读取单个租户的计费基础数据 */
async function loadTenantBillingRow(tenantId: string): Promise<TenantBillingRow | null> {
  const rows = await withBypass(
    async (tx) =>
      tx.$queryRaw<TenantBillingRow[]>`
      SELECT t.id, t.slug,
             -- ⚠️ 套餐以**订阅**为准：租户升级后 t.plan_tier 可能没同步，
             --    按它计费会一直按旧套餐收钱（真实 bug）。
             COALESCE(s.plan_tier, t.plan_tier)::text AS plan_tier,
             COALESCE(s.seats, 1) AS seats,
             p.monthly_usd::text AS monthly_usd,
             s.overrides,
             -- ⚠️ 订阅状态必须带出来（P1-6）：决定是否收月租
             s.status::text AS subscription_status,
             (p.limits->>'llmTokensPerMonth') AS plan_token_limit
      FROM tenants t
      LEFT JOIN subscriptions s ON s.tenant_id = t.id
      LEFT JOIN plans p ON p.tier = COALESCE(s.plan_tier, t.plan_tier)
      WHERE t.id = ${tenantId}
      LIMIT 1
    `,
  );
  return rows[0] ?? null;
}

/**
 * 列出所有应出账的租户（供月结任务遍历）。
 *
 * ⚠️ **必须包含已停用（SUSPENDED）的租户。**
 *
 * 早期版本只取 status = 'ACTIVE'，导致：
 *   租户在本月产生了用量 → 中途被停用 → 出账时被跳过
 *   → 这部分成本永远不会出账，平台直接损失收入。
 *
 * 停用只是「不能再调用」，不是「不必付已经用掉的」。
 *
 * DELETED 才排除：那是彻底注销，通常会走单独的结算流程
 * （且 deletedAt 会有记录，便于事后追查）。
 */
export async function listBillableTenants(): Promise<TenantBillingRow[]> {
  return withBypass(
    async (tx) =>
      tx.$queryRaw<TenantBillingRow[]>`
      SELECT t.id, t.slug,
             -- ⚠️ 套餐以**订阅**为准：租户升级后 t.plan_tier 可能没同步，
             --    按它计费会一直按旧套餐收钱（真实 bug）。
             COALESCE(s.plan_tier, t.plan_tier)::text AS plan_tier,
             COALESCE(s.seats, 1) AS seats,
             p.monthly_usd::text AS monthly_usd,
             s.overrides,
             s.status::text AS subscription_status,
             (p.limits->>'llmTokensPerMonth') AS plan_token_limit
      FROM tenants t
      LEFT JOIN subscriptions s ON s.tenant_id = t.id
      LEFT JOIN plans p ON p.tier = COALESCE(s.plan_tier, t.plan_tier)
      WHERE t.status IN ('ACTIVE', 'SUSPENDED')
      ORDER BY t.id
    `,
  );
}

export type { TenantBillingRow };

const invoiceSummary = { id: true, number: true, totalUsd: true, lineItems: true } as const;

/**
 * 查该周期是否已有**有效**账单。
 *
 * ⚠️ **必须排除 VOID（P1-6）。**
 *
 *   作废（VOID）的含义是「这张账单算错了，作废重开」。
 *   早期这里不排除 VOID：一旦误出账后作废，该周期**永远无法重新出账**
 *   （幂等检查每次都命中那张废单）—— 那一个月的收入就彻底丢了。
 *
 *   部分唯一索引也应按 `status <> 'VOID'` 建（见 sql/09_invoice_partial_unique.sql），
 *   保证同一周期只能有一张**有效**账单，同时允许保留多张作废记录用于审计。
 */
function findPeriodInvoice(tx: TenantTx, tenantId: string, periodStart: Date) {
  return tx.invoice.findFirst({
    where: { tenantId, periodStart, status: { not: 'VOID' } },
    select: invoiceSummary,
  });
}

function existingInvoiceResult(
  invoice: NonNullable<Awaited<ReturnType<typeof findPeriodInvoice>>>,
): GenerateInvoiceResult {
  return {
    created: false,
    reason: `该周期已出账（${invoice.number}）`,
    invoiceId: invoice.id,
    number: invoice.number,
    totalUsd: Number(invoice.totalUsd),
    lineItems: Array.isArray(invoice.lineItems) ? invoice.lineItems : [],
  };
}

/**
 * 为单个租户生成账单。
 *
 * 幂等与不可变性由这里保证——所有调用方（月结任务 / 手工接口）
 * 都走同一个入口，不会各自实现出不同的行为。
 */
export async function generateInvoice(
  params: GenerateInvoiceParams,
): Promise<GenerateInvoiceResult> {
  const period = billingPeriod(params.periodStart);
  const { tenantId } = params;

  /**
   * ⚠️ **未结束的周期不允许正式出账（只能 dryRun）。**
   *
   * 这是收入漏洞的根本防线，必须在函数层强制，不能只靠路由权限：
   *   账单一旦生成就是**不可变**的（幂等：同周期再有请求会返回已存在的那张）。
   *   若允许给「当月」或「未来月」出账，先开一张模型费为 $0 的账单，
   *   当月后续产生的全部平台模型费用在月结时都会命中 findPeriodInvoice
   *   而被永久跳过 —— 等于免费用模型，且没有任何报错。
   *
   * 实测路径：PRO 租户月初调用 POST /v1/billing/invoices 即可锁定当月。
   */
  if (!params.dryRun && period.end.getTime() > Date.now()) {
    return {
      created: false,
      reason:
        `计费周期尚未结束（${period.start.toISOString().slice(0, 10)} ~ ` +
        `${period.end.toISOString().slice(0, 10)}），不能正式出账。` +
        '可用 dryRun=true 预览金额。',
    };
  }

  // --- 1) 幂等检查 ---
  const existing = await withTenant(tenantId, async (tx) =>
    findPeriodInvoice(tx, tenantId, period.start),
  );

  if (existing) return existingInvoiceResult(existing);

  // --- 2) 读取租户计费信息 ---
  const tenant = await loadTenantBillingRow(tenantId);
  if (!tenant) return { created: false, reason: '租户不存在' };

  // 账单从计费事实取数，避免月结先于看板用量汇总时少收。
  const usage = await withTenant(tenantId, async (tx) => {
    const byKindAndSource = await tx.usageEvent.groupBy({
      by: ['kind', 'credentialSource'],
      where: { tenantId, occurredAt: { gte: period.start, lt: period.end } },
      _sum: { quantity: true, costUsd: true },
    });

    const platformCostUsd = byKindAndSource
      .filter((row) => row.credentialSource === 'PLATFORM')
      .reduce((sum, row) => sum + Number(row._sum.costUsd ?? 0), 0);

    const byoCostUsd = byKindAndSource
      .filter((row) => row.credentialSource === 'BYO')
      .reduce((sum, row) => sum + Number(row._sum.costUsd ?? 0), 0);

    const totalCostUsd = platformCostUsd + byoCostUsd;

    /**
     * 本期 token 总量（用于超额计费）。
     *
     * 口径与配额校验一致：输入 + 输出 + 缓存 + 嵌入。
     * 早期没算这个，导致 `calculateInvoice` 的 `overageTokens` 从未被传入，
     * **超额费用恒为 0** —— 套餐额度用完后继续免费用模型。
     */
    const TOKEN_KINDS = new Set([
      'LLM_INPUT_TOKENS',
      'LLM_OUTPUT_TOKENS',
      'LLM_CACHED_TOKENS',
      'EMBEDDING_TOKENS',
    ]);
    const sumTokens = (filterBySource: boolean): number =>
      byKindAndSource
        .filter((row) => TOKEN_KINDS.has(row.kind))
        .filter((row) => !filterBySource || row.credentialSource === 'PLATFORM')
        .reduce((sum, row) => sum + Number(row._sum.quantity ?? 0), 0);

    /**
     * ⚠️ **平台侧 token 与总量必须分开算（P1-2）。**
     *
     *   超额费的本质是「平台垫付了模型成本、要在这部分上加价回收」。
     *   而 BYO 用量的模型费是客户**直接付给供应商**的 ——
     *   平台既没垫付、也就没有理由再收一遍超额费。
     *
     *   早期用不区分 `credentialSource` 的 `totalTokens` 计算超额：
     *   一个全部走 BYO 密钥的租户，只要 token 数超过套餐额度，
     *   就会被收超额费 —— 而那些 token 平台一分钱没花。
     *
     *   配额（`apps/api/src/lib/quota.ts`）仍然按**总量**算，
     *   因为平台确实要为 BYO 请求付出调度、检索与存储成本。
     *   两件事的口径不同，是有意为之，不是不一致。
     */
    const totalTokens = sumTokens(false);
    const platformTokens = sumTokens(true);

    return {
      platformCostUsd,
      byoCostUsd,
      totalCostUsd,
      totalTokens,
      /**
       * 参与超额计费的 token 数。
       *
       * 只看 PLATFORM 来源；若该周期完全没有平台侧用量，
       * 意味着超额费应为 0（即使总量很大）。
       */
      platformTokens,
      byKind: byKindAndSource.map((row) => ({
        kind: row.kind,
        credentialSource: row.credentialSource,
        quantity: Number(row._sum.quantity ?? 0),
        costUsd: Number(row._sum.costUsd ?? 0),
      })),
    };
  });

  // --- 4) 计算账单 ---
  const planTier = (tenant.plan_tier as BillingInput['planTier']) ?? 'FREE';

  /**
   * ⚠️ **只有 ACTIVE 订阅才收月租（P1-6）。**
   *
   * 早期无条件按 `plans.monthly_usd` 收：
   *   - TRIALING（试用期）：**在试用期就收了全额月费**
   *   - CANCELED（已取消）：取消后每月继续收
   *   - INCOMPLETE / PAST_DUE：付款未完成仍照收
   *
   * 这几类都是"不该收月租"的状态。
   * 注意：**用量费照收** —— 已经消耗的模型成本与订阅状态无关。
   *
   * 没有任何订阅记录（LEFT JOIN 出 NULL）时也按不收月租处理：
   * 那意味着租户从未订阅，收月费没有依据。
   */
  const subscriptionStatus = tenant.subscription_status;
  const chargesMonthlyFee = subscriptionStatus === 'ACTIVE';
  const monthlyUsd =
    chargesMonthlyFee && tenant.monthly_usd !== null ? Number(tenant.monthly_usd) : 0;

  const overrides = (tenant.overrides ?? {}) as {
    overagePerMtokUsd?: number;
    taxRate?: number;
    /**
     * 合同谈定的 token 额度（覆盖套餐默认）。
     *
     * 与 `apps/api/src/lib/quota.ts` 的 `normalizePlanLimits` 同源 ——
     * 那里用它做配额校验，这里用它算出账额度。两处若不一致，
     * 就会出现"配额放行但账单收超额"（第十二轮 P1-1）。
     */
    llmTokensPerMonth?: number;
  };

  /**
   * 超额 token 量 = 本期**平台侧** token − **有效额度**。
   *
   * ⚠️ 早期完全没接线：`calculateInvoice` 支持 `overageTokens`，
   *   但**唯一的调用方从未传它**（只有单测传），于是超额费恒为 0 ——
   *   套餐额度用完后继续免费用模型，平台白扛成本。
   *
   * ⚠️ **必须用 `platformTokens` 而不是 `totalTokens`（第十一轮 P1-2）。**
   *   BYO 用量的模型费由客户直接付给供应商，平台没有垫付，
   *   再收一遍超额费就是重复收费。
   *
   * ⚠️ **必须合并 `overrides` 里的合同额度（第十二轮 P1-1）。**
   *
   *   早期只读 `plans.limits.llmTokensPerMonth`（套餐默认额），
   *   完全忽略 `subscriptions.overrides.llmTokensPerMonth` ——
   *   而后者才是**合同谈定的额度**。
   *
   *   后果非常具体：客户签了一份"5000 万 token 包干"的合同，
   *   平台管理员把 `overrides.llmTokensPerMonth` 设成 50_000_000。
   *   于是：
   *     - 配额校验（`apps/api/src/lib/quota.ts`）用合并后的额度 → 放行
   *     - 出账时却按套餐默认的 200,000 算超额 → 4,980 万 token 全按超额收费
   *   客户在合同额度内正常使用，却收到一张巨额超额账单。
   *
   *   两处口径必须同源：`quota.ts` 的 `normalizePlanLimits(overrides, base)`
   *   已经这么做了，这里必须对齐，否则"限制"和"收费"用的是两套额度。
   *
   *   语义约定（与 quota.ts 一致）：
   *     · 缺省 → 用套餐默认
   *     · -1   → 不限，不收超额
   *     · 0    → 额度为 0（任何用量都算超额）
   */
  const contractTokenLimit =
    overrides.llmTokensPerMonth !== undefined && Number.isFinite(overrides.llmTokensPerMonth)
      ? overrides.llmTokensPerMonth
      : tenant.plan_token_limit === null
        ? -1
        : Number(tenant.plan_token_limit);

  /**
   * 超额 token 量。
   *
   * ⚠️ **判据是 `>= 0`，不是 `> 0`（第十三轮 P2-3）。**
   *
   *   语义约定（与 `quota.ts` 的 `normalizePlanLimits` 一致）：
   *     · 缺省 → 用套餐默认
   *     · -1   → 不限，不收超额
   *     · 0    → **额度为 0**：任何用量都算超额
   *
   *   早期写的是 `contractTokenLimit > 0` —— 于是额度 0 被当成"没有额度"，
   *   `overageTokens` 恒为 0：客户合同额度是 0（试用、纯 BYO、
   *   或明确约定"全部按量计费"）时，**整月的用量一分超额费都不收**。
   *   这与上面注释里写的语义完全相反。
   *
   *   现在用 `>= 0`：额度 0 时 `platformTokens - 0` 全量计入超额。
   *   负数（只有 -1 有意义）仍然不收。
   */
  const overageTokens =
    contractTokenLimit >= 0 && usage.platformTokens > contractTokenLimit
      ? usage.platformTokens - contractTokenLimit
      : 0;

  // BYO 占比由真实数据算出，而不是猜测。
  // 若该周期完全没有用量，占比无意义（0 即可，账单里也不会有模型费项）。
  const byoUsageRatio = usage.totalCostUsd > 0 ? usage.byoCostUsd / usage.totalCostUsd : 0;

  const billingInput: BillingInput = {
    planTier,
    planMonthlyUsd: monthlyUsd,
    seats: Number(tenant.seats),
    markupMultiplier: DEFAULT_MARKUP[planTier] ?? 2.2,
    modelCostUsd: usage.totalCostUsd,
    byoUsageRatio,
    ...(overageTokens > 0 ? { overageTokens } : {}),
    /**
     * 超额单价：订阅覆盖优先，否则用套餐默认。
     *
     * ⚠️ 早期只读 `overrides`（手工配置项，默认没有），
     * 导致 `calculateInvoice` 的第二个必要条件也不满足 ——
     * 即使 overageTokens 有值，超额费仍然为 0。
     */
    overagePerMtokUsd: overrides.overagePerMtokUsd ?? DEFAULT_OVERAGE_PER_MTOK[planTier] ?? 0,
    ...(overrides.taxRate !== undefined ? { taxRate: overrides.taxRate } : {}),
  };

  const gross = calculateInvoice(billingInput);
  if (gross.totalUsd <= 0) {
    return { created: false, reason: '应付为 0，无需出账', preview: gross };
  }

  /**
   * 预付费余额。出账时抵扣，并写一条 CONSUME。
   *
   * 余额读在锁内再做一次：两个月结同时跑时，不能都按同一份余额抵扣。
   * 干跑只读不写，用锁外的数做预览即可。
   */
  const previewBalance = await readCreditBalance(tenantId);
  const preview = calculateInvoice({
    ...billingInput,
    ...(previewBalance > 0 ? { creditAmountUsd: previewBalance } : {}),
  });

  if (params.dryRun) {
    return { created: false, reason: '干跑模式，未写入', preview };
  }

  // 串行化同一租户的出账，避免手动出账和月结同时生成一张账单。
  const { invoice, created, calculation } = await withTenant(
    tenantId,
    async (tx: TenantTx) => {
      await tx.$queryRaw`SELECT id FROM tenants WHERE id = ${tenantId} FOR UPDATE`;
      const existing = await findPeriodInvoice(tx, tenantId, period.start);
      if (existing) return { invoice: existing, created: false, calculation: preview };

      const balance = await readCreditBalance(tenantId, tx);
      const calculation = calculateInvoice({
        ...billingInput,
        ...(balance > 0 ? { creditAmountUsd: balance } : {}),
      });
      const applied = creditApplied(calculation);
      const settledByCredit = calculation.totalUsd <= 0;

      const sequence = (await tx.invoice.count({ where: { tenantId } })) + 1;
      const number = buildInvoiceNumber({
        periodStart: period.start,
        tenantSlug: tenant.slug,
        tenantId,
        sequence,
      });

      // 到期日：周期结束后 15 天
      const dueAt = new Date(period.end.getTime() + 15 * 24 * 3600 * 1000);

      const createdInvoice = await tx.invoice.create({
        data: {
          tenantId,
          number,
          status: settledByCredit ? 'PAID' : 'OPEN',
          subtotalUsd: calculation.subtotalUsd,
          taxUsd: calculation.taxUsd,
          totalUsd: calculation.totalUsd,
          periodStart: period.start,
          periodEnd: period.end,
          lineItems: calculation.lineItems as never,
          dueAt,
          ...(settledByCredit ? { paidAt: new Date() } : {}),
        },
        select: invoiceSummary,
      });

      if (applied > 0) {
        await tx.creditLedger.create({
          data: {
            tenantId,
            type: 'CONSUME',
            deltaUsd: -applied,
            balanceAfterUsd: round6(balance - applied),
            reason: `抵扣账单 ${number}`,
            refId: createdInvoice.id,
          },
        });
      }

      return { invoice: createdInvoice, created: true, calculation };
    },
    { timeoutMs: 30_000 },
  );
  if (!created) return existingInvoiceResult(invoice);

  // --- 6) 审计（append-only） ---
  // 失败不影响账单本身：账单已写入，重复出账比缺审计更糟
  await withTenant(tenantId, async (tx) => {
    await tx.auditLog.create({
      data: {
        tenantId,
        actorType: 'system',
        action: 'invoice.generated',
        resourceType: 'invoice',
        resourceId: invoice.id,
        after: {
          periodStart: period.start.toISOString(),
          periodEnd: period.end.toISOString(),
          usageByKind: usage.byKind,
          calculation,
        } as never,
      },
    });
  }).catch((error: unknown) => {
    // 审计失败不能回滚账单（账单已写入，重复出账更糟），
    // 但**必须留下痕迹**：出账是财务事件，缺审计记录在合规审计时是硬伤。
    // 日志里带 invoiceId，运维可据此补写审计。
    console.error(
      JSON.stringify({
        level: 'error',
        msg: '账单审计写入失败（账单已生成，需补写审计）',
        invoiceId: invoice.id,
        tenantId,
        err: error instanceof Error ? error.message : String(error),
      }),
    );
  });

  return {
    created: true,
    invoiceId: invoice.id,
    number: invoice.number,
    totalUsd: Number(invoice.totalUsd),
    lineItems: Array.isArray(invoice.lineItems) ? invoice.lineItems : [],
  };
}

function creditApplied(calculation: InvoiceCalculation): number {
  const line = calculation.lineItems.find((item) => item.kind === 'discount');
  return line ? Math.abs(line.amountUsd) : 0;
}

async function readCreditBalance(tenantId: string, tx?: TenantTx): Promise<number> {
  const sum = async (db: TenantTx) => {
    const row = await db.creditLedger.aggregate({
      where: { tenantId },
      _sum: { deltaUsd: true },
    });
    return Number(row._sum.deltaUsd ?? 0);
  };
  const balance = tx ? await sum(tx) : await withTenant(tenantId, sum);
  return Math.max(balance, 0);
}

/** 上一个月 1 日（UTC）——月结任务的默认周期 */
export function lastMonthStart(now: Date = new Date()): Date {
  return previousMonth(now).start;
}

export { prisma };
