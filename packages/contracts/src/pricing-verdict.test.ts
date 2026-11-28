import { describe, expect, it } from 'vitest';
import {
  completionPricingVerdict,
  embeddingPricingVerdict,
  type PricingVerdict,
} from '../../llm/src/pricing.js';

/**
 * 编译期约束的验证。
 *
 * ── 为什么这些断言值得写 ──
 *
 *   "必须在编译期挡住"这个承诺，只有**真的挡住**才算数。
 *   而普通的运行时测试无法证明这一点 —— 它们只验证行为。
 *
 *   这里用 `@ts-expect-error` 做**反向证明**：
 *   如果某行标注了"这里应该编译失败"却**没有**失败，
 *   `tsc` 会报 "Unused '@ts-expect-error' directive"，测试随即失败。
 *
 *   也就是说：这个文件通过 = 那些写法确实无法通过编译。
 *   它是"类型约束有效"的证据，不是"类型约束存在"的声明。
 */

describe('PricingVerdict 无法用字面量伪造', () => {
  it('缺 brand 的裸对象不能赋值给 PricingVerdict', () => {
    // @ts-expect-error 缺少 unique symbol 品牌，必须是工厂函数的产物
    const fake: PricingVerdict = { priced: true, costUsd: 0.5 };
    void fake;
    expect(true).toBe(true);
  });

  it('工厂函数产出合法值', () => {
    const verdict = embeddingPricingVerdict(1000, { embeddingPerMtok: 0.02 });
    expect(verdict.priced).toBe(true);
    expect(verdict.costUsd).toBeGreaterThan(0);

    // 产出物可以赋给 PricingVerdict（正向用例）
    const typed: PricingVerdict = verdict;
    expect(typed.priced).toBe(true);
  });

  it('价格缺失时 priced=false，成本为 0', () => {
    const missing = embeddingPricingVerdict(1000, null);
    expect(missing.priced).toBe(false);
    expect(missing.costUsd).toBe(0);
  });

  it('配了对话价但没配嵌入价 → 不算已定价', () => {
    /**
     * 这是最容易误判的一种配置错误：`inputPerMtok` 有值，
     * 但 embedding 用的 `embeddingPerMtok` 没有。
     * `computeEmbeddingCost` 会返回 0，此时若标 priced: true
     * 就把"配置缺失"伪装成"零成本"。
     */
    const verdict = embeddingPricingVerdict(1000, { inputPerMtok: 1, outputPerMtok: 2 });
    expect(verdict.priced).toBe(false);
    expect(verdict.costUsd).toBe(0);
  });

  it('对话定价结论：至少要有一个可用单价', () => {
    expect(completionPricingVerdict(null, 1).priced).toBe(false);
    expect(completionPricingVerdict({}, 1).priced).toBe(false);
    expect(completionPricingVerdict({ inputPerMtok: 3 }, 0.25).priced).toBe(true);
    expect(completionPricingVerdict({ outputPerMtok: 6 }, 0.5).priced).toBe(true);
  });

  it('未定价时成本被强制归零（不让"算出了成本但没定价"存在）', () => {
    /**
     * 语义闭环：priced=false 而 costUsd>0 是自相矛盾的 ——
     * "没查到价格却有成本"只可能来自错误的兜底单价，
     * 那会让账单收一笔无依据的钱。
     */
    const verdict = completionPricingVerdict(null, 9.99);
    expect(verdict.priced).toBe(false);
    expect(verdict.costUsd).toBe(0);
  });
});
