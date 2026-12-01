import {
  AGENT_RUN_STALE_AFTER_MS,
  PLATFORM_EMBEDDING_DIMENSIONS,
  QUEUE_NAMES,
} from '@orbit/config';
import {
  broadcastEvent,
  EMPTY_PENDING_DELIVERIES,
  lookupPrice,
  type PendingDeliveryIds,
  recordUsageEvent,
  type TenantTx,
  withTenant,
} from '@orbit/db';
import {
  computeCompletionCost,
  createGateway,
  DEFAULT_PRICES,
  estimateTokens,
  type LlmGateway,
  priceKey,
  roundUsd,
} from '@orbit/llm';
import {
  buildContextBlock,
  createRetriever,
  type DbRetriever,
  prismaExecutor,
  RAG_SYSTEM_PROMPT,
} from '@orbit/rag';
import type { Job } from 'bullmq';
import { logger } from '../logger.js';
import { getQueue } from '../queues.js';
import { evaluateExpression } from './expression.js';
import {
  evalCondition,
  executeGraph,
  type GraphDefinition,
  type GraphNode,
  type NodeExecution,
  type NodeExecutor,
  type RunVariables,
} from './graph-engine.js';
import { executeHttpTool } from './http-tool.js';

/**
 * Agent 运行执行器 —— 图的遍历与边界保护由 graph-engine 负责，
 * 这里是**适配层**：把节点接到模型网关 / 检索器 / 数据库。
 *
 * 职责边界：
 *   - graph-engine.ts：纯逻辑（遍历、循环保护、变量作用域）→ 可单测
 *   - 本文件：副作用（调模型、查知识库、写 run_steps、计费）
 *
 * 为什么这样拆：执行语义的 bug（死循环、分支选错）靠集成测试很难复现，
 * 而副作用层的 bug（写错表、漏计费）只看代码就能发现。
 * 把前者变成纯函数后，用内存测试就能覆盖全部边界。
 */

export interface AgentRunJob {
  runId: string;
  tenantId: string;
  /** 审批通过后重新入队时带上：从哪个节点继续 */
  resumeFromNodeId?: string;
  /** API 入队前占住的 token 预扣。续跑任务不带这个字段，避免释放两次。 */
  quotaHoldTokens?: number;
  /**
   * 预扣所在的 Redis 键（入队时算好的账期）。
   * ⚠️ 释放时必须用它，不要按任务结束时间重算 —— 跨月会释放到错误的键。
   */
  quotaHoldKey?: string;
}

/** 单次运行允许的最大步数（防配置写错导致跑飞） */
const DEFAULT_MAX_STEPS = 20;
/** 单节点 LLM 调用的输出上限 */
const DEFAULT_MAX_TOKENS = 2048;
/** RAG 检索的上下文预算 */
const CONTEXT_BUDGET_TOKENS = 4000;

// ---------------------------------------------------------------------------
// 依赖单例（与 document-ingest 同一模式：惰性构造，避免启动期就要求密钥齐全）
// ---------------------------------------------------------------------------

let gateway: LlmGateway | null = null;
let retriever: DbRetriever | null = null;

function getGateway(): LlmGateway {
  gateway ??= createGateway();
  return gateway;
}

function getRetriever(): DbRetriever {
  if (retriever) return retriever;
  const gw = getGateway();
  retriever = createRetriever({
    embedQuery: async (text) => {
      // 查询向量必须与入库时同一维度，否则相似度计算无意义
      const result = await gw.embed('embed', [text], {
        dimensions: PLATFORM_EMBEDDING_DIMENSIONS,
      });
      const vector = result.embeddings[0];
      if (!vector) throw new Error('嵌入服务未返回向量');
      return vector;
    },
  });
  return retriever;
}

/** 测试注入用 */
export function __setAgentDepsForTests(
  deps: { gateway?: LlmGateway; retriever?: DbRetriever } | null,
): void {
  gateway = deps?.gateway ?? null;
  retriever = deps?.retriever ?? null;
}

// ---------------------------------------------------------------------------
// 节点执行器
// ---------------------------------------------------------------------------

interface ExecutorContext {
  tenantId: string;
  runId: string;
  projectId: string;
  systemPrompt: string | null;
}

/**
 * 构造节点执行器。
 *
 * 每个节点返回 NodeExecution，其中 usage 字段用于计费——
 * 计费在**节点粒度**记录，这样「哪个步骤花了多少钱」是精确的，
 * 而不是只知道整个 run 的总成本。
 */
function createNodeExecutor(context: ExecutorContext): NodeExecutor {
  return async (node: GraphNode, variables: RunVariables): Promise<NodeExecution> => {
    switch (node.type) {
      case 'retrieve':
        return executeRetrieve(node, variables, context);
      case 'llm':
        return executeLlm(node, variables, context);
      case 'transform':
        return executeTransform(node, variables);
      case 'condition': {
        const expression = typeof node.config?.expr === 'string' ? node.config.expr : undefined;
        if (!expression) {
          return { ok: false, error: `${node.id} 缺少 config.expr` };
        }
        const result = evalCondition(expression, variables);
        if (!result.ok) {
          // 表达式写错 → 节点失败（而不是静默走 false 分支）
          return { ok: false, error: `条件表达式错误：${result.error}` };
        }
        return {
          ok: true,
          output: { expr: expression, branch: result.branch },
          branch: result.branch,
        };
      }
      case 'approval':
        return { ok: true, output: { awaiting: true }, awaitingApproval: true };
      case 'tool':
        return executeToolNode(node, variables, context);
      case 'loop':
        return {
          ok: false,
          error: `${node.id}：loop 节点尚未实现。循环请用 condition + 边上的 maxIterations 表达。`,
        };
      default:
        return { ok: false, error: `未知节点类型：${String((node as GraphNode).type)}` };
    }
  };
}

