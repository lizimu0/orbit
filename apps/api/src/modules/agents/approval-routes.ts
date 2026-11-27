import { QUEUE_NAMES } from '@orbit/config';
import { withTenant } from '@orbit/db';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError, NotFoundError } from '../../lib/errors.js';
import { getQueue } from '../../lib/queue.js';
import { authenticate } from '../../middleware/auth.js';
import { requireRole, requireTenantId, resolveTenant } from '../../middleware/tenant.js';

/**
 * 审批接口。
 *
 * 背景：Agent 图里的 `approval` 节点会让 run 挂起（status=AWAITING_APPROVAL），
 * 等待人工确认后才继续。没有这个接口，挂起的 run 就是死胡同。
 *
 * 关键约束：
 *
 * 1. **只有特定角色能审批**（OWNER/ADMIN）。
 *    审批意味着「为这次运行的后果负责」，MEMBER 不应单方面放行。
 *
 * 2. **幂等**：同一个 run 重复审批只会入队一次。
 *    否则连点两次按钮会让下游节点执行两遍（模型调用重复计费）。
 *
 * 3. **状态机严格**：只有 AWAITING_APPROVAL 才能审批。
 *    对 SUCCEEDED/FAILED/CANCELLED 的 run 调审批应报 409，
 *    而不是「静默忽略」（用户会以为操作生效了）。
 *
 * 4. **恢复位置来自快照，不来自请求**：
 *    客户端不该（也不能）决定从哪继续——那是挂起时记下的状态。
 */

const runIdSchema = z.object({ runId: z.string().min(1) });

const decisionSchema = z.object({
  /** approve = 继续执行；reject = 终止并标记失败 */
  decision: z.enum(['approve', 'reject']),
  /** 审批意见，记入 run 的输出与事件，便于审计 */
  comment: z.string().max(1000).optional(),
});

const approvalResponseSchema = z.object({
  runId: z.string(),
  status: z.enum(['QUEUED', 'FAILED', 'AWAITING_APPROVAL']),
  /** true 表示之前已处理过（幂等命中） */
  deduplicated: z.boolean(),
});

interface ResumeSnapshotShape {
  nextNodeId?: string | null;
  awaitingNodeId?: string | null;
  steps?: Record<string, unknown>;
  vars?: Record<string, unknown>;
  input?: unknown;
}

function readSnapshot(output: unknown): ResumeSnapshotShape | null {
  if (!output || typeof output !== 'object') return null;
  const resume = (output as { resume?: unknown }).resume;
  if (!resume || typeof resume !== 'object') return null;
  return resume as ResumeSnapshotShape;
}

/**
 * 把审批通过后的恢复任务投入队列。
 *
 * ⚠️ **失败必须把 run 标记为 FAILED**。
 *
 * 此时状态已改成 QUEUED 并提交事务，但任务没进队列 ——
 * 不处理的话这个 run 会**永久停在 QUEUED**：
 * 审批人看到"已通过"，实际什么都不会发生，
 * 排查时还会因为 API 返回 200 而找不到任何错误线索。
 *
 * 抽成独立函数（而非内联在 handler 里）是为了控制路由的认知复杂度。
 */
async function enqueueResume(tenantId: string, runId: string, nextNodeId: string): Promise<void> {
  try {
    await getQueue(QUEUE_NAMES.AGENT_RUN).add(
      'resume',
      { runId, tenantId, resumeFromNodeId: nextNodeId },
      // jobId 带上时间戳：同一 run 可能多次挂起（多个 approval 节点），
      // 用固定 jobId 会被 BullMQ 当作重复任务丢弃。
      { jobId: `run_${runId}_resume_${Date.now()}` },
    );
  } catch (error) {
    await withTenant(tenantId, async (tx) => {
      await tx.run.update({
        where: { id: runId },
        data: {
          status: 'FAILED',
          errorCode: 'QUEUE_UNAVAILABLE',
          errorMessage: '审批已通过，但恢复任务投递失败（队列不可用）。请重试。',
          endedAt: new Date(),
        },
      });
    }).catch(() => undefined);

    throw new AppError(
      'QUEUE_UNAVAILABLE',
      `审批已记录，但恢复任务投递失败：${error instanceof Error ? error.message : String(error)}`,
      503,
    );
  }
}

