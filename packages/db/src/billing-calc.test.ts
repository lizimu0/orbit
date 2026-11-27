import { describe, expect, it } from 'vitest';
import {
  type BillingInput,
  billingPeriod,
  buildInvoiceNumber,
  calculateInvoice,
  DEFAULT_MARKUP,
  previousMonth,
  round2,
  round6,
} from './billing-calc.js';

/**
 * 账单计算测试。
 *
 * 这是**金融计算**，所以测试重点不是「能算」，而是：
 *   1. 精度：不能丢分、不能因浮点误差算出小数点后一堆 9
 *   2. 明细可审计：每项金额加起来必须等于小计
 *   3. BYO 密钥不收差价（信任设计，算错会失去客户信任）
 *   4. 抵扣不能超过应付（负数账单是 bug）
 */

const base: BillingInput = {
  planTier: 'PRO',
  planMonthlyUsd: 49,
  seats: 10,
  markupMultiplier: DEFAULT_MARKUP.PRO,
  modelCostUsd: 0,
  byoUsageRatio: 0,
};

describe('订阅费', () => {
  it('月费单独成项', () => {
    const result = calculateInvoice(base);
    expect(result.lineItems).toHaveLength(1);
    expect(result.lineItems[0]).toMatchObject({
      kind: 'subscription',
      amountUsd: 49,
    });
    expect(result.subtotalUsd).toBe(49);
  });

  it('FREE 档月费为 0 时不生成空明细', () => {
    const result = calculateInvoice({ ...base, planTier: 'FREE', planMonthlyUsd: 0 });
    expect(result.lineItems).toHaveLength(0);
    expect(result.totalUsd).toBe(0);
  });

  it('席位费仅在单价 > 0 时计入', () => {
    const withSeats = calculateInvoice({ ...base, seatPriceUsd: 5, seats: 10 });
    // 49 + 10*5 = 99
    expect(withSeats.subtotalUsd).toBe(99);

    const noSeatPrice = calculateInvoice({ ...base, seats: 10 });
    expect(noSeatPrice.subtotalUsd).toBe(49);
  });

  it('ENTERPRISE 合同价：倍率为 1（不加价）', () => {
    expect(DEFAULT_MARKUP.ENTERPRISE).toBe(1);
  });
});

describe('模型用量', () => {
  it('按倍率计算售价', () => {
    // 成本 10，PRO 倍率 1.8 → 18
    const result = calculateInvoice({ ...base, modelCostUsd: 10 });
    const usage = result.lineItems.find((i) => i.kind === 'model_usage');
    expect(usage?.amountUsd).toBe(18);
  });

  it('不同档位倍率递减', () => {
    const free = calculateInvoice({
      ...base,
      planTier: 'FREE',
      planMonthlyUsd: 0,
      markupMultiplier: DEFAULT_MARKUP.FREE,
      modelCostUsd: 10,
    });
    const pro = calculateInvoice({ ...base, modelCostUsd: 10 });
    const team = calculateInvoice({
      ...base,
      planTier: 'TEAM',
      planMonthlyUsd: 299,
      markupMultiplier: DEFAULT_MARKUP.TEAM,
      modelCostUsd: 10,
    });

    const freeAmount = free.lineItems.find((i) => i.kind === 'model_usage')?.amountUsd ?? 0;
    const proAmount = pro.lineItems.find((i) => i.kind === 'model_usage')?.amountUsd ?? 0;
    const teamAmount = team.lineItems.find((i) => i.kind === 'model_usage')?.amountUsd ?? 0;

    expect(freeAmount).toBe(22); // 2.2x
    expect(proAmount).toBe(18); // 1.8x
    expect(teamAmount).toBe(15); // 1.5x
    expect(freeAmount).toBeGreaterThan(proAmount);
    expect(proAmount).toBeGreaterThan(teamAmount);
  });

  it('BYO 密钥部分不收模型差价（信任设计的核心）', () => {
    // 全部 BYO：模型费应为 0
    const allByo = calculateInvoice({ ...base, modelCostUsd: 10, byoUsageRatio: 1 });
    const platformItems = allByo.lineItems.filter(
      (i) => i.kind === 'model_usage' && i.amountUsd > 0,
    );
    expect(platformItems).toHaveLength(0);
    // 但要有明细说明「为什么没收」
    expect(allByo.lineItems.some((i) => i.description.includes('自带密钥'))).toBe(true);
  });

  it('BYO 与平台混合：只对平台部分加价', () => {
    // 成本 10，50% BYO → 平台成本 5，PRO 1.8x = 9
    const result = calculateInvoice({ ...base, modelCostUsd: 10, byoUsageRatio: 0.5 });
    const usage = result.lineItems.find((i) => i.kind === 'model_usage' && i.amountUsd > 0);
    expect(usage?.amountUsd).toBe(9);
  });

  it('BYO 明细里记录了被免除的成本（可审计）', () => {
    const result = calculateInvoice({ ...base, modelCostUsd: 10, byoUsageRatio: 0.3 });
    const byoItem = result.lineItems.find((i) => i.description.includes('自带密钥'));
    expect(byoItem?.details).toMatchObject({ byoCostUsd: 3 });
  });

  it('byoUsageRatio 超出 0~1 被夹紧（防脏数据算出负账单）', () => {
    const negative = calculateInvoice({ ...base, modelCostUsd: 10, byoUsageRatio: -1 });
    expect(negative.subtotalUsd).toBeGreaterThanOrEqual(49);

    const over = calculateInvoice({ ...base, modelCostUsd: 10, byoUsageRatio: 5 });
    const usage = over.lineItems.find((i) => i.kind === 'model_usage' && i.amountUsd > 0);
    expect(usage).toBeUndefined();
  });
});

