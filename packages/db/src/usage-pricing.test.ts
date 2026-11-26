import { describe, expect, it } from 'vitest';
import { computeUnitCost, type ModelPricing, roundTo } from './usage-pricing.js';

/**
 * 计费核算测试。
 *
 * 这是**要给客户开票的数字**，精度与边界比功能重要得多。
 *
 * 重点：
 *   1. 「每百万 token 单价」→「每 token 成本」的换算不能丢精度
 *   2. 各类用量的取价维度不能串（输入价不能用到输出上）
 *   3. 价格字段缺失时返回「未定价」而不是算成 0 元成本
 *      —— 前者可被监控发现，后者会静默少收钱
 */

describe('computeUnitCost：单位换算', () => {
  it('每百万 token 单价正确换算到每 token', () => {
    const pricing: ModelPricing = { inputPerMtok: 3, outputPerMtok: 15 };

    const input = computeUnitCost('LLM_INPUT_TOKENS', pricing);
    expect(input.unitCostUsd).toBeCloseTo(0.000003, 10); // 3 / 1e6
    expect(input.priced).toBe(true);

    const output = computeUnitCost('LLM_OUTPUT_TOKENS', pricing);
    expect(output.unitCostUsd).toBeCloseTo(0.000015, 10); // 15 / 1e6
  });

  it('保留 8 位小数（与 Decimal(18,8) 对齐）', () => {
    // 0.00000002 USD/token 这类极小单价在 6 位小数下会被截断成 0
    const pricing: ModelPricing = { inputPerMtok: 0.02 };
    const { unitCostUsd } = computeUnitCost('LLM_INPUT_TOKENS', pricing);

    expect(unitCostUsd).toBe(0.00000002);
    const decimals = (String(unitCostUsd).split('.')[1] ?? '').length;
    expect(decimals).toBeLessThanOrEqual(8);
  });

  it('嵌入价与对话价互不串用', () => {
    const pricing: ModelPricing = {
      inputPerMtok: 3,
      outputPerMtok: 15,
      embeddingPerMtok: 0.02,
    };

    expect(computeUnitCost('EMBEDDING_TOKENS', pricing).unitCostUsd).toBeCloseTo(0.00000002, 10);
    expect(computeUnitCost('LLM_INPUT_TOKENS', pricing).unitCostUsd).toBeCloseTo(0.000003, 10);
  });

  it('缓存价缺失时回落到输入价（不少收）', () => {
    const noCache: ModelPricing = { inputPerMtok: 3, outputPerMtok: 15 };
    const cached = computeUnitCost('LLM_CACHED_TOKENS', noCache);

    // 应等于输入价，而不是 0
    expect(cached.unitCostUsd).toBeCloseTo(0.000003, 10);
    expect(cached.priced).toBe(true);
  });

  it('有缓存价时用缓存价', () => {
    const withCache: ModelPricing = { inputPerMtok: 3, cachedPerMtok: 0.3 };
    expect(computeUnitCost('LLM_CACHED_TOKENS', withCache).unitCostUsd).toBeCloseTo(0.0000003, 10);
  });
});

describe('computeUnitCost：未定价场景', () => {
  it('完全无价格时返回 priced=false（可被监控发现）', () => {
    const result = computeUnitCost('LLM_INPUT_TOKENS', null);

    // 关键：不能只返回 0 元了事。priced=false 才能让监控告警
    // 「有调用但没有价格配置，正在少收钱」。
    expect(result.priced).toBe(false);
    expect(result.unitCostUsd).toBe(0);
  });

  it('该维度缺价格时返回 priced=false（而不是串用其他维度）', () => {
    // 只有嵌入价，没有对话价：不能拿嵌入价顶替
    const embeddingOnly: ModelPricing = { embeddingPerMtok: 0.02 };
    const result = computeUnitCost('LLM_OUTPUT_TOKENS', embeddingOnly);

    expect(result.priced).toBe(false);
    expect(result.unitCostUsd).toBe(0);
  });

  it('NaN 价格被当作未定价（防污染账单）', () => {
    const broken: ModelPricing = { inputPerMtok: Number.NaN };
    const result = computeUnitCost('LLM_INPUT_TOKENS', broken);

    expect(result.priced).toBe(false);
    expect(result.unitCostUsd).toBe(0);
  });

  it('空价格对象返回未定价', () => {
    expect(computeUnitCost('LLM_INPUT_TOKENS', {}).priced).toBe(false);
  });
});

describe('成本累加精度', () => {
  it('小数量调用的成本不会被舍入归零', () => {
    const pricing: ModelPricing = { inputPerMtok: 3 };
    const { unitCostUsd } = computeUnitCost('LLM_INPUT_TOKENS', pricing);

    // 100 token 的成本 = 0.0003 USD，保留 6 位小数仍能表达
    const cost = roundTo(100 * unitCostUsd, 6);
    expect(cost).toBe(0.0003);
  });

  it('小额多次累加不产生可见误差', () => {
    const pricing: ModelPricing = { inputPerMtok: 0.15 };
    const { unitCostUsd } = computeUnitCost('LLM_INPUT_TOKENS', pricing);

    // 模拟 1000 次 100-token 的调用
    let total = 0;
    for (let i = 0; i < 1000; i += 1) {
      total += roundTo(100 * unitCostUsd, 6);
    }

    // 精确值 = 1000 * 100 * 0.00000015 = 0.015
    expect(total).toBeCloseTo(0.015, 6);
  });

  it('大数量调用的精度仍然可靠', () => {
    const pricing: ModelPricing = { inputPerMtok: 3, outputPerMtok: 15 };
    const input = computeUnitCost('LLM_INPUT_TOKENS', pricing);
    const output = computeUnitCost('LLM_OUTPUT_TOKENS', pricing);

    // 100 万输入 + 100 万输出 = 3 + 15 = 18 USD
    const cost =
      roundTo(1_000_000 * input.unitCostUsd, 6) + roundTo(1_000_000 * output.unitCostUsd, 6);
    expect(cost).toBeCloseTo(18, 6);
  });
});

describe('roundTo', () => {
  it('按指定小数位舍入', () => {
    expect(roundTo(0.1234565, 6)).toBeCloseTo(0.123457, 6);
    expect(roundTo(1 / 3, 6)).toBeCloseTo(0.333333, 6);
    expect(roundTo(0.00000002, 8)).toBe(0.00000002);
  });

  it('整数不受影响', () => {
    expect(roundTo(18, 6)).toBe(18);
    expect(roundTo(0, 6)).toBe(0);
  });

  it('负数正确处理（退款场景）', () => {
    expect(roundTo(-0.1234565, 6)).toBeCloseTo(-0.123457, 6);
  });
});
