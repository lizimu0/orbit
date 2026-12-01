/**
 * Agent 图执行引擎（纯逻辑部分）。
 *
 * 与 `agent-run.ts` 的分工：
 *   - 本文件：图的遍历、变量作用域、节点调度、分支选择——**不碰数据库**
 *   - agent-run.ts：从 DB 读图定义、把每步结果写 run_steps、处理审批挂起
 *
 * 这样拆的好处：执行语义（尤其是循环保护与失败传播）可以用纯内存测试覆盖，
 * 而这些恰恰是最容易出边界 bug 的地方。
 */

import { ExpressionError, evaluateBoolean } from './expression.js';

export type NodeType =
  | 'llm'
  | 'tool'
  | 'retrieve'
  | 'condition'
  | 'loop'
  | 'approval'
  | 'transform';

export interface GraphNode {
  id: string;
  type: NodeType;
  /** 节点配置，结构由 type 决定 */
  config?: Record<string, unknown>;
}

export interface GraphEdge {
  from: string;
  to: string;
  /** 条件边的判定值：'true' | 'false'；省略表示无条件 */
  when?: string;
  /** 该边最多走几次，防死循环 */
  maxIterations?: number;
}

export interface GraphDefinition {
  entry: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

/** 图定义校验结果 */
export interface GraphValidation {
  valid: boolean;
  errors: string[];
  /** 解析后的节点索引（valid 时可用） */
  nodes: Map<string, GraphNode>;
}

/**
 * 校验图定义。
 *
 * 检查项（每一条都对应一种会「跑起来才发现」的真问题）：
 *   1. entry 节点存在
 *   2. 边两端的节点都存在（拼错 id 是最常见的配置错误）
 *   3. 节点 id 不重复（重复会让遍历行为不确定）
 *   4. 没有不可达节点（通常是配置残留，白占执行预算）
 *   5. 不支持的节点类型（明确报错而不是运行时才失败）
 */
const VALID_NODE_TYPES: NodeType[] = [
  'llm',
  'tool',
  'retrieve',
  'condition',
  'loop',
  'approval',
  'transform',
];

/** 收集节点：校验元素形态、id 唯一性、类型白名单 */
function collectNodes(rawNodes: unknown[], errors: string[], nodes: Map<string, GraphNode>): void {
  for (const raw of rawNodes) {
    if (!raw || typeof raw !== 'object') {
      errors.push('nodes 中存在非对象元素');
      continue;
    }
    const node = raw as GraphNode;
    if (typeof node.id !== 'string' || node.id.length === 0) {
      errors.push('存在没有 id 的节点');
      continue;
    }
    if (nodes.has(node.id)) {
      errors.push(`节点 id 重复：${node.id}`);
      continue;
    }
    if (!VALID_NODE_TYPES.includes(node.type)) {
      errors.push(`节点 ${node.id} 的类型 "${String(node.type)}" 不受支持`);
    }
    nodes.set(node.id, node);
  }
}

/** 校验边两端节点都存在（拼错 id 是最常见的配置错误） */
function collectEdgeErrors(
  rawEdges: unknown[],
  nodes: Map<string, GraphNode>,
  errors: string[],
): void {
  for (const raw of rawEdges) {
    if (!raw || typeof raw !== 'object') {
      errors.push('edges 中存在非对象元素');
      continue;
    }
    const edge = raw as GraphEdge;
    if (!nodes.has(edge.from)) {
      errors.push(`边 ${String(edge.from)}→${String(edge.to)} 的起点节点不存在`);
    }
    if (!nodes.has(edge.to)) {
      errors.push(`边 ${String(edge.from)}→${String(edge.to)} 的终点节点不存在`);
    }
  }
}

/** 可达性检查：从 entry 出发能到达哪些节点 */
function checkReachability(
  entry: string,
  edges: GraphEdge[],
  nodes: Map<string, GraphNode>,
  errors: string[],
): void {
  const reachable = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const current = queue.pop();
    if (!current || reachable.has(current)) continue;
    reachable.add(current);
    for (const edge of edges) {
      if (edge.from === current && !reachable.has(edge.to)) queue.push(edge.to);
    }
  }

