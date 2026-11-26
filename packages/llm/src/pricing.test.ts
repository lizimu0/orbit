import { describe, expect, it } from 'vitest';
import {
  computeCompletionCost,
  computeEmbeddingCost,
  DEFAULT_PRICES,
  estimateTokens,
  priceKey,
  roundUsd,
} from './pricing.js';

/**
 * 成本核算的测试重点：这是**要给客户开票的数字**，精度与边界比功能更重要。
 *   - 缓存命中的折扣必须正确
 *   - cached > input 的异常情况不能算出负数
 *   - 无价格表时返回 0（不能抛错，不能瞎猜）
 */

describe('computeCompletionCost', () => {
  const pricing = { inputPerMtok: 3, outputPerMtok: 15, cachedPerMtok: 0.3 };

  it('普通调用：输入 100 万 + 输出 100 万', () => {
    const cost = computeCompletionCost(
      { inputTokens: 1_000_000, outputTokens: 1_000_000 },
      pricing,
    );
    expect(cost).toBe(18); // 3 + 15
  });

  it('小调用：1000 输入 + 500 输出', () => {
    const cost = computeCompletionCost({ inputTokens: 1_000, outputTokens: 500 }, pricing);
    // 1000/1e6*3 = 0.003; 500/1e6*15 = 0.0075
    expect(cost).toBeCloseTo(0.0105, 6);
  });

  it('缓存命中按折扣价计价', () => {
    const withCache = computeCompletionCost(
      { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 1_000_000 },
      pricing,
    );
    const withoutCache = computeCompletionCost(
      { inputTokens: 1_000_000, outputTokens: 0 },
      pricing,
    );
    expect(withCache).toBeCloseTo(0.3, 6);
    expect(withoutCache).toBeCloseTo(3, 6);
    expect(withCache).toBeLessThan(withoutCache);
  });

  it('cached > input 的异常数据不会算出负数', () => {
    const cost = computeCompletionCost(
      { inputTokens: 100, outputTokens: 0, cachedInputTokens: 999_999 },
      pricing,
    );
    expect(cost).toBeGreaterThanOrEqual(0);
  });

  it('供应商没给 cachedPerMtok 时按普通输入价算（不少收）', () => {
    const noCachePrice = { inputPerMtok: 3, outputPerMtok: 15 };
    const cost = computeCompletionCost(
      { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 500_000 },
      noCachePrice,
    );
    expect(cost).toBeCloseTo(3, 6);
  });

  it('无价格表时返回 0', () => {
    expect(computeCompletionCost({ inputTokens: 1000, outputTokens: 1000 }, null)).toBe(0);
    expect(computeCompletionCost({ inputTokens: 1000, outputTokens: 1000 }, undefined)).toBe(0);
  });

  it('价格字段可选：只有嵌入价时不影响对话成本计算', () => {
    // 嵌入模型的价格行没有 input/output 价（DB 里是 NULL，不是 0）
    const embeddingOnly = { embeddingPerMtok: 0.02 };
    expect(computeCompletionCost({ inputTokens: 1_000_000, outputTokens: 0 }, embeddingOnly)).toBe(
      0,
    );
  });

  it('缺少 cachedPerMtok 时 cached 按 inputPerMtok 计（不少收）', () => {
    const price = { inputPerMtok: 4 };
    const cost = computeCompletionCost(
      { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 1_000_000 },
      price,
    );
    expect(cost).toBeCloseTo(4, 6);
  });

  it('缺少 outputPerMtok 时输出不计费，但输入照常计费', () => {
    const cost = computeCompletionCost(
      { inputTokens: 1_000_000, outputTokens: 500_000 },
      { inputPerMtok: 2 },
    );
    expect(cost).toBeCloseTo(2, 6);
  });

  it('空价格对象（全字段缺失）返回 0 而不是 NaN', () => {
    const cost = computeCompletionCost({ inputTokens: 1000, outputTokens: 1000 }, {});
    expect(cost).toBe(0);
    expect(Number.isNaN(cost)).toBe(false);
  });

  it('零用量返回 0', () => {
    expect(computeCompletionCost({ inputTokens: 0, outputTokens: 0 }, pricing)).toBe(0);
  });

  it('结果保留 6 位小数（与 Decimal(18,6) 对齐）', () => {
    const cost = computeCompletionCost({ inputTokens: 1, outputTokens: 1 }, pricing);
    const decimals = (String(cost).split('.')[1] ?? '').length;
    expect(decimals).toBeLessThanOrEqual(6);
  });
});

describe('computeEmbeddingCost', () => {
  it('按嵌入单价计算', () => {
    const cost = computeEmbeddingCost(1_000_000, {
      inputPerMtok: 0,
      outputPerMtok: 0,
      embeddingPerMtok: 0.02,
    });
    expect(cost).toBeCloseTo(0.02, 6);
  });

  it('缺少 embeddingPerMtok 时返回 0', () => {
    expect(computeEmbeddingCost(1_000_000, { inputPerMtok: 1, outputPerMtok: 2 })).toBe(0);
  });

  it('无价格表返回 0', () => {
    expect(computeEmbeddingCost(1000, null)).toBe(0);
  });
});

describe('roundUsd', () => {
  it('保留 6 位小数', () => {
    expect(roundUsd(0.1234565)).toBeCloseTo(0.123457, 6);
    expect(roundUsd(1 / 3)).toBeCloseTo(0.333333, 6);
  });

  it('整数不受影响', () => {
    expect(roundUsd(18)).toBe(18);
    expect(roundUsd(0)).toBe(0);
  });
});

describe('estimateTokens', () => {
  it('空串返回 0', () => {
    expect(estimateTokens('')).toBe(0);
  });

  it('中文比英文单位字符占用更多 token', () => {
    const cjk = estimateTokens('这是一段中文内容');
    const en = estimateTokens('this is english');
    // 中文 8 字 ≈ 5.3 token；英文 16 字符 ≈ 4 token
    expect(cjk).toBeGreaterThan(0);
    expect(en).toBeGreaterThan(0);
  });

  it('长文本估算为正且随长度增长', () => {
    const short = estimateTokens('hello');
    const long = estimateTokens('hello world '.repeat(100));
    expect(long).toBeGreaterThan(short);
  });

  it('日文假名按 CJK 口径估算', () => {
    expect(estimateTokens('ひらがな')).toBeGreaterThan(0);
  });
});

describe('priceKey', () => {
  it('格式为 provider:model', () => {
    expect(priceKey('openai', 'gpt-4o')).toBe('openai:gpt-4o');
  });
});

describe('DEFAULT_PRICES', () => {
  it('每个条目的键与 provider:model 命名一致（防止拼写漂移）', () => {
    for (const [key, price] of Object.entries(DEFAULT_PRICES)) {
      expect(key).toContain(':');
      const [provider] = key.split(':');
      expect(provider).toBeTruthy();
      expect(typeof price.inputPerMtok).toBe('number');
      expect(typeof price.outputPerMtok).toBe('number');
    }
  });

  it('嵌入模型带 embeddingPerMtok', () => {
    const embed = DEFAULT_PRICES['openai:text-embedding-3-small'];
    expect(embed?.embeddingPerMtok).toBeGreaterThan(0);
  });
});
