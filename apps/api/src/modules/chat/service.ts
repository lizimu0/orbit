import { PLATFORM_EMBEDDING_DIMENSIONS } from '@orbit/config';
import type { ChatMessageInput, SseEvent } from '@orbit/contracts';
import {
  lookupPrice,
  type ModelPricing,
  recordUsage,
  recordUsageEvent,
  type TenantTx,
  withTenant,
} from '@orbit/db';
import { createGateway, estimateTokens, type LlmGateway } from '@orbit/llm';
import {
  buildContextBlock,
  createRetriever,
  type DbRetriever,
  prismaExecutor,
  RAG_SYSTEM_PROMPT,
  type RetrievedChunk,
  selectWithinBudget,
} from '@orbit/rag';
import { AppError, ServiceUnavailableError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';

import type { ChatBody } from './schemas.js';

/**
 * 问答服务。
 *
 * 职责：把「检索 → 拼 prompt → 调模型 → 落库 → 计费」串成一个流程，
 * 并以 SSE 事件流的形式把结果吐给前端。
 *
 * 关键设计：
 *   1. **citations 先于正文发送**：前端可以先渲染引用来源，用户边读答案边看出处。
 *   2. **流中断不重试**：已经吐了 token 再重试会产生重复内容。已消耗的 token 照常计费
 *      （成本已经发生，不能假装没花）。
 *   3. **检索失败不阻断回答**：检索挂了就退化为「无 RAG 的直接回答」，
 *      并在事件里告知用户，而不是整个请求 500。
 *   4. **计费与运行记录在流结束后统一落库**：流式过程中不写库，避免长事务。
 */

/** 留给参考资料的 token 预算。塞太多反而降低质量（lost in the middle）。 */
const CONTEXT_BUDGET_TOKENS = 6000;
/** 检索召回数（融合后） */
const RETRIEVAL_TOP_K = 8;

/**
 * 价格解析器。
 *
 * 抽成注入点而不是直接调 lookupPrice：
 *   lookupPrice 走 withBypass（绑定模块级 prisma），
 *   集成测试无法把它指向 PGlite——与 withTenant 是同一类可测试性问题。
 *   注入后生产仍用 DB 查价，测试可给固定价格，行为完全可控。
 */
export type PriceResolver = (
  provider: string,
  model: string,
  occurredAt: Date,
) => Promise<ModelPricing | null>;

export interface ChatDeps {
  gateway?: LlmGateway;
  retriever?: DbRetriever;
  /** 租户事务执行器：集成测试里注入 PGlite 适配器用 */
  tenantRunner?: TenantRunner;
  /** 价格解析器：集成测试注入固定价格 */
  priceResolver?: PriceResolver;
}

let cachedGateway: LlmGateway | null = null;
let cachedRetriever: DbRetriever | null = null;
let cachedTenantRunner: TenantRunner | null = null;

/**
 * 价格解析器。
 *
 * ⚠️ **必须接受并传递 `tx`（P1-4）。**
 *
 *   早期签名是 `(provider, model, at) => lookupPrice(provider, model, at)`
 *   —— **没有 tx**。于是调用点 `getPriceResolver()(provider, model, at)`
 *   在**已打开的事务里**触发了 `lookupPrice` 的 `withBypass` 分支，
 *   那是另开一个事务、另占一条连接。
 *
 *   并发对话时：N 个请求各持一条连接跑自己的事务，
 *   又各自再申请一条去查价格。连接池（容器内常见 5~9）被瞬间打满后，
 *   新事务永远拿不到连接、旧事务又在等它返回 → P2028 超时死锁。
 *   而 `persistAssistantTurn` 的失败会被吞，表现为**回答与计费双双静默丢失**。
 *
 *   传 tx 后走同一条连接、同一个事务，没有额外开销。
 *   这条与 `usage-pricing.ts` 的 `queryPrice` 注释描述的是同一个坑。
 */
type TxAwarePriceResolver = (
  provider: string,
  model: string,
  at: Date,
  tx?: TenantTx,
) => Promise<ModelPricing | null>;

let cachedPriceResolver: TxAwarePriceResolver | null = null;

function getPriceResolver(): TxAwarePriceResolver {
  cachedPriceResolver ??= async (provider, model, occurredAt, tx) =>
    lookupPrice(provider, model, occurredAt, tx);
  return cachedPriceResolver;
}

/**
 * 租户事务执行器。
 *
 * 为什么抽成可注入：`withTenant` 绑定了模块级的 prisma 实例，
 * 集成测试里要指向 PGlite 就必须能替换它。
 * 抽出这一层后，测试可以注入自己的执行器，而不用 mock 整个 DB 层。
 */
export type TenantRunner = <T>(
  tenantId: string,
  fn: (tx: TenantTx) => Promise<T>,
  options?: { timeoutMs?: number },
) => Promise<T>;

function getTenantRunner(): TenantRunner {
  cachedTenantRunner ??= async (tenantId, fn, options) =>
    withTenant(
      tenantId,
      fn,
      options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {},
    );
  return cachedTenantRunner;
}

/**
 * 惰性构造网关与检索器。
 *
 * 为什么惰性：模块加载时就构造会要求环境变量齐全，
 * 而 `GET /healthz` 之类的端点不应该因为缺 OPENAI_API_KEY 而无法加载模块。
 * 真正的失败推迟到「用户实际发起对话」时，且错误信息更明确。
 */
function getGateway(): LlmGateway {
  cachedGateway ??= createGateway();
  return cachedGateway;
}

/**
 * 查询向量的计算结果（含计费所需信息）。
 *
 * ⚠️ **RAG 查询的 embedding 也必须计费（P2-d）。**
 *
 *   每次对话检索都要把用户问题转向量 —— 一次真实的 embedding API 调用。
 *   早期只取 `embeddings[0]` 就丢弃 rest，**`usage.inputTokens` 与 `costUsd`
 *   完全没有记录**：成本由平台承担，账单里看不到，配额也不算。
 *
 *   按每用户每天 100 次对话估算，单次查询约 20 tokens，
 *   一个月就是 6 万 tokens × 租户数 —— 不是可以忽略的量。
 */
export interface QueryEmbedding {
  vector: number[];
  inputTokens: number;
  costUsd: number;
  model: string;
  /**
   * 这笔成本是否**真的**按价目表核算过（P2-2）。
   *
   * ⚠️ **必填，不是可选。**
   *
   *   做成可选时，构造点漏传 → 类型检查通过 → 记账处 `priced === true`
   *   恒为 false → **所有 embedding 都被标成"未定价"**，
   *   即使价格表里明明配了单价。第十二轮就是这么引入的。
   *
   *   现在改为必填：注入 `embedQuery` 的实现（含测试替身）
   *   必须显式给出这个结论，漏传编译失败。
   */
  priced: boolean;
}

function getRetriever(gateway: LlmGateway): DbRetriever {
  cachedRetriever ??= createRetriever({
    embedQuery: async (text) => {
      // 查询向量必须与入库时同一维度，否则相似度计算无意义
      const result = await gateway.embed('embed', [text], {
        dimensions: PLATFORM_EMBEDDING_DIMENSIONS,
      });
      const vector = result.embeddings[0];
      if (!vector) {
        throw new Error('嵌入服务未返回向量');
      }
      return vector;
    },
  });
  return cachedRetriever;
}

/** 测试注入用：允许替换全局单例 */
export function __setChatDepsForTests(deps: ChatDeps | null): void {
  cachedGateway = deps?.gateway ?? null;
  cachedRetriever = deps?.retriever ?? null;
  cachedTenantRunner = deps?.tenantRunner ?? null;
  cachedPriceResolver = deps?.priceResolver ?? null;
}

/**
 * 判断凭据是否为租户 BYO。
 *
 * 约定：Provider.credentialLabel 形如 `tenant:xxx`（BYO）或 `platform:xxx`（平台）。
 * 这个约定来自 @orbit/llm 的 providers/index.ts，改动时必须同步。
 */
function isByoLabel(label: string): boolean {
  return label.startsWith('tenant:');
}

// ---------------------------------------------------------------------------
// 检索与 prompt 组装
// ---------------------------------------------------------------------------

interface PreparedContext {
  systemPrompt: string;
  citations: Array<{
    chunkId: string;
    documentId: string;
    documentName: string;
    page: number | null;
    score: number;
    snippet: string;
  }>;
  /** 检索是否成功；失败时给出原因，前端可提示「未使用知识库」 */
  retrievalError?: string;
  /**
   * RAG 查询 embedding 的用量与成本（P2-d）。
   *
   * 不在这里计费，是因为 `prepareContext` 不持有租户事务；
   * 由调用方在落库时一并 recordUsage。
   */
  embeddingUsage?: EmbeddingUsage;
}

/**
 * 查询 embedding 的计费信息。
 *
 * ⚠️ **抽成单一类型，不要在两处各写一遍。**
 *
 *   第十二轮的缺陷正是"字段定义了两处、其中一处漏传"：
 *   类型里加了 `priced?:`，构造点没传，类型检查照样通过。
 *   统一成一个类型后，字段增删只有一处，漏传会直接编译失败（`priced` 必填）。
 */
export interface EmbeddingUsage {
  inputTokens: number;
  costUsd: number;
  model: string;
  /** 是否真实定价（由 `embeddingPricingVerdict` 产生，必填） */
  priced: boolean;
}

/** 引用片段的最大长度：太长会把 SSE 事件撑大，且 UI 上没必要 */
const SNIPPET_MAX_CHARS = 240;

function toCitations(chunks: RetrievedChunk[]): PreparedContext['citations'] {
  return chunks.map((chunk) => ({
    chunkId: chunk.chunkId,
    documentId: chunk.documentId,
    documentName: chunk.documentName,
    page: chunk.page ?? null,
    score: chunk.score,
    snippet:
      chunk.content.length > SNIPPET_MAX_CHARS
        ? `${chunk.content.slice(0, SNIPPET_MAX_CHARS)}…`
        : chunk.content,
  }));
}

async function prepareContext(params: {
  tenantId: string;
  query: string;
  knowledgeBaseIds: string[];
  retriever: DbRetriever;
  /**
   * 查询向量的计算函数。
   *
   * ⚠️ 它是外部 HTTP 调用，必须由**事务外**的调用方执行（P1-7）。
   * 不给则不走向量路（只剩关键词路），而不是把 HTTP 拉进事务。
   *
   * 返回 `{ vector, inputTokens, costUsd, model }`：调用方需要这些来计费（P2-d）。
   */
  embedQuery?: (text: string) => Promise<QueryEmbedding>;
}): Promise<PreparedContext> {
  const basePrompt = RAG_SYSTEM_PROMPT;

  if (params.knowledgeBaseIds.length === 0) {
    // 未指定知识库：不检索，直接回答（Playground 的「纯对话」模式）
    return { systemPrompt: '你是 Orbit 的 AI 助手。请准确、简洁地回答用户问题。', citations: [] };
  }

  try {
    /**
     * ⚠️ **先在事务外算好查询向量（P1-7）。**
     *
     *   `embedQuery` 是外部 HTTP 调用（最长 60s）。早期它在租户事务**内部**执行：
     *     1. 整个等待期间占着一条数据库连接
     *     2. 会撞上 withTenant 的 15s 事务超时 → 检索直接失败
     *     3. 并发几个检索就能占满连接池（容器内常见 5~9 条）
     *
     *   提到事务外后，事务里只剩纯 SQL（毫秒级）。
     *   失败也不影响关键词路（向量是可选增强）。
     */
    let queryVector: number[] | undefined;
    let embeddingUsage: PreparedContext['embeddingUsage'];
    if (params.knowledgeBaseIds.length > 0 && params.query.trim().length > 0 && params.embedQuery) {
      try {
        const embedded = await params.embedQuery(params.query);
        queryVector = embedded.vector;
        /**
         * 记录用量供落库时计费（P2-d）。
         *
         * ⚠️ **`priced` 必须一起带下去（第十二轮 P2-2）。**
         *
         *   上一轮在记账处把硬编码的 `priced: true` 改成了
         *   `params.embeddingUsage.priced === true` —— 但**这里没传这个字段**，
         *   于是它恒为 `undefined`，`=== true` 恒为 false。
         *   结果是所有 embedding 成本都被标记为"未定价"，
         *   即使价格表里明明配了单价。
         *
         *   两个方向都要错得明白：
         *     · 无条件 true  → 配置缺失被伪装成零成本（看不到在亏钱）
         *     · 永远 false   → 真实成本被标成未定价（报表里全是"未知"）
         */
        embeddingUsage = {
          inputTokens: embedded.inputTokens,
          costUsd: embedded.costUsd,
          model: embedded.model,
          /**
           * `priced` 现在是**必填字段** —— 忘了写会编译失败。
           *
           * 这正是想要的效果：第十二轮的缺陷就是"字段可选 + 构造点漏传"
           * → 恒 false → 所有 embedding 被标成未定价。
           * 改成必填后，这类遗漏在 `tsc` 阶段就暴露。
           */
          priced: embedded.priced,
        };
      } catch (error) {
        // 向量算不出来不阻断检索：关键词路仍可工作
        logger.warn(
          { err: error instanceof Error ? error.message : String(error) },
          '查询向量计算失败，本次检索降级为关键词路',
        );
      }
    }

    // 检索必须包在租户事务里：RLS 才会放行，且 set_config 的 hnsw.ef_search 才生效
    const chunks = await getTenantRunner()(params.tenantId, async (tx) => {
      const executor = prismaExecutor(tx as unknown as Parameters<typeof prismaExecutor>[0]);
      return params.retriever.retrieve({
        tenantId: params.tenantId,
        knowledgeBaseIds: params.knowledgeBaseIds,
        query: params.query,
        topK: RETRIEVAL_TOP_K,
        /**
         * 显式二选一（`VectorInput` 是判别联合，不允许多状态叠加）。
         *
         *   - 拿到向量 → `{ queryVector }`（事务内纯 SQL）
         *   - 没拿到   → `{ skipVectorOnMissingQueryVector: true }`
         *                （算失败了，降级关键词；**不要**在事务内重试外部 HTTP）
         *
         * 用三元而不是 `...(cond ? {...} : {})`：展开会让 TS 推出
         * "两种属性都可能存在"的联合，与 `never` 冲突。
         */
        ...(queryVector ? { queryVector } : { skipVectorOnMissingQueryVector: true as const }),
        executor,
      });
    });

    if (chunks.length === 0) {
      return {
        systemPrompt: basePrompt.replace('{{context}}', '（知识库中没有找到相关内容）'),
        citations: [],
        retrievalError: '知识库中没有找到相关内容',
        ...(embeddingUsage ? { embeddingUsage } : {}),
      };
    }

    const selected = selectWithinBudget(chunks, CONTEXT_BUDGET_TOKENS, estimateTokens);
    return {
      systemPrompt: basePrompt.replace('{{context}}', buildContextBlock(selected)),
      citations: toCitations(selected),
      ...(embeddingUsage ? { embeddingUsage } : {}),
    };
  } catch (error) {
    // 检索失败不阻断回答：降级为无上下文回答，但要明确告知
    const message = error instanceof Error ? error.message : String(error);
    logger.warn({ err: message, tenantId: params.tenantId }, 'RAG 检索失败，降级为无上下文回答');
    return {
      systemPrompt: '你是 Orbit 的 AI 助手。请准确、简洁地回答用户问题。',
      citations: [],
      retrievalError: '知识库检索失败，本次回答未使用文档',
    };
  }
}

// ---------------------------------------------------------------------------
// 会话与消息持久化
// ---------------------------------------------------------------------------

/**
 * 找到或创建会话。
 *
 * 注意：这里用 withTenant，因为 conversations/messages 都有 RLS。
 * 用**第一条用户消息**做标题（截断），这是最常见的做法且无额外成本。
 */
async function resolveConversation(
  params: ChatContext & {
    conversationId?: string;
    firstUserMessage: string;
  },
): Promise<string> {
  const userId = params.userId ?? null;
  return getTenantRunner()(params.tenantId, async (tx) => {
    if (params.conversationId) {
      const existing = await tx.conversation.findFirst({
        where: {
          id: params.conversationId,
          tenantId: params.tenantId,
          projectId: params.projectId,
          userId,
          ...(params.apiKeyId ? { metadata: { path: ['apiKeyId'], equals: params.apiKeyId } } : {}),
        },
        select: { id: true },
      });
      // 传了 id 但不属于当前租户/不存在：当作新会话处理，不报错（避免泄露存在性）
      if (existing) return existing.id;
    }

    const title = params.firstUserMessage.slice(0, 60);
    const created = await tx.conversation.create({
      data: {
        tenantId: params.tenantId,
        projectId: params.projectId,
        userId,
        ...(params.apiKeyId ? { metadata: { apiKeyId: params.apiKeyId } } : {}),
        title,
      },
      select: { id: true },
    });
    return created.id;
  });
}

/** 把用户消息写库（在调用模型之前，保证即使流失败也有记录） */
async function persistUserMessage(params: {
  tenantId: string;
  conversationId: string;
  userId: string | null;
  content: string;
}): Promise<void> {
  await getTenantRunner()(params.tenantId, async (tx) => {
    await tx.message.create({
      data: {
        tenantId: params.tenantId,
        conversationId: params.conversationId,
        userId: params.userId,
        role: 'USER',
        content: params.content,
      },
    });
  });
}

/** 流结束后落库：助手消息 + run + 计费事实 */
async function persistAssistantTurn(params: {
  tenantId: string;
  projectId: string;
  conversationId: string;
  content: string;
  citations: PreparedContext['citations'];
  runId: string;
  inputTokens: number;
  outputTokens: number;
  /** 缓存命中的输入 token（与 inputTokens 重叠，记账时需扣除） */
  cachedInputTokens?: number;
  model: string;
  /** 实际命中的供应商，用于价格查询（不同供应商同名模型价格可能不同） */
  provider: string;
  /** 凭据来源标识：	enant:* 表示 BYO，不应收模型费 */
  credentialLabel: string;
  latencyMs: number;
  aborted: boolean;
  /** RAG 查询 embedding 的用量（P2-d）：与对话用量同事务记账，避免漏计 */
  embeddingUsage?: EmbeddingUsage;
}): Promise<void> {
  await getTenantRunner()(
    params.tenantId,
    async (tx: TenantTx) => {
      const message = await tx.message.create({
        data: {
          tenantId: params.tenantId,
          conversationId: params.conversationId,
          role: 'ASSISTANT',
          content: params.content,
          parts: [],
          citations: params.citations as never,
          inputTokens: params.inputTokens,
          outputTokens: params.outputTokens,
          model: params.model,
          runId: params.runId,
        },
        select: { id: true },
      });

      await tx.run.update({
        where: { id: params.runId },
        data: {
          status: params.aborted ? 'CANCELLED' : 'SUCCEEDED',
          output: { messageId: message.id } as never,
          inputTokens: params.inputTokens,
          outputTokens: params.outputTokens,
          latencyMs: params.latencyMs,
          endedAt: new Date(),
        },
      });

      // 计费事实：幂等键按 run 维度，重放不会重复计费。
      // 成本由 usage-pricing 统一核算（查 model_prices 按调用时刻取价），
      // 三条业务路径（chat / worker / agent）必须走同一套逻辑，否则口径会漂移。
      let totalCostUsd = 0;

      /**
       * ⚠️ RAG 查询的 embedding 用量也必须记账（P2-d）。
       *
       *   每次对话检索都要把用户问题转向量 —— 一次真实的 embedding API 调用。
       *   早期完全不记：`embedQuery` 只取 `embeddings[0]`，`usage` 直接丢弃。
       *   于是这部分成本平台自己扛，账单里看不到、配额也不算。
       *
       * 幂等键按 run 维度：同一次问答重放不会重复计费。
       */
      if (params.embeddingUsage && params.embeddingUsage.inputTokens > 0) {
        /**
         * 用 `recordUsageEvent` 直接写入网关已算好的成本，
         * 而不是 `recordUsage`（后者会再查一次价格表，还可能查不到 → 记 0）。
         */
        const tokens = params.embeddingUsage.inputTokens;
        const costUsd = params.embeddingUsage.costUsd;
        await recordUsageEvent(
          tx,
          {
            tenantId: params.tenantId,
            projectId: params.projectId,
            runId: params.runId,
            kind: 'EMBEDDING_TOKENS',
            quantity: tokens,
            provider: params.provider,
            model: params.embeddingUsage.model,
            idempotencyKey: `run:${params.runId}:embedding`,
            credentialSource: params.credentialLabel.startsWith('tenant:') ? 'BYO' : 'PLATFORM',
          },
          {
            // 单价按「成本 / 用量」反推（网关已按真实价目核算）
            unitCostUsd: tokens > 0 ? costUsd / tokens : 0,
            costUsd,
            /**
             * ⚠️ **不能用硬编码的 `true`（P2-2）。**
             *
             * `computeEmbeddingCost` 在价格表**没有这个 embedding 模型**时
             * 同样返回 0。早期这里写死 `priced: true`，于是：
             *   - 看板的模型成本显示 $0，看起来"这个月没花钱"
             *   - 账单不发超额费，平台白扛 embedding 成本
             *   - 排查时无从发现，因为数据自己声称"已定价"
             *
             * 现在用网关给出的真实定价标记；注入方未提供时按未定价处理
             * （宁可显示"未定价"让人来配价格，也不要谎报零成本）。
             */
            priced: params.embeddingUsage.priced === true,
          },
        );
        totalCostUsd += costUsd;
      }

      if (params.inputTokens > 0) {
        /**
         * ⚠️ **缓存命中的输入必须单独记账（P2-e）。**
         *
         *   供应商返回的 `inputTokens` **包含**缓存命中的部分，
         *   而缓存通常便宜 10 倍（`cachedPerMtok` vs `inputPerMtok`）。
         *
         *   早期把整笔 inputTokens 都记为 `LLM_INPUT_TOKENS`（全价）：
         *     - 成本核算偏高（缓存部分按 10 倍价收）
         *     - 账单对不上供应商的真实扣费
         *
         *   现在拆成两条事件：
         *     LLM_INPUT_TOKENS  = inputTokens − cached（未缓存部分，全价）
         *     LLM_CACHED_TOKENS = cached（缓存部分，折扣价）
         *
         *   两者的成本分别由各自的单价算出，合计与 `computeCompletionCost`
         *   的口径一致（它也做了同样的拆分）。
         */
        const cached = Math.min(params.cachedInputTokens ?? 0, params.inputTokens);
        const uncached = Math.max(params.inputTokens - cached, 0);
        const pricing = await getPriceResolver()(params.provider, params.model, new Date(), tx);

        if (uncached > 0) {
          const inputCost = await recordUsage(
            tx,
            {
              tenantId: params.tenantId,
              projectId: params.projectId,
              runId: params.runId,
              kind: 'LLM_INPUT_TOKENS',
              quantity: uncached,
              provider: params.provider,
              model: params.model,
              credentialSource: isByoLabel(params.credentialLabel) ? 'BYO' : 'PLATFORM',
              idempotencyKey: `run:${params.runId}:input`,
            },
            { pricing },
          );
          totalCostUsd += inputCost.costUsd;
        }

        /**
         * 缓存部分：单独一条事件。
         *
         * 价格用 `cachedPerMtok`（缺失时 computeUnitCost 会回落到 inputPerMtok，
         * 与 `computeCompletionCost` 的行为一致）。
         */
        if (cached > 0) {
          const cachedCost = await recordUsage(
            tx,
            {
              tenantId: params.tenantId,
              projectId: params.projectId,
              runId: params.runId,
              kind: 'LLM_CACHED_TOKENS',
              quantity: cached,
              provider: params.provider,
              model: params.model,
              credentialSource: isByoLabel(params.credentialLabel) ? 'BYO' : 'PLATFORM',
              idempotencyKey: `run:${params.runId}:cached`,
            },
            {
              pricing: pricing
                ? { ...pricing, inputPerMtok: pricing.cachedPerMtok ?? pricing.inputPerMtok }
                : pricing,
            },
          );
          totalCostUsd += cachedCost.costUsd;
        }
      }

      if (params.outputTokens > 0) {
        const outputCost = await recordUsage(
          tx,
          {
            tenantId: params.tenantId,
            projectId: params.projectId,
            runId: params.runId,
            kind: 'LLM_OUTPUT_TOKENS',
            quantity: params.outputTokens,
            provider: params.provider,
            model: params.model,
            credentialSource: isByoLabel(params.credentialLabel) ? 'BYO' : 'PLATFORM',
            idempotencyKey: `run:${params.runId}:output`,
          },
          { pricing: await getPriceResolver()(params.provider, params.model, new Date(), tx) },
        );
        totalCostUsd += outputCost.costUsd;
      }

      // 把总成本回写到 run 上：列表页与仪表盘直接读这一列，不必每次聚合
      if (totalCostUsd > 0) {
        await tx.run.update({
          where: { id: params.runId },
          data: { costUsd: totalCostUsd },
        });
      }
    },
    { timeoutMs: 30_000 },
  );
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

export type ChatContext = {
  tenantId: string;
  projectId: string;
} & ({ userId: string; apiKeyId?: never } | { apiKeyId: string; userId?: never });

/**
 * 执行一次问答，返回 SSE 事件流。
 *
 * 用 AsyncGenerator 而非直接写 response：路由层负责序列化成 SSE 文本，
 * 这样这段逻辑可以脱离 HTTP 测试。
 */
export async function* runChat(
  input: ChatBody & { knowledgeBaseIds: string[] },
  ctx: ChatContext,
  signal?: AbortSignal,
): AsyncGenerator<SseEvent> {
  const gateway = getGateway();
  const retriever = getRetriever(gateway);

  const lastUserMessage = [...input.messages].reverse().find((m) => m.role === 'user');
  if (!lastUserMessage) {
    throw new AppError('VALIDATION_FAILED', '至少需要一条用户消息', 422);
  }

  const conversationId = await resolveConversation({
    ...ctx,
    ...(input.conversationId ? { conversationId: input.conversationId } : {}),
    firstUserMessage: lastUserMessage.content,
  });

  await persistUserMessage({
    tenantId: ctx.tenantId,
    conversationId,
    userId: ctx.userId ?? null,
    content: lastUserMessage.content,
  });

  const startedAt = Date.now();
  const prepared = await prepareContext({
    tenantId: ctx.tenantId,
    query: lastUserMessage.content,
    knowledgeBaseIds: input.knowledgeBaseIds,
    retriever,
    /**
     * 在**事务外**算查询向量（P1-7）。
     * 这里已经是 prepareContext 内部，而它会在上面先 await 这个函数、
     * 之后才进入 getTenantRunner() —— 顺序正确。
     */
    embedQuery: async (text: string): Promise<QueryEmbedding> => {
      const gw = gateway;
      const result = await gw.embed('embed', [text], {
        dimensions: PLATFORM_EMBEDDING_DIMENSIONS,
      });
      const vector = result.embeddings[0];
      if (!vector) throw new Error('嵌入服务未返回向量');
      // 带上用量：调用方要据此计费（P2-d）
      return {
        vector,
        inputTokens: result.usage.inputTokens,
        costUsd: result.costUsd,
        model: result.model,
        // 价格表没配这个 embedding 模型时 costUsd 也是 0，
        // 必须把「是否真定价」一起带下去，否则零成本会被当成已核算（P2-2）
        priced: result.priced,
      };
    },
  });

  // 先建 run 记录，才能把 message 与 usage 关联起来
  const runId = await getTenantRunner()(ctx.tenantId, async (tx) => {
    const run = await tx.run.create({
      data: {
        tenantId: ctx.tenantId,
        projectId: ctx.projectId,
        conversationId,
        status: 'RUNNING',
        input: { messages: input.messages, knowledgeBaseIds: input.knowledgeBaseIds } as never,
        startedAt: new Date(),
      },
      select: { id: true },
    });
    return run.id;
  });

  // 组装最终发给模型的 messages：system(prompt) + 历史消息
  const chatMessages = [
    { role: 'system' as const, content: prepared.systemPrompt },
    ...input.messages.map((m: ChatMessageInput) => ({
      role: m.role as 'system' | 'user' | 'assistant' | 'tool',
      content: m.content,
    })),
  ];

  yield {
    type: 'start',
    runId,
    messageId: `${runId}-assistant`,
  };

  // 引用先发：前端可预渲染，边读答案边看出处
  if (prepared.citations.length > 0) {
    yield { type: 'citations', citations: prepared.citations };
  } else if (prepared.retrievalError) {
    // 用 error 事件告知「降级」，但不中断流
    yield { type: 'error', code: 'RETRIEVAL_DEGRADED', message: prepared.retrievalError };
  }

  let text = '';
  let inputTokens = 0;
  let outputTokens = 0;
  /** 缓存命中的输入 token（计价更便宜，必须单独记账，否则按全价收） */
  let cachedInputTokens = 0;
  let model = input.route;
  // 供应商必须在流式过程中跟踪：价格表按 (provider, model) 定位，
  // 同一模型在不同供应商下价格可能不同（如 AZURE_OPENAI 与 OPENAI）。
  let providerKind = 'openai';
  // 凭据来源：计费据此判断是否收模型费（BYO 由客户自付）
  let credentialLabel = 'platform:unknown';
  let aborted = false;
  let failed: { code: string; message: string } | null = null;

  try {
    const stream = gateway.stream(
      input.route,
      {
        messages: chatMessages,
        ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
        ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
      },
      signal,
    );

    for await (const chunk of stream) {
      model = chunk.model;
      providerKind = chunk.provider;
      credentialLabel = chunk.credentialLabel;
      if (chunk.type === 'text') {
        text += chunk.delta;
        yield { type: 'token', delta: chunk.delta };
      } else if (chunk.type === 'usage') {
        // 供应商可能多次上报，取最大值避免被 0 覆盖
        inputTokens = Math.max(inputTokens, chunk.usage.inputTokens);
        outputTokens = Math.max(outputTokens, chunk.usage.outputTokens);
        if (chunk.usage.cachedInputTokens !== undefined) {
          cachedInputTokens = Math.max(cachedInputTokens, chunk.usage.cachedInputTokens);
        }
      }
    }
  } catch (error) {
    aborted = signal?.aborted === true;
    const message = error instanceof Error ? error.message : String(error);
    failed = {
      code: aborted ? 'ABORTED' : 'PROVIDER_ERROR',
      message: aborted ? '回答已取消' : message,
    };
    // 流中断不再重试：已吐出的内容会重复。错误直接告知前端。
    yield { type: 'error', code: failed.code, message: failed.message };
  }

  // 无论成功失败都落库：已发生的成本必须记录
  /**
   * ⚠️ **断连/中断时 token 统计为 0，但不代表没消耗。**
   *
   *   供应商只在流的最后一帧（`[DONE]` 之前）上报 usage。
   *   客户端在收到回答后立刻断开 → controller.abort() → 那一帧永远读不到
   *   → inputTokens = outputTokens = 0。
   *
   *   早期直接拿 0 去记账：`if (inputTokens > 0)` 判断失败 → **完全不记账**，
   *   也不扣配额。用户可以无限免费调用（拿到回答就断连）。
   *
   * 现在：发了内容但 usage 为 0 时，按已发出的文本估算并计费。
   * 估算偏高比漏计安全 —— 漏计是收入损失，偏高只是多收一点。
   */
  const hasOutput = text.trim().length > 0;
  const usageMissing = inputTokens === 0 && outputTokens === 0;
  if (hasOutput && usageMissing) {
    // 输出 token 按实际发出的文本估算
    outputTokens = estimateTokens(text);
    /**
     * 输入侧按**已知的提示词与检索上下文**估算。
     *
     * PreparedContext 只暴露 systemPrompt + citations，没有原始 user 文本，
     * 所以这里估算的是「系统提示 + 引用片段」——
     * 会略低于真实输入（少了用户消息本身），但足以避免"完全不记账"。
     * 宁可低估也不漏计：后续若能拿到 usage，真实值会覆盖估算。
     */
    const citationsText = prepared.citations.map((c) => c.snippet).join('\n');
    inputTokens = estimateTokens(prepared.systemPrompt) + estimateTokens(citationsText);
    logger.warn(
      { runId, inputTokens, outputTokens, aborted },
      '供应商未上报 usage（流被中断），已按估算计费',
    );
  }

  try {
    await persistAssistantTurn({
      tenantId: ctx.tenantId,
      projectId: ctx.projectId,
      conversationId,
      content: text,
      citations: prepared.citations,
      runId,
      inputTokens,
      outputTokens,
      ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
      model,
      provider: providerKind,
      credentialLabel,
      latencyMs: Date.now() - startedAt,
      aborted: aborted || failed !== null,
      ...(prepared.embeddingUsage ? { embeddingUsage: prepared.embeddingUsage } : {}),
    });
  } catch (error) {
    // 落库失败不应该让用户看到错误：内容已经发出去了
    logger.error({ err: error, runId }, '问答落库失败');
  }

  if (inputTokens > 0 || outputTokens > 0) {
    yield { type: 'usage', inputTokens, outputTokens };
  }

  if (!failed) {
    yield { type: 'done' };
  }
}

/** 供路由层在流开始前确认网关可用（缺 Key 时给出明确 503 而不是流到一半崩） */
export function assertGatewayConfigured(): void {
  try {
    const gateway = getGateway();
    const aliases = gateway.listAliases();
    if (aliases.length === 0) {
      throw new ServiceUnavailableError('模型网关未配置任何路由别名');
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new ServiceUnavailableError(
      `模型网关未就绪：${error instanceof Error ? error.message : String(error)}。` +
        '请在 .env 配置至少一个供应商密钥（如 OPENAI_API_KEY）。',
    );
  }
}