  const unreachable = [...nodes.keys()].filter((id) => !reachable.has(id));
  if (unreachable.length > 0) {
    errors.push(`以下节点从 entry 不可达：${unreachable.join(', ')}`);
  }
}

export function validateGraph(graph: unknown): GraphValidation {
  const errors: string[] = [];
  const nodes = new Map<string, GraphNode>();

  if (!graph || typeof graph !== 'object') {
    return { valid: false, errors: ['图定义不是对象'], nodes };
  }

  const candidate = graph as Partial<GraphDefinition>;

  if (typeof candidate.entry !== 'string' || candidate.entry.length === 0) {
    errors.push('缺少 entry（入口节点 id）');
  }
  if (!Array.isArray(candidate.nodes) || candidate.nodes.length === 0) {
    errors.push('nodes 必须是非空数组');
    return { valid: false, errors, nodes };
  }
  if (!Array.isArray(candidate.edges)) {
    errors.push('edges 必须是数组');
  }

  collectNodes(candidate.nodes, errors, nodes);

  const edges = Array.isArray(candidate.edges) ? candidate.edges : [];
  collectEdgeErrors(edges, nodes, errors);

  if (typeof candidate.entry === 'string' && !nodes.has(candidate.entry)) {
    errors.push(`入口节点 "${candidate.entry}" 不存在`);
  }

  // 只有前面全部通过才做可达性检查：错误图的遍历结果没有意义，
  // 且会把「不可达」误报成一堆噪音（真实原因是 id 拼错等）。
  if (typeof candidate.entry === 'string' && nodes.has(candidate.entry) && errors.length === 0) {
    checkReachability(candidate.entry, edges, nodes, errors);
  }

  return { valid: errors.length === 0, errors, nodes };
}

// ---------------------------------------------------------------------------
// 执行上下文（变量作用域）
// ---------------------------------------------------------------------------

export interface RunVariables {
  /** 图的原始输入 */
  input: unknown;
  /** 各节点的输出，按节点 id 索引：steps.plan.text */
  steps: Record<string, unknown>;
  /** 自定义变量（transform 节点可写入） */
  vars: Record<string, unknown>;
}

export function createVariables(input: unknown): RunVariables {
  return { input, steps: {}, vars: {} };
}

// ---------------------------------------------------------------------------
// 节点执行结果
// ---------------------------------------------------------------------------

export interface NodeExecution {
  ok: boolean;
  output?: unknown;
  error?: string;
  /** condition 节点用：决定走哪条边 */
  branch?: 'true' | 'false';
  /** 需要人工审批：挂起 run */
  awaitingApproval?: boolean;
  /** 该节点是否消耗了模型调用（用于计费） */
  usage?: {
    inputTokens: number;
    outputTokens: number;
    provider: string;
    model: string;
    costUsd: number;
    inputCostUsd?: number;
    priced?: boolean;
    credentialSource?: 'PLATFORM' | 'BYO';
    occurredAt?: Date;
    /**
     * 检索节点的**查询 embedding** 用量（第十三轮 P2-2）。
     *
     * ⚠️ 早期完全没有：`retrieve` 节点调 `gateway.embed()` 拿向量，
     * 把 `usage` 与 `costUsd` 直接丢弃 —— 每次检索都在花钱，一分不记。
     *
     * 与 LLM token 分开字段而不是混进 inputTokens：
     *   - 两者计价单位不同（embedding 用 `embeddingPerMtok`）
     *   - `priced` 语义也不同（LLM 看 input/output 单价，
     *     embedding 只看 `embeddingPerMtok`）
     * 混在一起会让"配了对话价但没配嵌入价"的模型被误判为已定价。
     */
    embedding?: {
      tokens: number;
      costUsd: number;
      model: string;
      priced: boolean;
    };
  };
}

/** 节点执行器接口：由 agent-run.ts 注入（那里能访问 DB 与模型网关） */
export type NodeExecutor = (node: GraphNode, variables: RunVariables) => Promise<NodeExecution>;

