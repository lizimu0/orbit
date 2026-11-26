import type { TenantTx } from './tenant-context.js';
import { withBypass } from './tenant-context.js';
/**
 * 价格结构。
 *
 * 为什么在这里重复定义而不 import @orbit/llm：
 *   `@orbit/db` 是底层包，让 LLM 网关依赖反过来指向它会造成循环。
 *   两者字段完全一致（有测试断言），这属于「结构相同、语义独立」。
 */
export interface ModelPricing {
  inputPerMtok?: number;
  outputPerMtok?: number;
  cachedPerMtok?: number;
  embeddingPerMtok?: number;
}

export type ProviderKind = string;

/**
 * 价格查询（从 model_prices 表）。
 *
 * 关键设计：
 *
 * 1. **按 effectiveFrom 取「调用时刻」对应的价格**，不是「当前最新价格」。
 *    供应商月中改价时，上半月的调用必须按旧价核算——
 *    否则月中一张账单会突然整体跳变，客户会投诉。
 *
 * 2. **用 withBypass**：model_prices 是平台级配置表（无 tenant_id、无 RLS），
 *    但 withTenant 会设置租户上下文并开事务，对只读平台表是多余开销。
 *    这里只需要一个普通查询，不需要事务。
 *
 * 3. **带进程内缓存**：价格变动很少（一天几次），但每次模型调用都要查。
 *    缓存 5 分钟，避免每个 token 调用都打一次 DB。
 *    缓存键包含「查询时刻」的分钟粒度——不能用精确时刻，否则缓存永不命中。
 */

/** 缓存 TTL：价格表变动频率低，5 分钟足够 */
const CACHE_TTL_MS = 5 * 60 * 1000;

