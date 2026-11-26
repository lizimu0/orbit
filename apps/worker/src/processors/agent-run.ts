import { withTenant } from '@orbit/db';
import type { Job } from 'bullmq';
import { logger } from '../logger.js';

/**
 * Agent 运行执行器。
 *
 * 图执行引擎的完整实现属于 M3，这里先把「状态机骨架 + 节点分发」立起来：
 *   QUEUED → RUNNING → (SUCCEEDED | FAILED | AWAITING_APPROVAL)
 *
 * 为什么先立骨架：run 的生命周期与 run_steps 的记录格式是**对外可观测契约**，
 * 先把它们固定下来，M3 填节点实现时就不用改数据库与前端。
 */

export interface AgentRunJob {
  runId: string;
  tenantId: string;
}

/** 支持的节点类型（与 StepKind 对齐） */
type NodeType = 'llm' | 'tool' | 'retrieve' | 'condition' | 'loop' | 'approval' | 'transform';

interface GraphNode {
  id: string;
  type: NodeType;
  config?: Record<string, unknown>;
}

interface GraphEdge {
  from: string;
  to: string;
  /** 条件边的判定结果：'true' | 'false'，省略表示无条件 */
  when?: string;
  /** 该边最多走几次（防止死循环） */
  maxIterations?: number;
}

