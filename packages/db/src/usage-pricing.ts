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
 * 2. model_prices 是平台级配置表。优先复用调用方事务，避免再占一条连接。
 *
 * 3. 缓存同时受 TTL 和价目生效区间约束，当期请求可以复用，同一模型在改价前后仍能独立核算。
 */

const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 1000;

interface CacheEntry {
  value: ModelPricing;
  effectiveFrom: number;
  nextEffectiveFrom: number;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();

/** 测试用：清空缓存 */
export function __clearPriceCache(): void {
  cache.clear();
}

/**
 * 去掉模型标识里的 provider 前缀，得到价格表用的裸模型名。
 *
 * ── 为什么需要 ──
 *
 * `KnowledgeBase.embeddingModel` 存的是 `openai:text-embedding-3-small`
 * 这种「provider:model」形式（建库时生成，便于展示"用了哪家的哪个模型"）。
 * 而 `model_prices.model` 存的是裸名 `text-embedding-3-small`。
 *
 * 直接拿去查价格必然查不到 → `priced: false` → **成本记 0**。
 * 实测：3361 个 embedding token 全部按零成本入账，平台白干。
 *
 * 兼容裸名（没有冒号时原样返回），所以历史数据与新建库都能定价。
 */
export function stripProviderPrefix(model: string): string {
  const trimmed = model.trim();
  const idx = trimmed.indexOf(':');
  if (idx <= 0) return trimmed;
  const prefix = trimmed.slice(0, idx);
  // 只处理「合法 provider 名」形式的前缀，避免误伤模型名自带的冒号
  // （如 "qwen:7b:latest" —— 前缀 qwen 合法但这里只切一层，结果 "7b:latest"
  //  仍查不到价格，属于可接受的退化：宁可查不到，也不要错误匹配到别的模型）
  if (!/^[a-z0-9_-]{1,20}$/i.test(prefix)) return trimmed;
  return trimmed.slice(idx + 1);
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
  /** 可选的当前事务：传入则复用它的连接，避免另开一条 */
  tx?: TenantTx,
): Promise<ModelPricing | null> {
  /**
   * 先按**原名**查（兼容历史上直接存裸名、或价格表里确实配了带前缀的名字），
   * 查不到再去掉 provider 前缀重试。
   *
   * 缓存按价目中的原名分别维护，防止回退到裸名的结果遮住随后生效的精确价格。
   */
  const providerKey = provider.toUpperCase();
  const bareModel = stripProviderPrefix(model);
  let price = await queryPrice(providerKey, model, at, tx);
  if (!price && bareModel !== model) {
    price = await queryPrice(providerKey, bareModel, at, tx);
  }

  return price;
}

interface PriceRow {
  input_per_mtok: string | null;
  output_per_mtok: string | null;
  cached_per_mtok: string | null;
  embedding_per_mtok: string | null;
  effective_from: Date;
  next_effective_from: Date | null;
}

/**
 * 查询价格。
 *
 * ⚠️ **必须优先复用调用方的事务。**
 *
 *   `model_prices` 没有 RLS（是平台级配置表），早期这里无条件用 `withBypass`
 *   → 每次 `recordUsage` 都在**已打开的事务里再开一个事务**，占第二条连接。
 *
 *   并发事务数达到连接池上限时（容器内常见 5~9），
 *   新事务永远拿不到连接、旧事务又在等它返回 → **死锁到 P2028 超时**。
 *   而 chat/service.ts 会吞掉这个异常，导致回答与计费**双双静默丢失**。
 *
 *   传入 tx 时直接在它上面查：同一条连接、同一个事务，没有额外开销。
 */
async function queryPrice(
  provider: string,
  model: string,
  at: Date,
  tx?: TenantTx,
): Promise<ModelPricing | null> {
  const key = `${provider}:${model}`;
  const occurredAt = at.getTime();
  const cached = cache.get(key);
  if (
    cached &&
    cached.expiresAt > Date.now() &&
    occurredAt >= cached.effectiveFrom &&
    occurredAt < cached.nextEffectiveFrom
  ) {
    return cached.value;
  }

  const run = async (client: {
    $queryRaw: <T>(q: TemplateStringsArray, ...v: unknown[]) => Promise<T>;
  }): Promise<PriceRow[]> =>
    client.$queryRaw<PriceRow[]>`
      SELECT p.input_per_mtok, p.output_per_mtok, p.cached_per_mtok, p.embedding_per_mtok,
             p.effective_from,
             (SELECT n.effective_from
              FROM model_prices n
              WHERE n.provider = p.provider AND n.model = p.model
                AND n.effective_from > p.effective_from
              ORDER BY n.effective_from ASC
              LIMIT 1) AS next_effective_from
      FROM model_prices p
      WHERE p.provider::text = ${provider}
        AND p.model = ${model}
        AND p.effective_from <= ${at}
      ORDER BY p.effective_from DESC
      LIMIT 1
    `;

  // 有事务就用事务（关键：不加锁、不新开连接）
  const rows = tx ? await run(tx as never) : await withBypass(async (inner) => run(inner as never));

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

  // 仅缓存有效价格，避免新录入的价目在 TTL 内继续显示为未定价。
  cache.delete(key);
  cache.set(key, {
    value: pricing,
    effectiveFrom: row.effective_from.getTime(),
    nextEffectiveFrom: row.next_effective_from?.getTime() ?? Number.POSITIVE_INFINITY,
    expiresAt: Date.now() + CACHE_TTL_MS,
  });
  if (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }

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
      // 传入当前事务：复用连接，避免在开放事务里再开一条（死锁风险）
      tx,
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
