/**
 * 定价与成本核算。
 *
 * 为什么单独一个文件：成本是计费的事实来源，一旦算错就是真金白银的损失。
 * 这里集中处理：
 *   - 「每百万 token」到「本次调用」的换算
 *   - 缓存命中 token 的折扣
 *   - 供应商没返回 usage 时的本地估算（按字符数 / 4 粗估）
 */
import type { ModelPricing, TokenUsage } from './types.js';

/** 价格表（USD / 1M tokens）。键为 `provider:model`。 */
export type PriceTable = Record<string, ModelPricing>;

/**
 * 开发期默认价格表。生产环境应从 `model_prices` 表加载并支持按 effectiveFrom 取最新。
 * 价格变动频繁，**不要**把这里当权威来源，只作为无 DB 时的兜底。
 *
 * 注意：模型标识随供应商发版变化很快（带日期后缀），这里的键只是占位示例。
 * 上线前用 `pnpm --filter @orbit/db run sync-prices` 从官方价目页同步到 model_prices 表，
 * 网关运行时优先读 DB，读不到才回落到这张表。
 */
export const DEFAULT_PRICES: PriceTable = {
  'openai:gpt-4o': { inputPerMtok: 2.5, outputPerMtok: 10, cachedPerMtok: 1.25 },
  'openai:gpt-4o-mini': { inputPerMtok: 0.15, outputPerMtok: 0.6, cachedPerMtok: 0.075 },
  'openai:text-embedding-3-small': { inputPerMtok: 0, outputPerMtok: 0, embeddingPerMtok: 0.02 },
  'openai:text-embedding-3-large': { inputPerMtok: 0, outputPerMtok: 0, embeddingPerMtok: 0.13 },
  'anthropic:anthropic-flagship': { inputPerMtok: 3, outputPerMtok: 15, cachedPerMtok: 0.3 },
  'anthropic:anthropic-fast': { inputPerMtok: 1, outputPerMtok: 5, cachedPerMtok: 0.1 },
  'google:gemini-2.5-flash': { inputPerMtok: 0.3, outputPerMtok: 2.5 },
  'deepseek:deepseek-chat': { inputPerMtok: 0.27, outputPerMtok: 1.1, cachedPerMtok: 0.07 },
  'dashscope:qwen-max': { inputPerMtok: 1.6, outputPerMtok: 6.4 },
};

export function priceKey(provider: string, model: string): string {
  return `${provider}:${model}`;
}

/**
 * 计算一次对话调用的成本（USD）。
 *
 * 说明：缓存命中的输入 token 按 `cachedPerMtok` 计价，其余按 `inputPerMtok`。
 * 若供应商没给 cachedInputTokens，则全部按普通输入计价（保守，不会少收）。
 */
export function computeCompletionCost(
  usage: TokenUsage,
  pricing: ModelPricing | null | undefined,
): number {
  if (!pricing) return 0;

  const cached = Math.min(usage.cachedInputTokens ?? 0, usage.inputTokens);
  const uncached = Math.max(usage.inputTokens - cached, 0);

  // 价格字段可选（嵌入模型没有 input/output 价）。缺失按 0 计，但要注意：
  // 这是「该模型不按此维度计费」，不是「免费」——真正的免费应显式写 0。
  const inputRate = pricing.inputPerMtok ?? 0;
  const cachedRate = pricing.cachedPerMtok ?? inputRate;
  const outputRate = pricing.outputPerMtok ?? 0;

  const inputCost = (uncached / 1_000_000) * inputRate;
  const cachedCost = (cached / 1_000_000) * cachedRate;
  const outputCost = (usage.outputTokens / 1_000_000) * outputRate;

  // 保留 6 位小数，与 Decimal(18,6) 对齐，避免浮点尾差累积
  return roundUsd(inputCost + cachedCost + outputCost);
}

export function computeEmbeddingCost(
  inputTokens: number,
  pricing: ModelPricing | null | undefined,
): number {
  if (!pricing) return 0;
  // 嵌入模型若误配了对话价格而漏了嵌入价格，说明是配置错误：
  // 返回 0 而不是拿 inputPerMtok 顶替，避免把错误的单价算进账单。
  const rate = pricing.embeddingPerMtok ?? 0;
  return roundUsd((inputTokens / 1_000_000) * rate);
}

export function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/**
 * 粗略 token 估算。
 *
 * 只在供应商没返回 usage 时使用，误差约 ±20%。
 * 经验值：英文 ~4 字符/token，中文 ~1.5 字符/token。
 * 想要准确值请接 tiktoken（node 侧可用 js-tiktoken），但会带来体积与版本同步成本。
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    // CJK 统一表意文字 + 扩展 A + 兼容表意文字
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0x3040 && code <= 0x30ff) // 日文假名
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk / 1.5 + other / 4);
}