interface GraphDefinition {
  entry: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

const DEFAULT_MAX_STEPS = 20;

export async function agentRunProcessor(job: Job<AgentRunJob>): Promise<void> {
  const { runId, tenantId } = job.data;
  const log = logger.child({ jobId: job.id, runId, tenantId });

  log.info('agent-run 开始');

  const run = await withTenant(tenantId, async (tx) => {
    await tx.run.update({
      where: { id: runId },
      data: { status: 'RUNNING', startedAt: new Date() },
    });
    return tx.run.findFirst({
      where: { id: runId, tenantId },
      select: {
        id: true,
        input: true,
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
  const maxSteps =
    typeof (run.agentVersion.config as { maxSteps?: unknown }).maxSteps === 'number'
      ? (run.agentVersion.config as { maxSteps: number }).maxSteps
      : DEFAULT_MAX_STEPS;

  if (!graph || typeof graph !== 'object' || !graph.entry || !Array.isArray(graph.nodes)) {
    await failRun(tenantId, runId, 'INVALID_GRAPH', 'Agent 图定义非法：缺少 entry 或 nodes');
    return;
  }

  // 拓扑校验：入口存在、边指向的节点都存在
  const nodeMap = new Map(graph.nodes.map((node) => [node.id, node]));
  if (!nodeMap.has(graph.entry)) {
    await failRun(tenantId, runId, 'INVALID_GRAPH', `入口节点 "${graph.entry}" 不存在`);
    return;
  }
  for (const edge of graph.edges ?? []) {
    if (!nodeMap.has(edge.from) || !nodeMap.has(edge.to)) {
      await failRun(
        tenantId,
        runId,
        'INVALID_GRAPH',
        `边 ${edge.from}→${edge.to} 指向了不存在的节点`,
      );
      return;
    }
  }

  const edgeVisits = new Map<string, number>();
  const startedAt = Date.now();
  let currentNode = nodeMap.get(graph.entry);

  try {
    for (let step = 0; step < maxSteps && currentNode; step += 1) {
      // 快照到局部常量：闭包里 TS 不会保留 currentNode 的非空收窄
      const node = currentNode;

      // 记录步骤开始（PENDING → RUNNING 两步走，便于前端展示进度）
      const stepRow = await withTenant(tenantId, async (tx) =>
        tx.runStep.create({
          data: {
            tenantId,
            runId,
            nodeId: node.id,
            kind: mapStepKind(node.type),
            status: 'RUNNING',
            attempt: 1,
            input: { config: node.config ?? {} } as never,
            startedAt: new Date(),
          },
          select: { id: true },
        }),
      );

      const outcome = await executeNode(node, {
        tenantId,
        runId,
        input: run.input,
        systemPrompt: run.agentVersion.systemPrompt,
      });

      await withTenant(tenantId, async (tx) => {
        await tx.runStep.update({
          where: { id: stepRow.id },
          data: {
            status: outcome.ok ? 'SUCCEEDED' : 'FAILED',
            output: outcome.output as never,
            latencyMs: outcome.latencyMs,
            ...(outcome.ok ? {} : { errorMessage: outcome.error ?? '节点执行失败' }),
            endedAt: new Date(),
          },
        });
      });

      if (!outcome.ok) {
        await failRun(
          tenantId,
          runId,
          'STEP_FAILED',
          outcome.error ?? `节点 ${currentNode.id} 执行失败`,
        );
        return;
      }

      // 需要人工审批：挂起，等审批接口重新入队
      if (outcome.awaitingApproval) {
        await withTenant(tenantId, async (tx) => {
          await tx.run.update({
            where: { id: runId },
            data: { status: 'AWAITING_APPROVAL', endedAt: new Date() },
          });
        });
        log.info({ nodeId: currentNode.id }, 'run 进入待审批状态');
        return;
      }

      // 选择下一条边
      const decision = outcome.branchResult;
      const nextEdge = (graph.edges ?? []).find((edge) => {
        if (edge.from !== currentNode?.id) return false;
        if (edge.when === undefined) return true;
        return edge.when === decision;
      });

      if (!nextEdge) {
        currentNode = undefined;
        break;
      }

      const visits = (edgeVisits.get(`${nextEdge.from}->${nextEdge.to}`) ?? 0) + 1;
      edgeVisits.set(`${nextEdge.from}->${nextEdge.to}`, visits);
      if (nextEdge.maxIterations !== undefined && visits > nextEdge.maxIterations) {
        await failRun(
          tenantId,
          runId,
          'LOOP_LIMIT_EXCEEDED',
          `边 ${nextEdge.from}→${nextEdge.to} 超过最大循环次数 ${nextEdge.maxIterations}`,
        );
        return;
      }

      currentNode = nodeMap.get(nextEdge.to);
    }

    if (currentNode && currentNode.type !== 'approval') {
      // 循环用完 maxSteps 还没结束：判定失败，避免「卡在中间但显示成功」
      await failRun(tenantId, runId, 'MAX_STEPS_EXCEEDED', `执行步数超过上限 ${maxSteps}`);
      return;
    }

    await withTenant(tenantId, async (tx) => {
      await tx.run.update({
        where: { id: runId },
        data: {
          status: 'SUCCEEDED',
          endedAt: new Date(),
          latencyMs: Date.now() - startedAt,
        },
      });
    });
    log.info({ latencyMs: Date.now() - startedAt }, 'agent-run 完成');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.error({ err: message }, 'agent-run 异常');
    await failRun(tenantId, runId, 'INTERNAL', message);
    throw error;
  }
}

function mapStepKind(
  type: NodeType,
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

interface NodeContext {
  tenantId: string;
  runId: string;
  input: unknown;
  systemPrompt: string | null;
}

interface NodeOutcome {
  ok: boolean;
  output?: unknown;
  error?: string;
  latencyMs: number;
  /** 条件节点用：'true' | 'false' */
  branchResult?: string;
  awaitingApproval?: boolean;
}

/**
 * 节点执行分发。
 *
 * M3 之前只实现 condition / approval（纯控制流，不依赖上游），
 * 其余节点返回明确错误——比「假装成功」安全得多。
 */
async function executeNode(node: GraphNode, _context: NodeContext): Promise<NodeOutcome> {
  const startedAt = Date.now();

  switch (node.type) {
    case 'condition': {
      const expression = typeof node.config?.expr === 'string' ? node.config.expr : undefined;
      if (!expression) {
        return {
          ok: false,
          error: 'condition 节点缺少 config.expr',
          latencyMs: Date.now() - startedAt,
        };
      }
      // TODO(M3): 接入受限表达式求值器（不要用 eval）。当前只支持字面量 true/false。
      const result = expression.trim() === 'true' ? 'true' : 'false';
      return {
        ok: true,
        output: { expr: expression, result },
        branchResult: result,
        latencyMs: Date.now() - startedAt,
      };
    }

    case 'approval':
      return {
        ok: true,
        output: { awaiting: true },
        awaitingApproval: true,
        latencyMs: Date.now() - startedAt,
      };

    case 'retrieve':
    case 'llm':
    case 'tool':
    case 'loop':
    case 'transform':
      return {
        ok: false,
        error: `节点类型 "${node.type}" 尚未实现（计划 M3）。当前可用：condition / approval。`,
        latencyMs: Date.now() - startedAt,
      };
  }
}

async function failRun(
  tenantId: string,
  runId: string,
  code: string,
  message: string,
): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    await tx.run.update({
      where: { id: runId },
      data: {
        status: 'FAILED',
        errorCode: code,
        errorMessage: message.slice(0, 1000),
        endedAt: new Date(),
      },
    });
  }).catch((error: unknown) => {
    logger.error({ err: error, runId }, '标记 run 失败状态时出错');
  });
}
