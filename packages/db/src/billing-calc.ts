/**
 * 账单计算（纯逻辑，不碰数据库）。
 *
 * 这是**金融计算**，所以三条原则必须守住：
 *
 * 1. **可复现**：同样的输入必得同样的输出。所有中间值都保留在明细里，
 *    客户质疑时能逐项复算。
 *
 * 2. **不丢精度**：金额全程用「分」（整数）或 6 位小数，绝不中途 round 成整数。
 *    最终汇总才 round 到 2 位（银行惯例）。
 *
 * 3. **明细可审计**：每一项（模型费 / 席位费 / 超额费）都单独列出，
 *    而不是只给一个总数——否则客户无法核对。
 */

/** 账单明细项 */
export interface LineItem {
  /** 明细类型，便于程序分类与前端图标 */
  kind: 'subscription' | 'model_usage' | 'overage' | 'discount' | 'adjustment';
  description: string;
  /** 数量（token 数 / 席位数），用于展示「怎么算出来的」 */
  quantity?: number;
  /** 单价（USD），与 quantity 相乘得金额 */
  unitPrice?: number;
  /** 金额（USD，2 位小数） */
  amountUsd: number;
  /** 附加明细（如按模型拆分） */
  details?: Record<string, unknown>;
}

export interface InvoiceCalculation {
  subtotalUsd: number;
  taxUsd: number;
  totalUsd: number;
  lineItems: LineItem[];
  /** 计算过程中的告警（如「有 X 次调用未配置价格」） */
  warnings: string[];
}

/** 输入：某租户在一个账单周期内的用量与订阅状态 */
export interface BillingInput {
  /** 套餐档位 */
  planTier: 'FREE' | 'PRO' | 'TEAM' | 'ENTERPRISE';
  /** 订阅月费（USD）；ENTERPRISE 为合同价，可能为 0（按席位数另算） */
  planMonthlyUsd: number;
  /** 席位数 */
  seats: number;
  /** 每席位单价（仅 ENTERPRISE 用合同价时可能 > 0） */
  seatPriceUsd?: number;
  /**
   * 模型用量倍率：售价 = 成本 × 倍率。
   * 按档位递减（FREE 2.2 / PRO 1.8 / TEAM 1.5 / ENTERPRISE 合同价）。
   */
  markupMultiplier: number;
  /** 该周期内的模型成本（USD，6 位小数） */
  modelCostUsd: number;
  /**
   * BYO 密钥用量占比（0~1）。
   * 这部分**不收模型差价**——客户自己买的 token，平台不能再收一遍。
   */
  byoUsageRatio: number;
  /** 超额用量：超出套餐额度的部分（token 数） */
  overageTokens?: number;
  /** 超额单价（USD / 1M tokens），缺省不收费 */
  overagePerMtokUsd?: number;
  /** 税率（0~1），缺省 0 */
  taxRate?: number;
  /** 已发放的抵扣（USD，正数表示减免） */
  creditAmountUsd?: number;
}

/** 各档位默认倍率（与 docs/05-billing-and-metering.md 一致） */
export const DEFAULT_MARKUP: Record<BillingInput['planTier'], number> = {
  FREE: 2.2,
  PRO: 1.8,
  TEAM: 1.5,
  ENTERPRISE: 1.0, // 合同价，通常已包含毛利
};

/**
 * 各档位默认的超额单价（USD / 1M tokens，包外）。
 *
 * ⚠️ **必须有默认值，否则超额计费永远不生效。**
 *
 *   `calculateInvoice` 只有在 `overageTokens > 0` **且** `overagePerMtokUsd > 0`
 *   时才生成超额项。而早期 `overagePerMtokUsd` 只能从
 *   `subscription.overrides` 读 —— 那是手工配置项，默认没有值。
 *
 *   于是「套餐额度用完」这件事在账单里完全不存在：
 *   接了 overageTokens 也没用，超额费用恒为 0。
 *
 * 定价逻辑：超额单价应**高于**包内均摊价，才有"引导升级"的作用。
 *   这里按「该档倍率 × 2」估算，即超额部分毛利率约为包内的两倍。
 *   实际价格由 `subscription.overrides.overagePerMtokUsd` 覆盖。
 */
export const DEFAULT_OVERAGE_PER_MTOK: Record<BillingInput['planTier'], number> = {
  FREE: 4.4,
  PRO: 3.6,
  TEAM: 3.0,
  ENTERPRISE: 0, // 合同价通常按实际用量另议，不自动加超额费
};

/**
 * 计算账单。
 *
 * 金额精度约定：
 *   - 中间值保留 6 位小数（与 usage_events.cost_usd 的 Decimal(18,6) 对齐）
 *   - 明细与总计 round 到 2 位（银行惯例，与 Invoice 表 Decimal(18,2) 对齐）
 */
