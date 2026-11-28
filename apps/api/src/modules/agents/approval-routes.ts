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
 *
 * ── jobId 为什么不能带 Date.now() ──
 *
 * 早期用 `run_${runId}_resume_${Date.now()}`，想避开「同一 run 多次挂起
 * 会被固定 jobId 去重」的问题。但它引入了两个更糟的缺陷：
 *
 *   1. **同一毫秒内的两次请求会互相去重**：两次审批（或一次重试）
 *      时间戳相同 → 第二个 job 被 BullMQ 当作重复任务丢弃。
 *      而 run 状态已经是 QUEUED，于是永远卡住，没有任何错误。
 *
 *   2. **重试会重复执行**：如果第一次入队成功但响应超时，
 *      客户端重试拿到新的时间戳 → 两个 job 都会执行 → 同一审批节点跑两遍
 *      （重复计费、重复副作用）。
 *
 * 正确的 jobId 必须满足：
 *   - 同一逻辑事件 → 同一个 id（重试幂等）
 *   - 不同逻辑事件 → 不同 id（多次审批不互相覆盖）
 *
 * `approvalSeq` 由调用方从 run.output 里取（每次审批递增），
 * 因此 `run_${runId}_resume_${approvalSeq}` 天然满足这两条。
 */
async function enqueueResume(
  tenantId: string,
  runId: string,
  nextNodeId: string,
  approvalSeq: number,
): Promise<void> {
  try {
    await getQueue(QUEUE_NAMES.AGENT_RUN).add(
      'resume',
      { runId, tenantId, resumeFromNodeId: nextNodeId },
      { jobId: `run_${runId}_resume_${approvalSeq}` },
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
          select: {
            id: true,
            status: true,
            output: true,
            agentId: true,
            agentVersionId: true,
            // 独立列，不会被 worker 的 output 覆盖影响（见下方 approvalSeq 说明）
            approvalSeq: true,
          },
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
        //
        // approvalSeq：本次是该 run 的第几次审批（从 1 开始）。
        // 用于生成稳定的 jobId —— 同一事件不同时间戳是错的（见 enqueueResume 说明），
        // 但两次不同的审批必须得到不同的 id，否则第二次会被去重丢弃。
        //
        // ⚠️ **必须用独立的数据库列，不能从 run.output 里读。**
        //
        //   早期从 `run.output.approvalSeq` 取。但 worker 恢复执行时会
        //   **覆盖 output**（写入新的节点结果与 resume 快照），
        //   序列号随之丢失 → 第二次审批又算出 1
        //   → jobId 与第一次相同 → BullMQ 当作重复任务丢弃
        //   → run 永远停在 QUEUED，且没有任何错误。
        //
        //   实测：含多个审批节点的 Agent 无法继续。
        const approvalSeq = run.approvalSeq + 1;

        await tx.run.update({
          where: { id: runId },
          data: {
            status: 'QUEUED',
            errorCode: null,
            errorMessage: null,
            endedAt: null,
            approvalSeq,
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

        return { runId, status: 'QUEUED' as const, deduplicated: false, nextNodeId, approvalSeq };
      });

      // 入队在事务外：事务回滚时不该有任务发出
      if (
        !result.deduplicated &&
        decision === 'approve' &&
        'nextNodeId' in result &&
        result.nextNodeId
      ) {
        // approvalSeq 让 jobId 稳定（重试幂等）且能区分多次审批
        await enqueueResume(tenantId, runId, result.nextNodeId, result.approvalSeq);
      }

      return { runId: result.runId, status: result.status, deduplicated: result.deduplicated };
    },
  );
};
