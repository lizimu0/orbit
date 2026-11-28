import { request } from './api-client';

/**
 * Agent 与运行的 API 调用。
 *
 * 与 knowledge-api.ts 同一模式：request() 负责通用 HTTP（鉴权/错误/重试），
 * 这里只做领域封装。
 */

export interface AgentSummary {
  id: string;
  name: string;
  description: string | null;
  status: 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
  activeVersionId: string | null;
  activeVersion: number | null;
  createdAt: string;
}

export interface RunStep {
  nodeId: string;
  kind: string;
  status: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number | null;
  errorMessage: string | null;
  output: unknown;
}

export interface RunDetail {
  id: string;
  status: 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'AWAITING_APPROVAL';
  agentVersionId: string | null;
  /**
   * 已通过的审批次数。
   *
   * 审批时传 `approvalSeq + 1` 作为 `expectedApprovalSeq`（第十二轮 P1-3）。
   * 服务端用它识别"针对上一个审批节点的迟到重试"。
   */
  approvalSeq: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number | null;
  output: unknown;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  endedAt: string | null;
  steps?: RunStep[];
}

export async function listAgents(params?: {
  projectId?: string;
  limit?: number;
}): Promise<AgentSummary[]> {
  const result = await request<{ items: AgentSummary[]; total: number }>('/agents', {
    query: {
      ...(params?.projectId ? { projectId: params.projectId } : {}),
      ...(params?.limit !== undefined ? { limit: params.limit } : {}),
    },
  });
  return result.items;
}

export async function createAgent(input: {
  projectId: string;
  name: string;
  description?: string;
  systemPrompt?: string;
  /** 给了 graph 会直接发布 v1 */
  graph?: AgentGraph;
}): Promise<AgentSummary> {
  return request<AgentSummary>('/agents', {
    method: 'POST',
    body: {
      projectId: input.projectId,
      name: input.name,
      ...(input.description ? { description: input.description } : {}),
      ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
      ...(input.graph ? { graph: input.graph } : {}),
    },
  });
}

export interface AgentGraph {
  entry: string;
  nodes: Array<{ id: string; type: string; config?: Record<string, unknown> }>;
  edges: Array<{ from: string; to: string; when?: 'true' | 'false'; maxIterations?: number }>;
}

export async function publishVersion(
  agentId: string,
  input: { graph: AgentGraph; systemPrompt?: string; config?: { maxSteps?: number } },
): Promise<AgentSummary> {
  return request<AgentSummary>(`/agents/${encodeURIComponent(agentId)}/versions`, {
    method: 'POST',
    body: {
      graph: input.graph,
      ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
      ...(input.config ? { config: input.config } : {}),
    },
  });
}

export interface StartRunResult {
  runId: string;
  status: string;
  deduplicated: boolean;
}

export async function startRun(input: {
  agentId: string;
  input: Record<string, unknown>;
  idempotencyKey?: string;
}): Promise<StartRunResult> {
  return request<StartRunResult>('/runs', {
    method: 'POST',
    body: {
      agentId: input.agentId,
      input: input.input,
      // 客户端生成幂等键：网络重试不会重复执行、重复计费
      idempotencyKey: input.idempotencyKey ?? `ui-${crypto.randomUUID()}`,
    },
  });
}

export async function getRun(runId: string, includeSteps = true): Promise<RunDetail> {
  return request<RunDetail>(`/runs/${encodeURIComponent(runId)}`, {
    query: { includeSteps },
  });
}

export interface RunSummary {
  id: string;
  agentId: string | null;
  agentName: string | null;
  status: RunDetail['status'];
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number | null;
  createdAt: string;
  endedAt: string | null;
  errorMessage: string | null;
}

export async function listRuns(params?: {
  agentId?: string;
  status?: RunDetail['status'];
  limit?: number;
  cursor?: string;
}): Promise<{ items: RunSummary[]; nextCursor: string | null; total: number }> {
  return request<{ items: RunSummary[]; nextCursor: string | null; total: number }>('/runs', {
    query: {
      ...(params?.agentId ? { agentId: params.agentId } : {}),
      ...(params?.status ? { status: params.status } : {}),
      ...(params?.limit !== undefined ? { limit: params.limit } : {}),
      ...(params?.cursor ? { cursor: params.cursor } : {}),
    },
  });
}

/**
 * 审批挂起的运行。
 *
 * ⚠️ `expectedApprovalSeq` 必填（第十二轮 P1-3）。
 *
 *   它表示"我正在审批第几个审批节点"（从 1 开始），调用方应传
 *   `run.approvalSeq + 1`（`approvalSeq` 是已通过的次数）。
 *
 *   不传的话服务端会拒绝（400）：一个 run 可以有多个审批节点，
 *   而"上一个节点的迟到重试"从状态上看和"这个节点的正常审批"完全一样。
 *   没有序号就无法区分，重试会错误放行下一个节点。
 */
export async function approveRun(input: {
  runId: string;
  decision: 'approve' | 'reject';
  comment?: string;
  /** 本次审批的是第几个审批节点：取 `run.approvalSeq + 1` */
  expectedApprovalSeq: number;
}): Promise<{ runId: string; status: string; deduplicated: boolean; approvalSeq: number }> {
  return request(`/runs/${encodeURIComponent(input.runId)}/approval`, {
    method: 'POST',
    body: {
      decision: input.decision,
      expectedApprovalSeq: input.expectedApprovalSeq,
      ...(input.comment ? { comment: input.comment } : {}),
    },
  });
}

/** 需要先拿到「当前项目」：Agent 挂在项目下 */
export async function resolveFirstProjectId(): Promise<string | null> {
  const result = await request<{ items: Array<{ id: string; status: string }> }>('/projects', {
    query: { limit: 1, status: 'ACTIVE' },
  });
  return result.items[0]?.id ?? null;
}

/**
 * 预置的 Agent 模板。
 *
 * 为什么提供模板：从零画图对新手门槛过高，而 90% 的场景是
 * 「检索 → 判断置信度 → 回答」这一条链路。
 * 模板让用户 3 秒内跑通第一个 Agent，之后再去改。
 */
export const AGENT_TEMPLATES = {
  rag: (knowledgeBaseId: string): AgentGraph => ({
    entry: 'retrieve',
    nodes: [
      { id: 'retrieve', type: 'retrieve', config: { knowledgeBaseId, topK: 6 } },
      { id: 'check', type: 'condition', config: { expr: 'steps.retrieve.chunkCount > 0' } },
      { id: 'answer', type: 'llm', config: { route: 'smart' } },
      {
        id: 'fallback',
        type: 'llm',
        config: { route: 'fast', prompt: '知识库中没有相关资料，请直接回答：{{input}}' },
      },
    ],
    edges: [
      { from: 'retrieve', to: 'check' },
      { from: 'check', to: 'answer', when: 'true' },
      { from: 'check', to: 'fallback', when: 'false' },
    ],
  }),

  direct: (): AgentGraph => ({
    entry: 'answer',
    nodes: [{ id: 'answer', type: 'llm', config: { route: 'smart', prompt: '{{input}}' } }],
    edges: [],
  }),
} as const;