export interface EngineOptions {
  /** 全局最大步数，防无限循环 */
  maxSteps?: number;
  /** 单个边链的循环上限（当边未声明 maxIterations 时的默认值） */
  defaultMaxIterations?: number;
  /**
   * 恢复执行：从挂起的审批节点之后继续。
   *
   * 必须提供快照（steps / vars / input），否则表达式作用域会是空的，
   * 后续节点的条件判断会全部失败。
   */
  resume?: {
    /** 从哪个节点开始执行（审批节点的出边目标） */
    fromNodeId: string;
    steps: Record<string, unknown>;
    vars: Record<string, unknown>;
    input: unknown;
  };
}

export interface EngineStep {
  nodeId: string;
  nodeType: NodeType;
  execution: NodeExecution;
}

export interface EngineResult {
  status: 'succeeded' | 'failed' | 'awaiting_approval';
  steps: EngineStep[];
  /** 失败时的错误码 */
  errorCode?: string;
  errorMessage?: string;
  /** 最终变量（便于排障与重放） */
  variables: RunVariables;
  /**
   * 挂起时：审批节点 id。
   *
   * 恢复执行时需要知道「从哪继续」——但注意，**不是从这个节点继续**，
   * 而是从它的出边目标继续（审批节点本身已经执行完成了）。
   * 所以同时给出 nextNodeId。
   */
  awaitingNodeId?: string;
  /** 挂起时：审批通过后应该执行的第一个节点（审批节点的出边目标） */
  nextNodeId?: string;
}

/**
 * 运行快照：挂起/恢复时用于保存与还原执行状态。
 *
 * 为什么需要快照而不是「从头重跑」：
 *   审批可能等待几小时，期间模型价格、上游状态都可能变。
 *   从头重跑会产生重复的模型调用（重复计费）且结果不可复现。
 *   保存 variables 与已执行步骤，恢复时接着跑即可。
 */
export interface RunSnapshot {
  /** 已执行过的节点 id 列表（用于恢复时避免重复执行副作用） */
  completedNodeIds: string[];
  /** 各节点输出（恢复后可作为表达式作用域） */
  steps: Record<string, unknown>;
  /** 自定义变量 */
  vars: Record<string, unknown>;
  /** 原始输入 */
  input: unknown;
}

const DEFAULT_MAX_STEPS = 20;
const DEFAULT_MAX_ITERATIONS = 3;

/**
 * 执行图。
 *
 * 遍历策略：**单活跃分支**的深度优先。
 *   为什么不做并行：并行会让状态机、成本归因、错误语义都复杂一个数量级，
 *   而 90% 的业务场景是线性的。需要并行时用「一个节点内部并发」，而不是图层面。
 */