export function calculateInvoice(input: BillingInput): InvoiceCalculation {
  const lineItems: LineItem[] = [];
  const warnings: string[] = [];

  // --- 1) 订阅月费 ---
  if (input.planMonthlyUsd > 0) {
    lineItems.push({
      kind: 'subscription',
      description: `${input.planTier} 套餐月费`,
      quantity: 1,
      unitPrice: input.planMonthlyUsd,
      amountUsd: round2(input.planMonthlyUsd),
    });
  }

  // --- 2) 席位费（仅当单价 > 0 时；多数套餐把席位含在月费里） ---
  if (input.seatPriceUsd !== undefined && input.seatPriceUsd > 0 && input.seats > 0) {
    const amount = input.seatPriceUsd * input.seats;
    lineItems.push({
      kind: 'subscription',
      description: `席位费（${input.seats} 席 × $${input.seatPriceUsd}）`,
      quantity: input.seats,
      unitPrice: input.seatPriceUsd,
      amountUsd: round2(amount),
    });
  }

  // --- 3) 模型用量（扣除 BYO 部分，再乘倍率） ---
  if (input.modelCostUsd > 0) {
    const byoRatio = clamp01(input.byoUsageRatio);
    const platformCost = input.modelCostUsd * (1 - byoRatio);

    if (byoRatio > 0) {
      // 明确告诉客户「这部分没收模型费」，而不是悄悄少算
      lineItems.push({
        kind: 'model_usage',
        description: `自带密钥用量（${(byoRatio * 100).toFixed(1)}%），不收取模型费`,
        amountUsd: 0,
        details: {
          byoCostUsd: round6(input.modelCostUsd * byoRatio),
        },
      });
    }

    if (platformCost > 0) {
      const amount = platformCost * input.markupMultiplier;
      lineItems.push({
        kind: 'model_usage',
        description: `模型用量（成本 $${round6(platformCost)} × ${input.markupMultiplier} 倍率）`,
        amountUsd: round2(amount),
        details: {
          platformCostUsd: round6(platformCost),
          markup: input.markupMultiplier,
        },
      });
    }
  }

  // --- 4) 超额费用 ---
  if (
    input.overageTokens !== undefined &&
    input.overageTokens > 0 &&
    input.overagePerMtokUsd !== undefined &&
    input.overagePerMtokUsd > 0
  ) {
    const amount = (input.overageTokens / 1_000_000) * input.overagePerMtokUsd;
    lineItems.push({
      kind: 'overage',
      description: `超出套餐额度（${formatNumber(input.overageTokens)} tokens × $${input.overagePerMtokUsd}/M）`,
      quantity: input.overageTokens,
      unitPrice: input.overagePerMtokUsd,
      amountUsd: round2(amount),
    });
  }

  // --- 5) 抵扣 ---
  if (input.creditAmountUsd !== undefined && input.creditAmountUsd > 0) {
    const credit = Math.min(input.creditAmountUsd, sumAmounts(lineItems));
    lineItems.push({
      kind: 'discount',
      description: '账户抵扣',
      amountUsd: -round2(credit),
    });
  }

  // 合计前先检查：有成本但没定价，说明成本核算有问题
  if (input.modelCostUsd === 0 && input.planTier !== 'FREE') {
    warnings.push('该周期没有记录到模型成本。若确实有调用，请检查 model_prices 是否配置完整。');
  }

  const subtotal = round2(sumAmounts(lineItems));
  const tax = round2(Math.max(0, subtotal) * clamp01(input.taxRate ?? 0));
  const total = round2(subtotal + tax);

  return { subtotalUsd: subtotal, taxUsd: tax, totalUsd: total, lineItems, warnings };
}

function sumAmounts(items: LineItem[]): number {
  return items.reduce((sum, item) => sum + item.amountUsd, 0);
}

/** 银行惯例的四舍五入到 2 位（对负数对称） */
export function round2(value: number): number {
  const factor = 100;
  const abs = Math.round(Math.abs(value) * factor) / factor;
  return value < 0 ? -abs : abs;
}

export function round6(value: number): number {
  const factor = 1_000_000;
  const abs = Math.round(Math.abs(value) * factor) / factor;
  return value < 0 ? -abs : abs;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function formatNumber(value: number): string {
  if (value < 1000) return String(value);
  if (value < 1_000_000) return `${(value / 1000).toFixed(1)}K`;
  return `${(value / 1_000_000).toFixed(2)}M`;
}

/**
 * 生成账单编号。
 *
 * 格式：`INV-{YYYYMM}-{租户简称}-{tenantId}-{序号}`。
 * 租户 ID 用于区分简称和序号相同的租户，历史编号直接从已出账记录读取。
 */
export function buildInvoiceNumber(params: {
  periodStart: Date;
  tenantSlug: string;
  tenantId: string;
  sequence: number;
}): string {
  const yyyymm = `${params.periodStart.getUTCFullYear()}${String(params.periodStart.getUTCMonth() + 1).padStart(2, '0')}`;
  const slug =
    params.tenantSlug
      .replace(/[^a-z0-9]/gi, '')
      .slice(0, 6)
      .toUpperCase() || 'TENANT';
  const seq = String(params.sequence).padStart(4, '0');
  return `INV-${yyyymm}-${slug}-${params.tenantId}-${seq}`;
}

/** 账单周期：自然月（UTC），与用量统计口径一致 */
export function billingPeriod(monthStart: Date): { start: Date; end: Date } {
  const start = new Date(
    Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth(), 1, 0, 0, 0, 0),
  );
  const end = new Date(
    Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth() + 1, 1, 0, 0, 0, 0),
  );
  return { start, end };
}

/** 上一个月（用于月结任务） */
export function previousMonth(now: Date = new Date()): { start: Date; end: Date } {
  const current = billingPeriod(now);
  const prevMonthStart = new Date(
    Date.UTC(current.start.getUTCFullYear(), current.start.getUTCMonth() - 1, 1),
  );
  return billingPeriod(prevMonthStart);
}
