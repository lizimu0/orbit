import {
  type BillingInput,
  billingPeriod,
  buildInvoiceNumber,
  calculateInvoice,
  DEFAULT_MARKUP,
  type InvoiceCalculation,
  previousMonth,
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
}

/** 读取单个租户的计费基础数据 */
async function loadTenantBillingRow(tenantId: string): Promise<TenantBillingRow | null> {
  const rows = await withBypass(
    async (tx) =>
      tx.$queryRaw<TenantBillingRow[]>`
      SELECT t.id, t.slug, t.plan_tier::text AS plan_tier,
             COALESCE(s.seats, 1) AS seats,
             p.monthly_usd::text AS monthly_usd,
             s.overrides
      FROM tenants t
      LEFT JOIN subscriptions s ON s.tenant_id = t.id
      LEFT JOIN plans p ON p.tier = COALESCE(s.plan_tier, t.plan_tier)
      WHERE t.id = ${tenantId}
      LIMIT 1
    `,
  );
  return rows[0] ?? null;
}

/** 列出所有活跃租户（供月结任务遍历） */
export async function listBillableTenants(): Promise<TenantBillingRow[]> {
  return withBypass(
    async (tx) =>
      tx.$queryRaw<TenantBillingRow[]>`
      SELECT t.id, t.slug, t.plan_tier::text AS plan_tier,
             COALESCE(s.seats, 1) AS seats,
             p.monthly_usd::text AS monthly_usd,
             s.overrides
      FROM tenants t
      LEFT JOIN subscriptions s ON s.tenant_id = t.id
      LEFT JOIN plans p ON p.tier = COALESCE(s.plan_tier, t.plan_tier)
      WHERE t.status = 'ACTIVE'
      ORDER BY t.id
    `,
  );
}

export type { TenantBillingRow };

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

  // --- 1) 幂等检查 ---
  const existing = await withTenant(tenantId, async (tx) =>
    tx.invoice.findFirst({
      where: { tenantId, periodStart: period.start },
      select: { id: true, number: true, totalUsd: true, lineItems: true },
    }),
  );

  if (existing) {
    return {
      created: false,
      reason: `该周期已出账（${existing.number}）`,
      invoiceId: existing.id,
      number: existing.number,
      totalUsd: Number(existing.totalUsd),
      lineItems: Array.isArray(existing.lineItems) ? existing.lineItems : [],
    };
  }

  // --- 2) 读取租户计费信息 ---
  const tenant = await loadTenantBillingRow(tenantId);
  if (!tenant) return { created: false, reason: '租户不存在' };

  // --- 3) 汇总用量 ---
  const usage = await withTenant(tenantId, async (tx) => {
    const byKind = await tx.usageDaily.groupBy({
      by: ['kind'],
      where: { tenantId, day: { gte: period.start, lt: period.end } },
      _sum: { quantity: true, costUsd: true },
    });

    return {
      totalCostUsd: byKind.reduce((sum, row) => sum + Number(row._sum.costUsd ?? 0), 0),
      byKind: byKind.map((row) => ({
        kind: row.kind,
        quantity: Number(row._sum.quantity ?? 0),
        costUsd: Number(row._sum.costUsd ?? 0),
      })),
    };
  });

  // --- 4) 计算账单 ---
  const planTier = (tenant.plan_tier as BillingInput['planTier']) ?? 'FREE';
  const monthlyUsd = tenant.monthly_usd !== null ? Number(tenant.monthly_usd) : 0;

  // TODO(M4): BYO 用量占比。当前未记录「哪次调用用了 BYO 密钥」，
  // 先按 0 处理（全部视为平台承担）。这会让 BYO 客户被多收模型费——
  // 已知缺陷，需要在 usage_events 增加 provider_credential_id 后修正。
  const overrides = (tenant.overrides ?? {}) as { overagePerMtokUsd?: number; taxRate?: number };

  const calculation = calculateInvoice({
    planTier,
    planMonthlyUsd: monthlyUsd,
    seats: Number(tenant.seats),
    markupMultiplier: DEFAULT_MARKUP[planTier] ?? 2.2,
    modelCostUsd: usage.totalCostUsd,
    byoUsageRatio: 0,
    ...(overrides.overagePerMtokUsd !== undefined
      ? { overagePerMtokUsd: overrides.overagePerMtokUsd }
      : {}),
    ...(overrides.taxRate !== undefined ? { taxRate: overrides.taxRate } : {}),
  });

  if (calculation.totalUsd <= 0) {
    return { created: false, reason: '应付为 0，无需出账', preview: calculation };
  }

  if (params.dryRun) {
    return { created: false, reason: '干跑模式，未写入', preview: calculation };
  }

  // --- 5) 写入（事务内保证 number 唯一） ---
  const invoice = await withTenant(
    tenantId,
    async (tx: TenantTx) => {
      const sequence = (await tx.invoice.count({ where: { tenantId } })) + 1;
      const number = buildInvoiceNumber({
        periodStart: period.start,
        tenantSlug: tenant.slug,
        sequence,
      });

      // 到期日：周期结束后 15 天
      const dueAt = new Date(period.end.getTime() + 15 * 24 * 3600 * 1000);

      return tx.invoice.create({
        data: {
          tenantId,
          number,
          status: 'OPEN',
          subtotalUsd: calculation.subtotalUsd,
          taxUsd: calculation.taxUsd,
          totalUsd: calculation.totalUsd,
          periodStart: period.start,
          periodEnd: period.end,
          lineItems: calculation.lineItems as never,
          dueAt,
        },
        select: { id: true, number: true, totalUsd: true, lineItems: true },
      });
    },
    { timeoutMs: 30_000 },
  );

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
  }).catch(() => undefined);

  return {
    created: true,
    invoiceId: invoice.id,
    number: invoice.number,
    totalUsd: Number(invoice.totalUsd),
    lineItems: Array.isArray(invoice.lineItems) ? invoice.lineItems : [],
  };
}

/** 上一个月 1 日（UTC）——月结任务的默认周期 */
export function lastMonthStart(now: Date = new Date()): Date {
  return previousMonth(now).start;
}

export { prisma };