export async function executeGraph(
  graph: GraphDefinition,
  input: unknown,
  executor: NodeExecutor,
  options: EngineOptions = {},
): Promise<EngineResult> {
  const validation = validateGraph(graph);
  if (!validation.valid) {
    return {
      status: 'failed',
      steps: [],
      errorCode: 'INVALID_GRAPH',
      errorMessage: validation.errors.join('; '),
      variables: createVariables(input),
    };
  }

  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  const defaultMaxIterations = options.defaultMaxIterations ?? DEFAULT_MAX_ITERATIONS;

  // 恢复模式：从快照还原变量，并从指定节点继续
  const resume = options.resume;
  const variables = resume
    ? {
        input: resume.input ?? input,
        steps: { ...resume.steps },
        vars: { ...resume.vars },
      }
    : createVariables(input);

  const steps: EngineStep[] = [];
  const edgeVisits = new Map<string, number>();

  // 恢复时：起始节点是「审批节点的出边目标」，而不是 entry
  let current: GraphNode | undefined = resume?.fromNodeId
    ? validation.nodes.get(resume.fromNodeId)
    : validation.nodes.get(graph.entry);

  if (resume?.fromNodeId && !current) {
    return {
      status: 'failed',
      steps,
      errorCode: 'RESUME_NODE_MISSING',
      errorMessage: `恢复起点节点 ${resume.fromNodeId} 在图中不存在（图定义可能已变更）`,
      variables,
    };
  }

  for (let stepIndex = 0; stepIndex < maxSteps && current; stepIndex += 1) {
    const node = current;
    let execution: NodeExecution;

    try {
      execution = await executor(node, variables);
    } catch (error) {
      execution = {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    steps.push({ nodeId: node.id, nodeType: node.type, execution });

    if (!execution.ok) {
      return {
        status: 'failed',
        steps,
        errorCode: 'STEP_FAILED',
        errorMessage: `节点 ${node.id} 执行失败：${execution.error ?? '未知错误'}`,
        variables,
      };
    }

    // 写入节点输出，供后续节点的表达式引用（steps.<nodeId>.*）
    variables.steps[node.id] = execution.output;

    if (execution.awaitingApproval) {
      // 记录挂起位置与「恢复后从哪继续」。
      // 注意 nextNodeId 是**审批节点的出边目标**，不是审批节点本身：
      // 审批节点已经执行完成（它的作用就是占位等待），恢复时应从下游开始，
      // 否则会再次立即挂起，形成死循环。
      const nextEdge = pickEdge(graph.edges, node.id, execution.branch);
      return {
        status: 'awaiting_approval',
        steps,
        variables,
        awaitingNodeId: node.id,
        ...(nextEdge ? { nextNodeId: nextEdge.to } : {}),
      };
    }

    // 选择下一条边
    const nextEdge = pickEdge(graph.edges, node.id, execution.branch);

    if (!nextEdge) {
      // 没有出边 = 图正常结束
      current = undefined;
      break;
    }

    // 循环保护：同一条边走的次数超过上限就失败
    const edgeKey = `${nextEdge.from}->${nextEdge.to}`;
    const visits = (edgeVisits.get(edgeKey) ?? 0) + 1;
    edgeVisits.set(edgeKey, visits);

    const limit = nextEdge.maxIterations ?? defaultMaxIterations;
    if (visits > limit) {
      return {
        status: 'failed',
        steps,
        errorCode: 'LOOP_LIMIT_EXCEEDED',
        errorMessage: `边 ${edgeKey} 超过最大循环次数 ${limit}`,
        variables,
      };
    }

    current = validation.nodes.get(nextEdge.to);
  }

  // 用尽 maxSteps 仍未结束
  if (current) {
    return {
      status: 'failed',
      steps,
      errorCode: 'MAX_STEPS_EXCEEDED',
      errorMessage: `执行步数超过上限 ${maxSteps}`,
      variables,
    };
  }

  return { status: 'succeeded', steps, variables };
}

/**
 * 选择出边。
 *
 * 优先级：
 *   1. 有 when 且与分支结果匹配的边
 *   2. 无 when 的边（无条件转移）
 *
 * 都没有则返回 undefined（表示图结束）。
 *
 * 注意：如果节点是 condition 但所有边都不带 when，
 * 那 condition 的结果就白算了——这是配置错误，但引擎层不报错，
 * 因为「condition 之后无条件转移」在某些设计里是合法的（仅用于记录判断结果）。
 */
export function pickEdge(
  edges: GraphEdge[],
  fromNodeId: string,
  branch: 'true' | 'false' | undefined,
): GraphEdge | undefined {
  const outgoing = edges.filter((edge) => edge.from === fromNodeId);

  if (branch !== undefined) {
    const matched = outgoing.find((edge) => edge.when === branch);
    if (matched) return matched;
  }

  return outgoing.find((edge) => edge.when === undefined);
}

/**
 * 判断条件节点的表达式结果。
 *
 * 表达式出错时**不静默走 false**：那会让「写错表达式」变成
 * 「永远走 false 分支」的隐蔽 bug。这里要求调用方把错误当成节点失败。
 */
export function evalCondition(
  expression: string,
  variables: RunVariables,
): { ok: true; branch: 'true' | 'false' } | { ok: false; error: string } {
  try {
    const result = evaluateBoolean(expression, variables as unknown as Record<string, unknown>);
    return { ok: true, branch: result ? 'true' : 'false' };
  } catch (error) {
    const message =
      error instanceof ExpressionError ? error.message : `表达式求值失败：${String(error)}`;
    return { ok: false, error: message };
  }
}