interface CacheEntry {
  value: ModelPricing | null;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();

/** 测试用：清空缓存 */
export function __clearPriceCache(): void {
  cache.clear();
}

/**
 * 查询某模型在指定时刻的价格。
 *
 * @param provider 供应商（如 'openai'）
 * @param model    模型标识（如 'gpt-4o-mini'）
 * @param at       调用发生时刻；默认现在
 * @returns 价格；无匹配记录时返回 null（调用方回落到内置价格表）
 */
export async function lookupPrice(
  provider: ProviderKind | string,
  model: string,
  at: Date = new Date(),
): Promise<ModelPricing | null> {
  // 缓存键用分钟粒度：同分钟内多次调用共享结果
  const minute = Math.floor(at.getTime() / 60_000);
  const key = `${String(provider)}:${model}:${minute}`;

  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  const price = await queryPrice(String(provider).toUpperCase(), model, at);

  cache.set(key, { value: price, expiresAt: Date.now() + CACHE_TTL_MS });

  // 简单防爆：缓存超过 1000 条时清掉过期项
  if (cache.size > 1000) {
    const now = Date.now();
    for (const [k, entry] of cache) {
      if (entry.expiresAt <= now) cache.delete(k);
    }
  }

  return price;
}

interface PriceRow {
  input_per_mtok: string | null;
  output_per_mtok: string | null;
  cached_per_mtok: string | null;
  embedding_per_mtok: string | null;
}

async function queryPrice(provider: string, model: string, at: Date): Promise<ModelPricing | null> {
  const rows = await withBypass(
    async (tx) =>
      tx.$queryRaw<PriceRow[]>`
      SELECT input_per_mtok, output_per_mtok, cached_per_mtok, embedding_per_mtok
      FROM model_prices
      WHERE provider::text = ${provider}
        AND model = ${model}
        AND effective_from <= ${at}
      ORDER BY effective_from DESC
      LIMIT 1
    `,
  );

  const row = rows[0];
  if (!row) return null;

  // Decimal 在 pg 驱动里可能是字符串：显式转数字，避免 NaN 传播成负成本
  const num = (value: string | null): number | undefined => {
    if (value === null || value === undefined) return undefined;
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  };

  const pricing: ModelPricing = {
    ...(num(row.input_per_mtok) !== undefined ? { inputPerMtok: num(row.input_per_mtok) } : {}),
    ...(num(row.output_per_mtok) !== undefined ? { outputPerMtok: num(row.output_per_mtok) } : {}),
    ...(num(row.cached_per_mtok) !== undefined ? { cachedPerMtok: num(row.cached_per_mtok) } : {}),
    ...(num(row.embedding_per_mtok) !== undefined
      ? { embeddingPerMtok: num(row.embedding_per_mtok) }
      : {}),
  };

  // 全字段缺失说明价格表配错了，不如当作「无价格」回落更安全
  if (Object.keys(pricing).length === 0) return null;

  return pricing;
}

/**
 * 把「模型别名 → 实际模型」的调用成本写进 usage_events。
 *
 * 为什么单独一个函数：chat / worker / Agent 运行三条路径都要记账，
 * 逻辑必须一致。散在三处必然漂移。
 */
export interface RecordUsageParams {
  tenantId: string;
  projectId?: string | null;
  runId?: string | null;
  kind: 'LLM_INPUT_TOKENS' | 'LLM_OUTPUT_TOKENS' | 'LLM_CACHED_TOKENS' | 'EMBEDDING_TOKENS';
  quantity: number;
  provider?: string | null;
  model?: string | null;
  /**
   * 凭据来源：决定这笔成本由谁承担。
   *
   * 默认 PLATFORM（平台密钥）。写入 BYO 时必须显式传入，
   * 否则账单会按平台承担来算 —— 客户被重复收费。
   */
  credentialSource?: 'PLATFORM' | 'BYO';
  /** 实际使用的 BYO 凭据 id（可追溯） */
  providerCredentialId?: string | null;
  /** 幂等键：同一次运行的重试不能重复计费 */
  idempotencyKey: string;
  occurredAt?: Date;
}

export interface UsageCost {
  unitCostUsd: number;
  costUsd: number;
  /** 是否查到真实价格；false 表示回落到了内置价格表或无价格 */
  priced: boolean;
}

/**
 * 计算某类用量的成本。
 *
 * 单位成本的定义：
 *   - LLM_INPUT_TOKENS / LLM_CACHED_TOKENS → inputPerMtok / cachedPerMtok
 *   - LLM_OUTPUT_TOKENS → outputPerMtok
 *   - EMBEDDING_TOKENS → embeddingPerMtok
 *
 * 返回的是「每 token 的成本」，用于写 usage_events.unitCostUsd；
 * costUsd = quantity × unitCostUsd。
 *
 * 为什么 unitCostUsd 用每 token 而非每百万 token：
 *   usage_events 记录的是原始 token 数，用每 token 单价让它能独立核算，
 *   不必再回头查「当时用的是什么计价单位」。
 */
export function computeUnitCost(
  kind: RecordUsageParams['kind'],
  pricing: ModelPricing | null,
): { unitCostUsd: number; priced: boolean } {
  if (!pricing) return { unitCostUsd: 0, priced: false };

  const perMtok = (() => {
    switch (kind) {
      case 'LLM_INPUT_TOKENS':
        return pricing.inputPerMtok;
      case 'LLM_OUTPUT_TOKENS':
        return pricing.outputPerMtok;
      case 'LLM_CACHED_TOKENS':
        return pricing.cachedPerMtok ?? pricing.inputPerMtok;
      case 'EMBEDDING_TOKENS':
        return pricing.embeddingPerMtok;
      default:
        return undefined;
    }
  })();

  if (perMtok === undefined || !Number.isFinite(perMtok)) {
    return { unitCostUsd: 0, priced: false };
  }

  // 元/百万 token → 元/token，保留 8 位小数（与 Decimal(18,8) 对齐）
  return { unitCostUsd: roundTo(perMtok / 1_000_000, 8), priced: true };
}

/**
 * 四舍五入到指定小数位。
 *
 * 为什么不用 `Math.round(value * f) / f`：
 *   JS 的 `Math.round` 对负数是不对称的——
 *     Math.round(0.5)  =  1
 *     Math.round(-0.5) = -0
 *   也就是说 `roundTo(-0.1234565, 6)` 会得到 -0.123456，
 *   而 `roundTo(0.1234565, 6)` 得到 0.123457。
 *
 *   对账务而言这是不可接受的：**退款与收费必须对称**，
 *   否则客户会看到「收了 1.23457、退了 1.23456」这种对不上的账。
 *
 * 修法：对绝对值舍入后恢复符号。
 * 注意这仍不是「银行家舍入」（四舍六入五成双），
 * 但对普通金额足够；真正的银行家舍入需要整数运算，超出当前需要。
 */
export function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  const abs = Math.round(Math.abs(value) * factor) / factor;
  return value < 0 ? -abs : abs;
}