/** retrieve 节点：从知识库召回上下文 */
async function executeRetrieve(
  node: GraphNode,
  variables: RunVariables,
  context: ExecutorContext,
): Promise<NodeExecution> {
  const knowledgeBaseId =
    typeof node.config?.knowledgeBaseId === 'string' ? node.config.knowledgeBaseId : undefined;
  if (!knowledgeBaseId) {
    return { ok: false, error: `${node.id} 缺少 config.knowledgeBaseId` };
  }

  // 查询文本：优先取上一节点的文本输出，否则用原始 input.query
  const query = extractQuery(variables);
  if (!query) {
    return { ok: false, error: `${node.id} 无法确定查询文本：input.query 与上游节点输出都为空` };
  }

  const topK = typeof node.config?.topK === 'number' ? node.config.topK : 6;
  const r = getRetriever();

  /**
   * ⚠️ **查询向量必须在事务外算好（P1-7）。**
   *
   *   `embed` 是外部 HTTP 调用（最长 60s）。早期它在 withTenant 内部执行：
   *     1. 等待期间占着一条数据库连接
   *     2. 会撞上 withTenant 的 15s 事务超时
   *     3. 并发几个节点就能占满连接池
   *
   *   放到事务外后，事务里只剩纯 SQL。
   */
  let queryVector: number[] | undefined;
  /**
   * 查询 embedding 的计费信息（第十三轮 P2-2）。
   *
   * ⚠️ 早期这里只取 `embeddings[0]`，`usage` 与 `costUsd` **直接丢弃** ——
   *   每次检索都在花平台的钱，却一分钱都不记：
   *     - 看板的模型成本少了这一块
   *     - 账单不发这部分超额费
   *     - 配额也不算（用户可以用检索绕过额度）
   *
   *   注意 `priced`：价格表没配这个 embedding 模型时 `costUsd` 也是 0，
   *   与"模型免费"无法区分。必须把结论一起带下去（与 chat 侧同源）。
   */
  let embeddingUsage:
    | { tokens: number; costUsd: number; model: string; priced: boolean }
    | undefined;
  try {
    const embedResult = await getGateway().embed('embed', [query], {
      dimensions: PLATFORM_EMBEDDING_DIMENSIONS,
    });
    queryVector = embedResult.embeddings[0];
    embeddingUsage = {
      tokens: embedResult.usage.inputTokens,
      costUsd: embedResult.costUsd,
      model: embedResult.model,
      priced: embedResult.priced,
    };
  } catch (error) {
    // 向量算不出来不阻断：关键词路仍可返回结果
    logger.warn(
      { err: error instanceof Error ? error.message : String(error) },
      '检索节点：查询向量计算失败，降级为关键词路',
    );
  }

  try {
    const chunks = await withTenant(context.tenantId, async (tx) =>
      r.retrieve({
        tenantId: context.tenantId,
        knowledgeBaseIds: [knowledgeBaseId],
        query,
        topK,
        /**
         * 显式二选一（`VectorInput` 是判别联合）。
         *
         * 上面已在**事务外**算过查询向量：
         *   - 拿到 → `queryVector`，事务内只剩纯 SQL
         *   - 没拿到 → 明确跳过向量路，降级关键词
         *
         * 绝不能在事务内重试 embedQuery（外部 HTTP，占连接 60s、
         * 撞 15s 事务超时）。与 chat 路径保持一致。
         */
        ...(queryVector ? { queryVector } : { skipVectorOnMissingQueryVector: true as const }),
        executor: prismaExecutor(tx as unknown as Parameters<typeof prismaExecutor>[0]),
      }),
    );

    // 预算裁剪：塞太多反而降低质量（lost in the middle）
    let used = 0;
    const selected = [];
    for (const chunk of chunks) {
      const cost = estimateTokens(chunk.content);
      if (used + cost > CONTEXT_BUDGET_TOKENS) break;
      selected.push(chunk);
      used += cost;
    }

    return {
      ok: true,
      output: {
        query,
        contextBlock: selected.length > 0 ? buildContextBlock(selected) : '',
        chunkCount: selected.length,
        citations: selected.map((chunk) => ({
          chunkId: chunk.chunkId,
          documentId: chunk.documentId,
          documentName: chunk.documentName,
          page: chunk.page ?? null,
          score: chunk.score,
        })),
      },
      /**
       * 有 embedding 用量时才带 `usage` —— 否则下游记账会写出一条
       * "0 token 的 LLM 记录"（那会让 `run_steps` 里多出无意义的行）。
       */
      ...(embeddingUsage && embeddingUsage.tokens > 0
        ? {
            usage: {
              // 检索节点没有 LLM 调用，token 与成本都记 0
              inputTokens: 0,
              outputTokens: 0,
              provider: 'PLATFORM',
              model: embeddingUsage.model,
              costUsd: 0,
              priced: embeddingUsage.priced,
              embedding: embeddingUsage,
            },
          }
        : {}),
    };
  } catch (error) {
    // 检索失败不阻断：LLM 节点可以无上下文回答
    return {
      ok: true,
      output: {
        query,
        contextBlock: '',
        chunkCount: 0,
        citations: [],
        degraded: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/** llm 节点：调模型生成 */
async function executeLlm(
  node: GraphNode,
  variables: RunVariables,
  context: ExecutorContext,
): Promise<NodeExecution> {
  const route = typeof node.config?.route === 'string' ? node.config.route : 'smart';
  const prompt = buildLlmPrompt(node, variables, context);

  const gw = getGateway();

  try {
    const occurredAt = new Date();
    const result = await gw.complete(route, {
      messages: [
        { role: 'system', content: context.systemPrompt ?? '你是 Orbit 的 AI 助手。' },
        { role: 'user', content: prompt },
      ],
      ...(typeof node.config?.temperature === 'number'
        ? { temperature: node.config.temperature }
        : {}),
      maxTokens:
        typeof node.config?.maxTokens === 'number' ? node.config.maxTokens : DEFAULT_MAX_TOKENS,
    });
    const pricing = await lookupPrice(result.provider, result.model, occurredAt).catch(
      (error: unknown) => {
        logger.warn(
          { err: error, provider: result.provider, model: result.model },
          '读取模型价格失败',
        );
        return null;
      },
    );
    const effectivePricing = pricing ?? DEFAULT_PRICES[priceKey(result.provider, result.model)];
    const costUsd = effectivePricing
      ? computeCompletionCost(result.usage, effectivePricing)
      : result.costUsd;
    const inputCostUsd = effectivePricing
      ? computeCompletionCost({ ...result.usage, outputTokens: 0 }, effectivePricing)
      : result.usage.outputTokens === 0
        ? costUsd
        : 0;

    return {
      ok: true,
      output: {
        text: result.text,
        model: result.model,
        provider: result.provider,
        finishReason: result.finishReason,
      },
      usage: {
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        provider: result.provider,
        model: result.model,
        costUsd,
        inputCostUsd,
        priced: Boolean(effectivePricing),
        credentialSource: result.credentialLabel.startsWith('tenant:') ? 'BYO' : 'PLATFORM',
        occurredAt,
      },
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * 拼 prompt。
 *
 * 优先级：
 *   1. config.prompt 是模板（支持 {{context}} / {{input}} 占位）
 *   2. 有 retrieve 节点的输出 → 用 RAG 系统提示词格式
 *   3. 都没有 → 直接用用户的 query
 */
function buildLlmPrompt(
  node: GraphNode,
  variables: RunVariables,
  context: ExecutorContext,
): string {
  const template = typeof node.config?.prompt === 'string' ? node.config.prompt : undefined;
  const inputText = stringifyForPrompt(variables.input);

  // 找最近一个 retrieve 节点的输出（按 steps 的插入顺序，最后写入的就是最近的）
  const contextBlock = findLatestContextBlock(variables);

  if (template) {
    return template
      .replace(/\{\{\s*context\s*\}\}/g, contextBlock || '（无参考资料）')
      .replace(/\{\{\s*input\s*\}\}/g, inputText);
  }

  if (contextBlock) {
    return `${RAG_SYSTEM_PROMPT.replace('{{context}}', contextBlock)}\n\n用户问题：${inputText}`;
  }

  void context;
  return inputText || '（输入为空）';
}

function findLatestContextBlock(variables: RunVariables): string {
  // 从后往前找带 contextBlock 的步骤（最近一次检索最有价值）
  const entries = Object.entries(variables.steps).reverse();
  for (const [, output] of entries) {
    if (output && typeof output === 'object' && 'contextBlock' in output) {
      const block = (output as { contextBlock?: unknown }).contextBlock;
      if (typeof block === 'string' && block.length > 0) return block;
    }
  }
  return '';
}

/**
 * tool 节点：调用外部 HTTP 接口。
 *
 * 工具配置从数据库读（Tool 表），而不是写在图定义里：
 *   1. 配置（URL / 请求头 / 鉴权引用）与图定义分离，改配置不用发新版本；
 *   2. 鉴权凭据可以引用 ProviderCredential，不落进图定义的 JSONB；
 *   3. 工具可以在多个 Agent 间复用。
 */
async function executeToolNode(
  node: GraphNode,
  variables: RunVariables,
  context: ExecutorContext,
): Promise<NodeExecution> {
  const toolId = typeof node.config?.toolId === 'string' ? node.config.toolId : undefined;
  if (!toolId) {
    return { ok: false, error: `${node.id} 缺少 config.toolId` };
  }

  // 读工具配置：必须在租户上下文里（Tool 表有 RLS）
  const tool = await withTenant(context.tenantId, async (tx) =>
    tx.tool.findFirst({
      where: { id: toolId, tenantId: context.tenantId },
      select: {
        id: true,
        name: true,
        kind: true,
        config: true,
        timeoutMs: true,
        isActive: true,
      },
    }),
  );

  if (!tool) {
    return { ok: false, error: `${node.id}：工具 ${toolId} 不存在或不可用` };
  }
  if (!tool.isActive) {
    return { ok: false, error: `${node.id}：工具「${tool.name}」已停用` };
  }
  if (tool.kind !== 'HTTP') {
    return {
      ok: false,
      error: `${node.id}：工具「${tool.name}」的类型为 ${tool.kind}，当前只支持 HTTP`,
    };
  }

  const config = (tool.config ?? {}) as {
    url?: string;
    method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    headers?: Record<string, string>;
    bodyTemplate?: string;
    allowedHosts?: string[];
  };

  if (!config.url) {
    return { ok: false, error: `${node.id}：工具「${tool.name}」缺少 config.url` };
  }

  // 参数：节点配置里的 args 模板 + 上游输出
  const args =
    node.config?.args && typeof node.config.args === 'object'
      ? (node.config.args as Record<string, unknown>)
      : {};

  const result = await executeHttpTool(
    {
      url: config.url,
      ...(config.method ? { method: config.method } : {}),
      ...(config.headers ? { headers: config.headers } : {}),
      ...(config.bodyTemplate ? { bodyTemplate: config.bodyTemplate } : {}),
      timeoutMs: tool.timeoutMs,
    },
    {
      args,
      context: { input: variables.input, steps: variables.steps, vars: variables.vars },
    },
    {
      // 工具的白名单来自它自己的配置：租户可以把工具限定到特定域
      ...(config.allowedHosts ? { allowedHosts: config.allowedHosts } : {}),
    },
  );

  if (!result.ok) {
    // 工具失败不抛错：让 Agent 知道「这个工具不可用」并决定下一步
    // （换工具 / 用已有信息回答 / 告知用户）
    return {
      ok: true,
      output: {
        tool: tool.name,
        error: result.error ?? '工具调用失败',
        status: result.status,
        body: result.body,
        finalUrl: result.finalUrl,
      },
    };
  }

  return {
    ok: true,
    output: {
      tool: tool.name,
      status: result.status,
      body: result.body,
      finalUrl: result.finalUrl,
      // 记录经过校验的 IP：事后审计「这个工具访问了哪些地址」的关键线索
      resolvedIps: result.resolvedIps,
      latencyMs: result.latencyMs,
    },
  };
}

/** transform 节点：纯数据变换，不调外部服务 */
function executeTransform(node: GraphNode, variables: RunVariables): NodeExecution {
  const operation = typeof node.config?.operation === 'string' ? node.config.operation : undefined;

  switch (operation) {
    case 'set': {
      // 写入自定义变量：config.set = { key: 'expr' }
      const assignments = node.config?.set;
      if (!assignments || typeof assignments !== 'object') {
        return { ok: false, error: `${node.id} 的 transform.set 必须是对象` };
      }
      const written: Record<string, unknown> = {};
      for (const [key, expression] of Object.entries(assignments as Record<string, unknown>)) {
        if (typeof expression !== 'string') {
          written[key] = expression;
          continue;
        }
        // 用表达式求值，让 set 也能引用 steps.*
        try {
          written[key] = evaluateExpression(
            expression,
            variables as unknown as Record<string, unknown>,
          );
        } catch (error) {
          return {
            ok: false,
            error: `${node.id} 设置变量 ${key} 失败：${error instanceof Error ? error.message : String(error)}`,
          };
        }
      }
      Object.assign(variables.vars, written);
      return { ok: true, output: { vars: written } };
    }

    case 'pick': {
      // 从上游输出里取字段：config.from = 'steps.plan', config.path = 'text'
      const from = typeof node.config?.from === 'string' ? node.config.from : undefined;
      const path = typeof node.config?.path === 'string' ? node.config.path : undefined;
      if (!from) return { ok: false, error: `${node.id} 缺少 config.from` };

      const value = resolvePath(from, variables);
      const picked = path ? resolvePath(path, value as Record<string, unknown>) : value;
      return { ok: true, output: picked };
    }

    default:
      return {
        ok: false,
        error: `${node.id}：不支持的 transform.operation "${String(operation)}"。支持：set / pick`,
      };
  }
}

function resolvePath(path: string, scope: unknown): unknown {
  const segments = path.split('.').filter(Boolean);
  let current: unknown = scope;
  for (const segment of segments) {
    if (current === null || current === undefined || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** 从变量里提取查询文本 */
function extractQuery(variables: RunVariables): string | null {
  // 1. 原始输入里的 query 字段
  if (variables.input && typeof variables.input === 'object' && 'query' in variables.input) {
    const query = (variables.input as { query?: unknown }).query;
    if (typeof query === 'string' && query.trim().length > 0) return query.trim();
  }
  // 2. input 本身就是字符串
  if (typeof variables.input === 'string' && variables.input.trim().length > 0) {
    return variables.input.trim();
  }
  // 3. 上一个 LLM 节点的 text 输出（多跳检索场景）
  const entries = Object.entries(variables.steps).reverse();
  for (const [, output] of entries) {
    if (output && typeof output === 'object') {
      const text = (output as { text?: unknown }).text;
      if (typeof text === 'string' && text.trim().length > 0) return text.trim();
    }
  }
  return null;
}

function stringifyForPrompt(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

export async function agentRunProcessor(job: Job<AgentRunJob>): Promise<void> {
  const { runId, tenantId } = job.data;
  const log = logger.child({ jobId: job.id, runId, tenantId });

  log.info('agent-run 开始');

  const started = Date.now();

  const run = await withTenant(tenantId, async (tx) => {
    /**
     * ⚠️ **只能认领 QUEUED，或"已被遗弃的 RUNNING"（P1-4 + 第十五轮 P1）。**
     *
     * ── 为什么不能无条件认领 ──
     *
     *   早期无条件 `update({ data: { status: 'RUNNING' } })`：
     *   审批被拒绝的 run 已是 FAILED，但队列里仍可能有一个残留 job
     *   （或重投的 stalled job）→ Worker 把它改回 RUNNING 并继续执行。
     *   结果：一个"已拒绝"的运行实际跑完了，甚至覆盖掉 FAILED 状态与终态 Webhook。
     *
     * ── 但只认 QUEUED 又走向另一个极端（第十五轮 P1）──
     *
     *   `agent-run` 的 attempts 是 1，可 **stalled 重投与 attempts 无关**：
     *   worker 进程崩溃 / 被 OOM / 部署滚动重启时，BullMQ 的锁过期后
     *   会把**同一个 job 重新投递**。
     *
     *   而这时 run 状态是 **RUNNING** —— 正是上一个 worker 在崩溃前写的。
     *   只认 QUEUED 的话更新命中 0 行 → 直接跳过 → **这个 run 永远停在 RUNNING**。
     *   前端一直转圈，没有任何机制会再碰它，计费的预扣也一直挂着。
     *
     * ── 判据：RUNNING 只允许"确实已被遗弃"的认领 ──
     *
     *   不能用「RUNNING 一律可认领」：那等于退回到 P1-4 之前的行为，
     *   两个 worker 并行执行同一个 run（重复计费、重复副作用）。
     *
     *   用 `startedAt` 做**遗弃判定**：真正在跑的 job 会持续续期 BullMQ 锁，
     *   所以"startedAt 很早"只可能是崩溃遗留。
     *
     * ⚠️ **阈值必须基于真实锁租期，不能拍脑袋（复审 P1）。**
     *
     *   第一版写死 10 分钟，而 `agent-run` 的 lockDuration 实际是 120 秒。
     *   BullMQ 在锁过期 + 一次 stalled 检测后就会重投 —— 大约 2~3 分钟，
     *   此时 run 的 startedAt 才过了 3 分钟，**没超过 10 分钟阈值**
     *   → 认领失败 → 重投白跑 → **run 永久停在 RUNNING**。
     *
     *   讽刺的是：这个本该修「重投无法接管」的补丁，自己又造了一条卡死路径。
     *
     * ── 时间判据为什么**永远**修不对（第五次复审）──
     *
     *   到这里才看清根因不是"阈值取多少"，而是**用时间猜锁状态本身就不可靠**：
     *
     *     BullMQ 的锁在 processor 开始执行**之前**就已持有；
     *     `startedAt` 是 processor 里第一次写库时才写入的。
     *     两者之间隔着队列调度 + 连接获取 + 事务开启 ——
     *     慢库 / 连接池紧张时能差出几百毫秒甚至数秒。
     *
     *   于是「锁已过期并触发重投」的时刻，可能**早于**
     *   「startedAt + lockDuration」到达阈值。真实 Redis + BullMQ 的缩时实验
     *   确认了这一点：缩到秒级后，按 startedAt 算出的接管时刻始终落后于重投。
     *
     *   无论把阈值调成 10 分钟、4 分钟、3 分钟还是 120 秒，都是在猜同一个
     *   拿不到的量。加余量会挡掉合法重投，减余量会误抢活着的 job —— 无解。
     *
     * ── 正解：按 owner 标记认领 ──
     *
     *   BullMQ 重投同一个 job 时 **`job.id` 保持不变**。
     *   所以"这是不是同一次逻辑执行的重新投递"可以直接比字符串：
     *
     *     · `claimedByJobId === job.id`   → 本 job 持有（崩溃后的重投）→ 可接管
     *     · `claimedByJobId === null`     → 从未被认领（或上次正常结束后清空）→ 可接管
     *     · `claimedByJobId === 其他 id`  → 另一个 job 正在跑 → **不可接管**
     *
     *   "上一个持有者是否还活着"由 BullMQ 自己判定 —— 它才是锁的主人，
     *   它决定什么时候重投。我们只需要知道"重投的是不是我"。
     *
     * ── 另一个必须同时解决的错位：旧任务抢到 QUEUED ──
     *
     *   审批通过会把 run 置回 QUEUED 并投递**新的** resume job。
     *   若此时一个**旧的**入口 job（崩溃后重投）也到了，它看到 QUEUED 就认领，
     *   然后因为 `job.data.resumeFromNodeId` 不存在而**从入口重跑整个图** ——
     *   合法续跑被跳过，且前面已完成的节点被重复执行、重复计费。
     *
     *   修复：把"续跑意图"也落到 run 上（`output.resume.nextNodeId` 在挂起时已写），
     *   认领后**以 run 上的续跑快照为准**，而不是看 job 里有没有自带字段。
     *   见下方 resumeMode 的推导。
     */
    const claimed = await tx.run.updateMany({
      where: {
        id: runId,
        tenantId,
        /**
         * 状态必须是"可开始执行"的两种之一。
         * FAILED / SUCCEEDED / AWAITING_APPROVAL 一律不认领 ——
         * 那些是已经有结论的状态，重投不能覆盖它们。
         */
        status: { in: ['QUEUED', 'RUNNING'] },
        /**
         * owner 判据：null（从未认领）或本 job 自己（崩溃后的重投）。
         * 注意 `claimedByJobId` 是 nullable，Prisma 的 OR 里要显式写 null。
         */
        OR: [{ claimedByJobId: null }, { claimedByJobId: job.id ?? '' }],
      },
      data: {
        status: 'RUNNING',
        startedAt: new Date(),
        /** 记下 owner —— 重投时 job.id 不变，据此认出"是我自己的上一次执行" */
        claimedByJobId: job.id ?? null,
      },
    });

    if (claimed.count !== 1) {
      const current = await tx.run.findFirst({
        where: { id: runId, tenantId },
        select: { status: true, claimedByJobId: true },
      });
      log.warn(
        {
          status: current?.status,
          claimedByJobId: current?.claimedByJobId,
          myJobId: job.id,
          staleThresholdMs: AGENT_RUN_STALE_AFTER_MS,
        },
        '运行不可认领（状态已终结，或已由另一个 job 持有），跳过执行',
      );
      return null;
    }

    return tx.run.findFirst({
      where: { id: runId, tenantId },
      select: {
        id: true,
        projectId: true,
        input: true,
        output: true,
        agentVersionId: true,
        agentVersion: { select: { graph: true, config: true, systemPrompt: true } },
      },
    });
  });

  if (!run) {
    log.warn('run 不存在或不属于该租户，跳过');
    return;
  }

  if (!run.agentVersion) {
    await failRun(tenantId, runId, 'RUN_NOT_PUBLISHED', '该 Agent 没有可执行的已发布版本');
    return;
  }

  const graph = run.agentVersion.graph as unknown as GraphDefinition;
  const config = (run.agentVersion.config ?? {}) as { maxSteps?: number };
  const maxSteps = typeof config.maxSteps === 'number' ? config.maxSteps : DEFAULT_MAX_STEPS;

  const executor = createNodeExecutor({
    tenantId,
    runId,
    projectId: run.projectId,
    systemPrompt: run.agentVersion.systemPrompt,
  });

  // run_steps 的记录与引擎执行解耦：引擎只返回步骤列表，
  // 这里统一落库（避免每个节点执行器都要关心 DB 结构）。
  // 恢复模式：**以 run 上的快照为准，不看 job 自带字段**。
  // 快照存在 run.output.resume 里（挂起时写入），必须读回才能还原表达式作用域。
  //
  // ⚠️ **不能只判 `job.data.resumeFromNodeId`（第五次复审）。**
  //
  //   审批通过会把 run 置回 QUEUED 并投递一个**新的** resume job。
  //   若此时一个**旧的**入口 job（崩溃后的重投）也到了队列：
  //
  //     旧 job 看到 QUEUED → 认领成功（旧版判据）
  //     但它 `job.data.resumeFromNodeId === undefined`
  //     → resumeMode = false → **从入口重跑整个图**
  //
  //   后果：合法续跑被跳过；前面已完成的节点重复执行、**重复计费**；
  //   如果图里有副作用节点（HTTP 工具、发信），副作用再来一遍。
  //
  //   修复：`resume` 意图已经落在 run 上（挂起时写 `output.resume`），
  //   所以以它为准。job 字段只作为"续跑起点"的**提示**，
  //   真正用哪个节点由快照决定（下方 fromNodeId 的取值）。
  const resumeSnapshot = readResumeSnapshot(run.output);
  const resumeMode = resumeSnapshot !== null || job.data.resumeFromNodeId !== undefined;

  if (resumeMode && !resumeSnapshot) {
    await failRun(
      tenantId,
      runId,
      'RESUME_SNAPSHOT_MISSING',
      '找不到挂起时的执行快照，无法恢复。请重新发起运行。',
    );
    return;
  }

  /**
   * ⚠️ **认领之后的整段执行必须有兜底（P1-3）。**
   *
   *   第 596 行的条件 updateMany 把 run 从 QUEUED 改成 RUNNING 并提交。
   *   从那一刻起，这个 run 就"属于本 worker"了 —— 如果后续任何一步抛异常
   *   又没有 catch，run 会**永远停在 RUNNING**：
   *
   *     - 前端一直显示"运行中"，轮询永不停止
   *     - 用户的用量/账单里看不到这次运行的结果，但它已消耗了 token
   *     - 没有任何机制会再碰它（QUEUED 才会被重新入队）
   *     - 运维只能手工改库
   *
   *   BullMQ 的 failed 事件只记录 job 失败，不会回写业务表。
   *
   *   所以这里把 `executeGraph` 及其后的落库整体包起来：
   *   任何未预期异常 → `failRun` 落一个明确的终态与错误码。
   *   `failRun` 内部自己也吞异常（见文件末尾），保证兜底本身不会二次抛出。
   */
  let result: Awaited<ReturnType<typeof executeGraph>>;
  try {
    result = await executeGraph(
      graph,
      run.input,
      async (node, variables) => {
        const execution = await executor(node, variables);
        // 每个节点执行后立刻写一条 run_step：即使后面崩溃，已执行的步骤也在库里
        await persistStep(tenantId, runId, run.projectId, node, execution);
        return execution;
      },
      {
        maxSteps,
        /**
         * ⚠️ **续跑起点优先取快照里的 `nextNodeId`，job 字段只作兜底（第五次复审）。**
         *
         *   审批挂起时会写 `output.resume = { fromNodeId, nextNodeId, steps, vars, input }`，
         *   其中 `nextNodeId` 是"审批节点之后的那个节点"—— 那才是真正的续跑起点。
         *
         *   旧版只读 `job.data.resumeFromNodeId`：
         *     · 正常 resume job 里确实带了它，能跑对
         *     · 但崩溃重投的**入口 job** 没有这个字段 → 即便 resumeMode 为真，
         *       这里也不传 resume → `executeGraph` 从入口节点重新开始
         *       把已完成的节点再跑一遍（重复计费 + 重复副作用）
         *
         *   现在以 run 上的快照为准：任何拿到这个 run 的执行者
         *   （无论 job 从哪来）都会从正确的节点继续。
         */
        ...(resumeMode && resumeSnapshot
          ? {
              resume: {
                fromNodeId: resumeSnapshot.nextNodeId ?? job.data.resumeFromNodeId ?? '',
                steps: resumeSnapshot.steps,
                vars: resumeSnapshot.vars,
                input: resumeSnapshot.input,
              },
            }
          : {}),
      },
    );
  } catch (error) {
    log.error({ err: error, runId }, '执行图时抛出未预期异常，标记运行失败');
    await failRun(
      tenantId,
      runId,
      'EXECUTION_CRASHED',
      error instanceof Error ? error.message : String(error),
    );
    return;
  }

  /**
   * 落库阶段同样需要兜底：`executeGraph` 成功但写终态失败时，
   * run 仍停在 RUNNING（因为认领那一步已提交）。
   */
  let pending: PendingDeliveryIds;
  let totals: { inputTokens: number; outputTokens: number; costUsd: number };
  try {
    ({ pending, totals } = await withTenant(tenantId, async (tx) => {
      // 从已落库的步骤汇总，审批前后的调用都计入整次运行。
      const { _sum } = await tx.runStep.aggregate({
        where: { tenantId, runId },
        _sum: { inputTokens: true, outputTokens: true, costUsd: true },
      });
      const totals = {
        inputTokens: _sum.inputTokens ?? 0,
        outputTokens: _sum.outputTokens ?? 0,
        costUsd: Number(_sum.costUsd ?? 0),
      };
      await tx.run.update({
        where: { id: runId },
        data: {
          status:
            result.status === 'succeeded'
              ? 'SUCCEEDED'
              : result.status === 'awaiting_approval'
                ? 'AWAITING_APPROVAL'
                : 'FAILED',
          ...(result.errorCode ? { errorCode: result.errorCode } : {}),
          ...(result.errorMessage ? { errorMessage: result.errorMessage.slice(0, 1000) } : {}),
          inputTokens: totals.inputTokens,
          outputTokens: totals.outputTokens,
          costUsd: totals.costUsd,
          latencyMs: Date.now() - started,
          endedAt: new Date(),
          /**
           * 释放 owner：本次 job 已跑完（无论成功 / 挂起 / 失败）。
           *
           * ⚠️ **挂起（AWAITING_APPROVAL）也必须释放。**
           *   否则审批通过后投递的 resume job 会发现 `claimedByJobId`
           *   是上一个 job 的 id → 认领失败 → run 卡在 QUEUED。
           *   这正是"审批后无法续跑"最容易复发的形态。
           */
          claimedByJobId: null,
          output: {
            finalSteps: result.steps.map((s) => s.nodeId),
            vars: result.variables.vars,
            // 挂起时保存**完整快照**：恢复执行需要它还原表达式作用域。
            // 只保存 nextNodeId 不够——没有 steps 的话，
            // 恢复后所有 `steps.xxx` 引用都是 undefined，条件判断会全错。
            ...(result.status === 'awaiting_approval'
              ? {
                  resume: {
                    awaitingNodeId: result.awaitingNodeId ?? null,
                    nextNodeId: result.nextNodeId ?? null,
                    steps: result.variables.steps,
                    vars: result.variables.vars,
                    input: result.variables.input,
                  },
                }
              : {}),
          } as never,
        },
      });

      // 终态才广播事件（awaiting_approval 不是终态，审批后还会继续）
      if (result.status === 'awaiting_approval')
        return { pending: EMPTY_PENDING_DELIVERIES, totals };

      const event = result.status === 'succeeded' ? 'run.succeeded' : 'run.failed';
      const broadcast = await broadcastEvent(tx, tenantId, {
        event,
        occurredAt: new Date().toISOString(),
        idempotencyKey: `run:${runId}:${event}`,
        data: {
          runId,
          agentVersionId: run.agentVersionId,
          status: result.status,
          inputTokens: totals.inputTokens,
          outputTokens: totals.outputTokens,
          costUsd: totals.costUsd,
          latencyMs: Date.now() - started,
          ...(result.errorMessage ? { error: result.errorMessage } : {}),
        },
      });
      return { pending: broadcast.pending, totals };
    }));
  } catch (error) {
    /**
     * 落库失败：run 可能仍是 RUNNING（认领已提交、终态没写进去）。
     * 尽力把它标成 FAILED。
     *
     * ⚠️ `failRun` 现在**带重试且最终会抛出** `RunPersistError`（第十二轮 P1-4）：
     *   如果连 FAILED 都写不进去（数据库持续不可用），
     *   让 job 进 failed 集合比留一行日志更有用 —— 至少有人能看到并重跑。
     */
    log.error({ err: error, runId }, '写运行终态时失败，尝试标记为失败');
    await failRun(
      tenantId,
      runId,
      'PERSIST_FAILED',
      error instanceof Error ? error.message : String(error),
    );
    return;
  }

  /**
   * 把待投递任务入队。
   *
   * ⚠️ `pending` 只能消费、不能读 id（见 `PendingDeliveryIds`），
   *   所以"忘了入队"在编译期就不可能 —— 早期这处在审批路径上漏过，
   *   导致 delivery 永远停在 PENDING 而库里看起来"已发送"。
   *
   * 单条失败不中断整个批次（`enqueueAll` 内部已隔离），
   * 失败项统一记录：delivery 行已写入（在业务事务内），
   * 但没有队列任务就不会被投递 —— 表现为「Webhook 静默不触发」。
   * 不抛出：run 本身已成功，不能因为通知失败把运行标记为失败。
   */
  const enqueueResult = await pending.enqueueAll((deliveryId) =>
    getQueue(QUEUE_NAMES.WEBHOOK_DELIVER).add(
      'deliver',
      { deliveryId, tenantId },
      { jobId: `wh_${deliveryId}` },
    ),
  );

  for (const item of enqueueResult.failed) {
    log.error(
      {
        err: item.error instanceof Error ? item.error.message : String(item.error),
        deliveryId: item.deliveryId,
        tenantId,
      },
      'Webhook 投递任务入队失败（delivery 已记录，需人工补投）',
    );
  }

  log.info(
    { status: result.status, steps: result.steps.length, costUsd: totals.costUsd },
    'agent-run 结束',
  );
}

// ---------------------------------------------------------------------------
// 恢复快照
// ---------------------------------------------------------------------------

interface ResumeSnapshot {
  steps: Record<string, unknown>;
  vars: Record<string, unknown>;
  input: unknown;
  /**
   * 审批节点之后的那个节点（真正的续跑起点）。
   *
   * ⚠️ 必须从快照里读，而不是只信 `job.data.resumeFromNodeId`：
   *   崩溃重投的**入口 job** 不带那个字段，只信它会导致从入口重跑整个图。
   */
  nextNodeId?: string;
}

/**
 * 从 run.output 读取恢复快照。
 *
 * 为什么用 output 字段而不是新建表：
 *   快照只在「挂起 → 恢复」之间有效，属于运行状态而非业务数据。
 *   放进 output 里避免了为新状态加一张表与一次迁移。
 *   缺点是不便于查询——但我们不需要按快照内容查询。
 *
 * 格式校验必须严格：output 是 JSONB，可能是任何形状（历史版本、手工修改）。
 * 结构不对就当作「没有快照」，让调用方失败而不是带着残缺状态继续跑。
 */
function readResumeSnapshot(output: unknown): ResumeSnapshot | null {
  if (!output || typeof output !== 'object') return null;

  const resume = (output as { resume?: unknown }).resume;
  if (!resume || typeof resume !== 'object') return null;

  const candidate = resume as {
    steps?: unknown;
    vars?: unknown;
    input?: unknown;
    nextNodeId?: unknown;
  };

  if (!candidate.steps || typeof candidate.steps !== 'object') return null;

  return {
    steps: candidate.steps as Record<string, unknown>,
    vars: (candidate.vars && typeof candidate.vars === 'object' ? candidate.vars : {}) as Record<
      string,
      unknown
    >,
    input: candidate.input,
    // 只有 string 才算有效；null / 缺失都表示"审批即终点，无需续跑"
    ...(typeof candidate.nextNodeId === 'string' && candidate.nextNodeId.length > 0
      ? { nextNodeId: candidate.nextNodeId }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// 落库与汇总
// ---------------------------------------------------------------------------

type StepUsage = NonNullable<NodeExecution['usage']>;

/**
 * 把一步的模型用量落成 usage_events（与 step 同事务）。
 *
 * 拆出来是为了让 `persistStep` 的事务回调保持扁平：
 *   LLM token 两条 + embedding 一条，三种计价口径各自独立。
 */
async function recordStepUsageEvents(
  tx: TenantTx,
  params: {
    tenantId: string;
    projectId: string;
    runId: string;
    stepId: string;
    usage: StepUsage;
  },
): Promise<void> {
  const { tenantId, projectId, runId, stepId, usage } = params;

  // 步骤与用量同事务写入。循环和审批续跑中的每次实际模型调用都有自己的步骤 ID。
  const inputCostUsd = usage.inputCostUsd ?? (usage.outputTokens === 0 ? usage.costUsd : 0);
  const quantities = [
    { kind: 'LLM_INPUT_TOKENS', quantity: usage.inputTokens, costUsd: inputCostUsd },
    {
      kind: 'LLM_OUTPUT_TOKENS',
      quantity: usage.outputTokens,
      costUsd: roundUsd(usage.costUsd - inputCostUsd),
    },
  ] as const;
  for (const { kind, quantity, costUsd } of quantities) {
    if (quantity === 0) continue;
    await recordUsageEvent(
      tx,
      {
        tenantId,
        projectId,
        runId,
        kind,
        quantity,
        provider: usage.provider,
        model: usage.model,
        credentialSource: usage.credentialSource ?? 'PLATFORM',
        occurredAt: usage.occurredAt ?? new Date(),
        idempotencyKey: `run-step:${stepId}:${kind}`,
      },
      { unitCostUsd: costUsd / quantity, costUsd, priced: usage.priced ?? false },
    );
  }

  /**
   * 检索节点的查询 embedding 用量（第十三轮 P2-2）。
   *
   * ⚠️ 早期完全没有这条 —— `retrieve` 节点花掉的 embedding 成本
   *   在看板、账单、配额里**全都看不见**。
   *   与 chat 侧（`run:<id>:embedding`）同样是"单独一条事件"，
   *   因为它的计价单位与 LLM token 不同。
   *
   * 幂等键按 step 维度：同一步骤重试不会重复计费。
   */
  if (usage.embedding && usage.embedding.tokens > 0) {
    const { tokens, costUsd, model, priced } = usage.embedding;
    await recordUsageEvent(
      tx,
      {
        tenantId,
        projectId,
        runId,
        kind: 'EMBEDDING_TOKENS',
        quantity: tokens,
        provider: usage.provider,
        model,
        credentialSource: usage.credentialSource ?? 'PLATFORM',
        occurredAt: usage.occurredAt ?? new Date(),
        idempotencyKey: `run-step:${stepId}:embedding`,
      },
      {
        unitCostUsd: tokens > 0 ? costUsd / tokens : 0,
        costUsd,
        priced,
      },
    );
  }
}

async function persistStep(
  tenantId: string,
  runId: string,
  projectId: string,
  node: GraphNode,
  execution: NodeExecution,
): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const { usage } = execution;
    const step = await tx.runStep.create({
      data: {
        tenantId,
        runId,
        nodeId: node.id,
        kind: mapStepKind(node.type),
        status: execution.ok ? (execution.awaitingApproval ? 'PENDING' : 'SUCCEEDED') : 'FAILED',
        attempt: 1,
        input: { config: node.config ?? {} } as never,
        output: (execution.output ?? null) as never,
        ...(usage
          ? {
              provider: usage.provider,
              model: usage.model,
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              costUsd: usage.costUsd,
            }
          : {}),
        ...(execution.error ? { errorMessage: execution.error.slice(0, 1000) } : {}),
        startedAt: new Date(),
        endedAt: new Date(),
      },
      select: { id: true },
    });
    if (!usage) return;
    await recordStepUsageEvents(tx, { tenantId, projectId, runId, stepId: step.id, usage });
  });
}

function mapStepKind(
  type: GraphNode['type'],
): 'LLM' | 'TOOL' | 'RETRIEVE' | 'CONDITION' | 'LOOP' | 'APPROVAL' | 'TRANSFORM' {
  switch (type) {
    case 'llm':
      return 'LLM';
    case 'tool':
      return 'TOOL';
    case 'retrieve':
      return 'RETRIEVE';
    case 'condition':
      return 'CONDITION';
    case 'loop':
      return 'LOOP';
    case 'approval':
      return 'APPROVAL';
    case 'transform':
      return 'TRANSFORM';
  }
}

/**
 * 清理「孤儿运行」：job 已最终失败，但 run 还停在 RUNNING。
 *
 * ── 为什么需要这个（第十三轮 P1-5）──
 *
 *   `failRun` 的 4 次重试（约 3.5s）只覆盖**瞬时**中断。
 *   如果数据库不可用超过这个窗口，`failRun` 抛 `RunPersistError`，
 *   BullMQ 把 job 记为 failed —— 但 **run 状态没被改过，仍是 RUNNING**。
 *
 *   而 `agent-run` 的队列配置是 `attempts: 1`（不自动重试），
 *   所以不会有"下一次 job 来救它"：
 *     - 前端一直显示"运行中"并反复轮询
 *     - 已消耗的 token 计入了费用，但这次运行永远不会结束
 *     - 没有任何机制会再碰它
 *
 * ── 为什么放在 worker 的 failed 事件里 ──
 *
 *   那是**唯一还能知道 runId 的地方**：job.data 里有 runId/tenantId，
 *   而 job 失败后会留在 failed 集合里，事件回调仍然收到它。
 *   比"定期扫描 RUNNING 超时"更精确 —— 不需要猜超时阈值。
 *
 * ── 设计取舍 ──
 *
 *   这里**只尝试一次**，失败就记 error 日志（含 runId）。
 *   不在这里做长重试：failed 回调是同步的、且队列可能整体不可用；
 *   已经有 `RunPersistError` 的日志与 job failed 记录作为线索，
 *   再叠一层重试只会延长 worker 关停时间。
 *
 *   真正的兜底是**运维可见**：日志里带 runId，可直接据此补一条 FAILED。
 */
export async function reapOrphanedRun(params: {
  runId: string;
  tenantId: string;
  reason: string;
}): Promise<void> {
  try {
    await withTenant(params.tenantId, async (tx) => {
      /**
       * 条件更新：只在**仍为 RUNNING** 时改。
       *
       * 用 updateMany + 条件而不是 update：
       *   - 若 run 已被别处结束（审批拒绝、用户取消），不该覆盖它的终态
       *   - 若 run 已是 FAILED，重复清理是幂等的
       */
      const updated = await tx.run.updateMany({
        where: { id: params.runId, tenantId: params.tenantId, status: 'RUNNING' },
        data: {
          status: 'FAILED',
          errorCode: 'WORKER_LOST',
          errorMessage: params.reason.slice(0, 1000),
          endedAt: new Date(),
          /**
           * 清空 owner：run 已终结，不该继续占着认领位。
           * 若不清，后续若有人把状态改回 QUEUED（人工介入），
           * 这个残留 id 会让新 job 认领失败。
           */
          claimedByJobId: null,
        },
      });

      if (updated.count === 1) {
        logger.warn(
          { runId: params.runId, tenantId: params.tenantId },
          '已将孤儿运行标记为 FAILED（job 最终失败但状态仍是 RUNNING）',
        );
      }
    });
  } catch (error) {
    /**
     * 清理也失败 —— 此时确实只能靠人工。
     * 日志必须带齐 runId/tenantId，否则无从补救。
     */
    logger.error(
      {
        err: error instanceof Error ? error.message : String(error),
        runId: params.runId,
        tenantId: params.tenantId,
      },
      '清理孤儿运行失败：该 run 仍停在 RUNNING，需人工改为 FAILED',
    );
  }
}

/**
 * 把 run 标成 FAILED。
 *
 * ⚠️ **这个函数本身必须能扛住数据库瞬时中断（第十二轮 P1-4）。**
 *
 *   它被用作"执行出任何异常时的兜底"。但如果兜底自己也失败，
 *   run 就会**永久停在 RUNNING** —— 而最需要兜底的场景
 *   （连接池耗尽、PG 重启、网络抖动）恰恰是它最容易失败的时候。
 *
 *   早期只 `.catch()` 打了一条日志就完事：
 *     数据库断 3 秒 → failRun 抛错 → 只留日志 → run 卡在 RUNNING
 *     → 前端一直转圈、UI 显示"运行中"、没有任何重试机制会再碰它
 *
 *   现在的做法：
 *     1. 最多尝试 4 次，指数退避（0.5s / 1s / 2s）
 *     2. 每次重新建事务（withTenant 每次独立取连接，
 *        所以连接池恢复后后续尝试就能成功）
 *     3. 全部失败时抛出一个**专门的错误**，让 BullMQ 把这次 job 记为 failed
 *        —— 至少运维能在队列面板看到"有 job 需要人工介入"，
 *        而不是只剩一行容易被忽略的日志
 *
 *   为什么可以抛：调用方（`agentRunProcessor`）此时已经在异常处理路径上，
 *   run 状态本来就无法写入；让 job 失败能让队列保留记录与重试信息。
 */
async function failRun(
  tenantId: string,
  runId: string,
  code: string,
  message: string,
): Promise<void> {
  const MAX_ATTEMPTS = 4;
  let lastError: unknown;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    try {
      await withTenant(tenantId, async (tx) => {
        await tx.run.update({
          where: { id: runId },
          data: {
            status: 'FAILED',
            errorCode: code,
            errorMessage: message.slice(0, 1000),
            endedAt: new Date(),
            /** 终结即释放 owner（见 reapOrphanedRun 的说明） */
            claimedByJobId: null,
          },
        });
      });
      return; // 成功
    } catch (error) {
      lastError = error;
      // 最后一次尝试失败就没必要再等
      if (attempt < MAX_ATTEMPTS - 1) {
        const delay = 500 * 2 ** attempt; // 0.5s / 1s / 2s
        logger.warn(
          {
            err: error instanceof Error ? error.message : String(error),
            runId,
            attempt: attempt + 1,
            nextDelayMs: delay,
          },
          '标记 run 失败时出错，将重试',
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  logger.error(
    {
      err: lastError instanceof Error ? lastError.message : String(lastError),
      runId,
      tenantId,
      code,
      attempts: MAX_ATTEMPTS,
    },
    `标记运行失败状态重试 ${MAX_ATTEMPTS} 次仍失败：该 run 可能停在 RUNNING，需人工介入`,
  );

  /**
   * 抛出让 BullMQ 记录 job 失败。
   *
   * 不吞掉是有意的：一行日志在生产环境里极易被忽略，
   * 而 job 失败会进入 failed 集合 —— 有面板、有告警、可重跑。
   */
  throw new RunPersistError(runId, code, lastError);
}

/**
 * 运行终态写入失败。
 *
 * 单独一个类而不是普通 Error：便于在日志/告警里按类型区分
 * 「业务执行失败」与「连状态都写不进去」—— 后者是运维问题。
 */
export class RunPersistError extends Error {
  constructor(
    readonly runId: string,
    readonly originalCode: string,
    /** 最后一次写入失败的原因（不叫 cause：那会覆盖 Error.cause 的类型） */
    readonly reason: unknown,
  ) {
    super(
      `无法把运行 ${runId} 标记为 ${originalCode}：` +
        `${reason instanceof Error ? reason.message : String(reason)}。` +
        '该运行可能停留在 RUNNING 状态。',
    );
    this.name = 'RunPersistError';
  }
}