describe('超额费用', () => {
  it('按 token 数 × 单价计算', () => {
    // 2M tokens × $0.5/M = $1
    const result = calculateInvoice({
      ...base,
      overageTokens: 2_000_000,
      overagePerMtokUsd: 0.5,
    });
    const overage = result.lineItems.find((i) => i.kind === 'overage');
    expect(overage?.amountUsd).toBe(1);
  });

  it('缺单价时不收费（而不是算成 0 元明细）', () => {
    const result = calculateInvoice({ ...base, overageTokens: 2_000_000 });
    expect(result.lineItems.some((i) => i.kind === 'overage')).toBe(false);
  });

  it('超额为 0 时不生成明细', () => {
    const result = calculateInvoice({ ...base, overageTokens: 0, overagePerMtokUsd: 1 });
    expect(result.lineItems.some((i) => i.kind === 'overage')).toBe(false);
  });
});

describe('抵扣', () => {
  it('抵扣减少应付', () => {
    const result = calculateInvoice({ ...base, creditAmountUsd: 20 });
    expect(result.subtotalUsd).toBe(29); // 49 - 20
  });

  it('抵扣不超过应付（不产生负数账单）', () => {
    const result = calculateInvoice({ ...base, creditAmountUsd: 1000 });
    expect(result.subtotalUsd).toBe(0);
    // 抵扣明细也不能是 -1000，那会让账目对不上
    const credit = result.lineItems.find((i) => i.kind === 'discount');
    expect(credit?.amountUsd).toBe(-49);
  });

  it('抵扣在明细里是负数（对账时一眼看出是减免）', () => {
    const result = calculateInvoice({ ...base, creditAmountUsd: 10 });
    const credit = result.lineItems.find((i) => i.kind === 'discount');
    expect(credit?.amountUsd).toBe(-10);
  });
});

describe('税与总计', () => {
  it('税按小计算', () => {
    const result = calculateInvoice({ ...base, taxRate: 0.06 });
    // 49 * 0.06 = 2.94
    expect(result.taxUsd).toBe(2.94);
    expect(result.totalUsd).toBe(51.94);
  });

  it('负数小计不产生负税', () => {
    // 构造一个纯抵扣场景
    const result = calculateInvoice({
      ...base,
      planMonthlyUsd: 0,
      planTier: 'FREE',
      creditAmountUsd: 10,
      taxRate: 0.1,
    });
    expect(result.taxUsd).toBe(0);
    expect(result.totalUsd).toBe(0);
  });

  it('税率超出范围被夹紧', () => {
    const high = calculateInvoice({ ...base, taxRate: 5 });
    // 夹紧到 1 → 税 = 49
    expect(high.taxUsd).toBe(49);

    const negative = calculateInvoice({ ...base, taxRate: -1 });
    expect(negative.taxUsd).toBe(0);
  });
});