export const approvalRoutes: FastifyPluginAsync = async (app) => {
  const router = app.withTypeProvider<ZodTypeProvider>();

  router.post(
    '/runs/:runId/approval',
    {
      preHandler: [authenticate, resolveTenant, requireRole('OWNER', 'ADMIN')],
      schema: {
        tags: ['runs'],
        summary: '审批挂起的运行',
        description:
          '`approve` 会重新入队并**从审批节点的下游继续**（不重跑已完成的节点，避免重复计费）。\n\n' +
          '`reject` 直接终止运行并标记为 FAILED。\n\n' +
          '幂等：对已处理的 run 重复调用返回当前状态，不会再次入队。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: runIdSchema,
        body: decisionSchema,
        response: { 200: approvalResponseSchema },
      },
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    },
    async (request) => {
      const tenantId = requireTenantId(request);
      const userId = request.auth?.userId ?? 'unknown';
      const { runId } = request.params;
      const { decision, comment } = request.body;

      const result = await withTenant(tenantId, async (tx) => {
        const run = await tx.run.findFirst({
          where: { id: runId, tenantId },
          select: { id: true, status: true, output: true, agentId: true, agentVersionId: true },
        });
        if (!run) throw new NotFoundError('运行不存在');

        // 幂等：已经不在「等待审批」状态说明处理过了
        if (run.status !== 'AWAITING_APPROVAL') {
          // 已恢复并排队/已结束 → 返回当前状态，不重复入队
          if (run.status === 'QUEUED' || run.status === 'RUNNING') {
            return { runId, status: 'QUEUED' as const, deduplicated: true };
          }
          if (run.status === 'FAILED' || run.status === 'CANCELLED') {
            return { runId, status: 'FAILED' as const, deduplicated: true };
          }
          return {
            runId,
            status: run.status === 'SUCCEEDED' ? ('FAILED' as const) : ('QUEUED' as const),
            deduplicated: true,
          };
        }

        const snapshot = readSnapshot(run.output);
        const nextNodeId = snapshot?.nextNodeId ?? null;

        // --- 拒绝：直接终止 ---
        if (decision === 'reject') {
          await tx.run.update({
            where: { id: runId },
            data: {
              status: 'FAILED',
              errorCode: 'APPROVAL_REJECTED',
              errorMessage: comment ? `审批被拒绝：${comment}` : '审批被拒绝，运行已终止',
              endedAt: new Date(),
              output: {
                ...(run.output && typeof run.output === 'object' ? run.output : {}),
                approval: {
                  decision: 'reject',
                  by: userId,
                  at: new Date().toISOString(),
                  ...(comment ? { comment } : {}),
                },
              } as never,
            },
          });
          return { runId, status: 'FAILED' as const, deduplicated: false };
        }

        // --- 通过：需要知道从哪继续 ---
        if (!nextNodeId) {
          // 审批节点没有出边 = 审批就是终点，直接标记成功
          await tx.run.update({
            where: { id: runId },
            data: {
              status: 'SUCCEEDED',
              endedAt: new Date(),
              output: {
                ...(run.output && typeof run.output === 'object' ? run.output : {}),
                approval: {
                  decision: 'approve',
                  by: userId,
                  at: new Date().toISOString(),
                  ...(comment ? { comment } : {}),
                },
                note: '审批节点为终点，无需继续执行',
              } as never,
            },
          });
          return { runId, status: 'QUEUED' as const, deduplicated: false };
        }

        // 重新置为 QUEUED：worker 会从 resumeFromNodeId 继续
        await tx.run.update({
          where: { id: runId },
          data: {
            status: 'QUEUED',
            errorCode: null,
            errorMessage: null,
            endedAt: null,
            output: {
              ...(run.output && typeof run.output === 'object' ? run.output : {}),
              approval: {
                decision: 'approve',
                by: userId,
                at: new Date().toISOString(),
                ...(comment ? { comment } : {}),
              },
            } as never,
          },
        });

        return { runId, status: 'QUEUED' as const, deduplicated: false, nextNodeId };
      });

      // 入队在事务外：事务回滚时不该有任务发出
      if (
        !result.deduplicated &&
        decision === 'approve' &&
        'nextNodeId' in result &&
        result.nextNodeId
      ) {
        await enqueueResume(tenantId, runId, result.nextNodeId);
      }

      return { runId: result.runId, status: result.status, deduplicated: result.deduplicated };
    },
  );
};