/**
 * 在事务内写一条计费事实。
 *
 * 幂等：同 idempotencyKey 的重复写入被唯一索引挡住（skipDuplicates）。
 * 这是「worker 重试不重复计费」的最后一道保障。
 */
export async function recordUsageEvent(
  tx: TenantTx,
  params: RecordUsageParams,
  cost: UsageCost,
): Promise<void> {
  await tx.usageEvent.createMany({
    data: [
      {
        tenantId: params.tenantId,
        ...(params.projectId ? { projectId: params.projectId } : {}),
        kind: params.kind,
        quantity: params.quantity,
        unitCostUsd: cost.unitCostUsd,
        costUsd: cost.costUsd,
        ...(params.provider ? { provider: params.provider } : {}),
        ...(params.model ? { model: params.model } : {}),
        ...(params.runId ? { runId: params.runId } : {}),
        idempotencyKey: params.idempotencyKey,
        metadata: { priced: cost.priced } as never,
        // 凭据来源：决定账单是否对这笔成本加价。
        // 缺省 PLATFORM —— 与 schema 默认值一致。
        credentialSource: params.credentialSource ?? 'PLATFORM',
        ...(params.providerCredentialId
          ? { providerCredentialId: params.providerCredentialId }
          : {}),
        ...(params.occurredAt ? { occurredAt: params.occurredAt } : {}),
      },
    ],
    skipDuplicates: true,
  });
}

/**
 * 一次性计算并写入某类用量（查询价格 + 计算 + 落库）。
 *
 * 这是三条业务路径（chat / worker / agent）都应该调用的统一入口，
 * 保证成本口径完全一致。
 *
 * `options.pricing` 可显式传入价格，跳过数据库查询：
 *   - **集成测试**用它避免依赖真实 DB（lookupPrice 走 withBypass，
 *     无法注入假事务 —— 与 withTenant 是同一类可测试性问题）；
 *   - 高并发场景可在批量前预取一次价格再复用，省掉 N 次查询。
 *   - 显式传 `null` 表示「明确无价格」，与「不传」语义不同。
 */
export async function recordUsage(
  tx: TenantTx,
  params: RecordUsageParams,
  options: { pricing?: ModelPricing | null } = {},
): Promise<UsageCost> {
  let pricing: ModelPricing | null;

  if (options.pricing !== undefined) {
    // 调用方显式给了价格（含显式 null）：不再查库
    pricing = options.pricing;
  } else if (params.model !== null && params.model !== undefined) {
    pricing = await lookupPrice(
      params.provider ?? 'OPENAI',
      params.model,
      params.occurredAt ?? new Date(),
    );
  } else {
    // 无模型信息时无法定价（例如纯 API 调用计数）
    pricing = null;
  }

  const { unitCostUsd, priced } = computeUnitCost(params.kind, pricing);
  const costUsd = roundTo(params.quantity * unitCostUsd, 6);

  await recordUsageEvent(tx, params, { unitCostUsd, costUsd, priced });

  return { unitCostUsd, costUsd, priced };
}