describe('精度与对账一致性', () => {
  it('明细之和等于小计（最核心的对账关系）', () => {
    const result = calculateInvoice({
      ...base,
      modelCostUsd: 12.345678,
      byoUsageRatio: 0.2,
      overageTokens: 1_500_000,
      overagePerMtokUsd: 0.35,
      creditAmountUsd: 5,
      taxRate: 0.06,
    });

    const sum = result.lineItems.reduce((total, item) => total + item.amountUsd, 0);
    // 允许 1 分误差（各项已 round2）
    expect(Math.abs(sum - result.subtotalUsd)).toBeLessThanOrEqual(0.01);
  });

  it('小额成本不会被 round2 归零（先 round6 再 round2）', () => {
    // 成本 0.001，PRO 1.8x = 0.0018 → round2 = 0.00
    // 这是合理的（不足 1 分确实收不了），但明细里要保留
    const result = calculateInvoice({ ...base, planMonthlyUsd: 0, modelCostUsd: 0.001 });
    const usage = result.lineItems.find((i) => i.kind === 'model_usage');
    expect(usage).toBeDefined();
    expect(usage?.amountUsd).toBe(0);
  });

  it('浮点误差不产生 0.30000000000000004 这类值', () => {
    const result = calculateInvoice({
      ...base,
      planMonthlyUsd: 0.1,
      planTier: 'FREE',
      modelCostUsd: 0,
    });
    // 0.1 应保持 0.1，而不是 0.10000000000000001
    expect(result.subtotalUsd).toBe(0.1);
  });

  it('多次累加后仍精确到分', () => {
    const result = calculateInvoice({
      ...base,
      planMonthlyUsd: 49.99,
      seatPriceUsd: 0.01,
      seats: 3,
      modelCostUsd: 1.11,
    });
    // 49.99 + 0.03 + 1.11*1.8=1.998→2.00
    expect(result.subtotalUsd).toBe(52.02);
  });
});

describe('告警', () => {
  it('付费套餐无成本记录时告警（可能价格表没配）', () => {
    const result = calculateInvoice({ ...base, modelCostUsd: 0 });
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.warnings[0]).toContain('model_prices');
  });

  it('FREE 档无成本不告警（可能真的没用）', () => {
    const result = calculateInvoice({
      ...base,
      planTier: 'FREE',
      planMonthlyUsd: 0,
      modelCostUsd: 0,
    });
    expect(result.warnings).toHaveLength(0);
  });
});

describe('round2 / round6', () => {
  it('round2 对负数对称（退款与收费必须一致）', () => {
    expect(round2(1.235)).toBe(1.24);
    expect(round2(-1.235)).toBe(-1.24);
  });

  it('round6 保留 6 位', () => {
    expect(round6(0.0000005)).toBe(0.000001);
    expect(round6(1 / 3)).toBeCloseTo(0.333333, 6);
  });
});

describe('账单编号', () => {
  it('格式包含年月与租户标识', () => {
    const number = buildInvoiceNumber({
      periodStart: new Date(Date.UTC(2026, 0, 1)),
      tenantSlug: 'acme-corp',
      tenantId: 'tenant1',
      sequence: 1,
    });
    expect(number).toBe('INV-202601-ACMECO-tenant1-0001');
  });

  it('序号补零到 4 位', () => {
    const number = buildInvoiceNumber({
      periodStart: new Date(Date.UTC(2026, 11, 1)),
      tenantSlug: 'x',
      tenantId: 'tenant1',
      sequence: 42,
    });
    expect(number).toContain('0042');
    expect(number).toContain('202612');
  });

  it('租户 slug 含特殊字符时被清理', () => {
    const number = buildInvoiceNumber({
      periodStart: new Date(Date.UTC(2026, 0, 1)),
      tenantSlug: 'a-b_c!@#$%',
      tenantId: 'tenant1',
      sequence: 1,
    });
    expect(number).toMatch(/^INV-202601-[A-Z0-9]{1,6}-tenant1-\d{4}$/);
  });

  it('空 slug 回落到 TENANT（不产生非法编号）', () => {
    const number = buildInvoiceNumber({
      periodStart: new Date(Date.UTC(2026, 0, 1)),
      tenantSlug: '中文名称',
      tenantId: 'tenant1',
      sequence: 1,
    });
    expect(number).toContain('TENANT');
  });

  it('租户简称和序号相同也会生成不同的编号', () => {
    const common = { periodStart: new Date(Date.UTC(2026, 0, 1)), sequence: 1 };
    expect(
      buildInvoiceNumber({ ...common, tenantSlug: 'acmeco-east', tenantId: 'tenant1' }),
    ).not.toBe(buildInvoiceNumber({ ...common, tenantSlug: 'acmeco-west', tenantId: 'tenant2' }));
  });
});

describe('账单周期', () => {
  it('billingPeriod 返回自然月边界（UTC）', () => {
    const period = billingPeriod(new Date(Date.UTC(2026, 4, 15, 10, 30)));
    expect(period.start.toISOString()).toBe('2026-05-01T00:00:00.000Z');
    expect(period.end.toISOString()).toBe('2026-06-01T00:00:00.000Z');
  });

  it('previousMonth 正确跨年', () => {
    const period = previousMonth(new Date(Date.UTC(2026, 0, 15)));
    expect(period.start.toISOString()).toBe('2025-12-01T00:00:00.000Z');
    expect(period.end.toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });
});
