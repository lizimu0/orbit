import { QUEUE_NAMES, RUN_ESTIMATED_TOKENS } from '@orbit/config';
import { broadcastEvent, withTenant } from '@orbit/db';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError, NotFoundError } from '../../lib/errors.js';
import { getQueue } from '../../lib/queue.js';
import { holdQuota } from '../../lib/quota-hold.js';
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
  /**
   * 客户端正在审批的是**第几个**审批节点（从 1 开始，必填）。
   *
   * ── 为什么必须有（第十二轮 P1-3）──
   *
   *   一个 run 可以有多个审批节点。时序：
   *     1. 节点 1 挂起（approvalSeq=0），审批通过 → approvalSeq=1，run 继续
   *     2. Worker 执行到节点 2 → 再次 AWAITING_APPROVAL（approvalSeq 仍是 1）
   *     3. **节点 1 那次审批的迟到重试**（网络超时后客户端重发）到达
   *
   *   幂等检查只看 `status === 'AWAITING_APPROVAL'` ——
   *   此刻它正是这个状态，于是第 3 步被当成**节点 2 的审批**：
   *   第二个审批节点未经任何人确认就通过了，后续工具与模型调用全部放行。
   *
   *   这是"重试"最危险的表现：操作本身合法、幂等键也没变，
   *   但它在**另一个审批节点**上生效了。
   *
   * ── 为什么是必填而不是可选 ──
   *
   *   做成可选时，不传就退化成不安全行为 —— 保护只在"客户端愿意配合"时生效。
   *   而忘记传正是最容易发生的事（新增调用方、旧代码复制粘贴）。
   *   安全开关不该有"不传就放行"的默认值。
   *
   *   代价：这是不兼容变更。但本仓库里 `POST /runs/:id/approval` 只有
   *   唯一一个调用方（`apps/web/src/lib/agent-api.ts`），且已同步更新。
   */
  expectedApprovalSeq: z.number().int().min(1),
});

const approvalResponseSchema = z.object({
  runId: z.string(),
  /**
   * ⚠️ 必须包含 SUCCEEDED。
   *
   * 审批节点是终点（没有出边）时，写库状态是 SUCCEEDED，
   * 而早期 schema 只允许 QUEUED/FAILED/AWAITING_APPROVAL ——
   * 响应会被 zod 序列化器拦下或者被强行改成 QUEUED（早期就是后者），
   * 于是**返回给审批人的状态与数据库不一致**。
   */
  status: z.enum(['QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'AWAITING_APPROVAL']),
  /** true 表示之前已处理过（幂等命中） */
  deduplicated: z.boolean(),
  /**
   * 本次之后已通过的审批次数。
   *
   * 客户端下一次审批必须把它作为 `expectedApprovalSeq` 回传，
   * 否则服务端无法识别"针对上一个节点的迟到重试"（P1-3）。
   */
  approvalSeq: z.number().int().min(0),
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
/**
 * 把恢复任务投入队列。
 *
 * ⚠️ **额度闸门不在这里，在调用方的事务之前（P1）。**
 *
 *   第一版把 `holdQuota` 放进了本函数（即"入队前"）。实测发现：
 *   审批主流程**先把 run 状态改成 QUEUED 并提交**，之后才调到这里 ——
 *   于是额度不足时确实返回 402，但状态已经变了、approvalSeq 也前进了，
 *   而没有任何任务被入队 → run 永久停在 QUEUED。
 *
 *   现在改为：调用方在事务**之前** holdQuota（额度不足则整个事务不发生），
 *   本函数只负责入队，并把预扣信息写进 job data（worker 任务结束时释放）。
 */
async function enqueueResume(
  tenantId: string,
  runId: string,
  nextNodeId: string,
  approvalSeq: number,
  quota?: { tokens: number; key: string },
): Promise<void> {
  try {
    await getQueue(QUEUE_NAMES.AGENT_RUN).add(
      'resume',
      {
        runId,
        tenantId,
        resumeFromNodeId: nextNodeId,
        ...(quota && quota.tokens > 0
          ? { quotaHoldTokens: quota.tokens, quotaHoldKey: quota.key }
          : {}),
      },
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
      const { decision, comment, expectedApprovalSeq } = request.body;

      /**
       * ⚠️ **额度闸门必须放在事务内、状态写入之前（P1）。**
       *
       *   第一版把 `holdQuota` 放在 `enqueueResume`（事务外、入队前）。
       *   实测后果：额度不足时确实返回 402，但**事务已经提交** ——
       *   run 状态被改成了 QUEUED、approvalSeq 也前进了，
       *   而没有任何任务被入队。
       *
       *   于是这个 run 永久停在 QUEUED，没人会处理；
       *   审批人看到 402 以为"什么都没发生"，实际上审批已经"用掉"了。
       *
       *   现在放在行锁之后、任何 update 之前：
       *   额度不足 → 抛 402 → 事务回滚 → run 仍是 AWAITING_APPROVAL，
       *   审批人升级套餐后可以原样重试（approvalSeq 未被推进）。
       *
       *   预扣本身在 Redis 里（不在事务的原子范围内），所以命中
       *   名额后若事务因其他原因回滚，由 release() 兜底 ——
       *   见下方 catch 与 enqueueResume 的入队失败分支。
       /**
       * ⚠️ **额度闸门只在"确定要续跑"时执行（复审 P1）。**
       *
       *   上一版在这里**无条件** holdQuota。但审批有三个分支：
       *
       *     1. reject                  → 直接终止，不执行任何下游节点
       *     2. approve 且无下游节点     → 审批即终点，run 直接 SUCCEEDED
       *     3. approve 且有下游节点     → 真正要续跑（**只有这种该预扣**）
       *
       *   前两种都不产生 LLM 开销，却都被预扣了 RUN_ESTIMATED_TOKENS(2000)：
       *     · reject 一次就白占 2000 token，等 15 分钟 TTL 才回收
       *     · 额度本就很紧的租户，拒绝一个 run 反而可能让自己后续无法发起新运行
       *     · 更别扭的是：**拒绝审批竟然可能返回 402**（用户完全无法理解）
       *
       *   现在改成惰性预扣：`ensureHold()` 在分支确定需要入队时才真正占额度。
       *   未调用则 finally 里释放为 noop，不会留下任何 Redis 键。
       *
       * ⚠️ **预扣必须在事务**外**执行（第六次复审 P1）。**
       *
       *   `holdQuota` 内部会 `assertQuota` → `getUsageSnapshot`，
       *   那是一次**独立的数据库查询** —— 它需要**另一条连接**。
       *
       *   而 `withTenant` 已经开了一个事务并持有 `SELECT ... FOR UPDATE` 行锁。
       *   单连接池（`connection_limit=1`，或连接池被打满）时：
       *
       *     事务占着唯一连接 → holdQuota 排队等连接 → 互相等到超时
       *
       *   实测：单连接夹具里续跑必定失败（P2028 / 连接超时）。
       *   生产上连接池紧张时也会表现为"审批偶发 500"。
       *
       *   修复：**先在事务外做只读预检**（判断这个 run 是否真的需要续跑），
       *   需要才预扣；然后再进事务加锁、二次校验、写状态。
       *
       *   为什么可以做两次读：
       *     · 第一次（事务外）只决定"要不要预扣"，不参与正确性判断
       *     · 第二次（锁内）才是权威 —— 状态可能已变，
       *       那里仍会走幂等/过期分支，且预扣在 finally 里会释放
       *   多一次主键查询的代价，换来"事务内绝不申请第二条连接"。
       */
      /**
       * 事务外的只读预检：只在"确实要续跑"时才预扣。
       *
       * 判定条件与事务内的权威分支保持一致：
       *   状态是 AWAITING_APPROVAL + 决策是 approve + 快照里有 nextNodeId
       * （即不是"审批即终点"、也不是 reject）。
       */
      const precheck = await withTenant(tenantId, async (tx) => {
        const row = await tx.run.findFirst({
          where: { id: runId, tenantId },
          select: { status: true, output: true },
        });
        if (!row) return { needsHold: false };
        if (row.status !== 'AWAITING_APPROVAL') return { needsHold: false };
        if (decision !== 'approve') return { needsHold: false };
        const snap = readSnapshot(row.output);
        return { needsHold: Boolean(snap?.nextNodeId) };
      });

      let approvalHold: Awaited<ReturnType<typeof holdQuota>> | null = null;
      if (precheck.needsHold) {
        /**
         * ⚠️ `checkRunCount: false`：续跑不新建 run，不该占 `runsPerMonth`。
         *   见下方调用点处的详细说明。
         */
        approvalHold = await holdQuota(tenantId, RUN_ESTIMATED_TOKENS, undefined, {
          checkRunCount: false,
        });
      }

      let approvalCommitted = false;
      try {
        const result = await withTenant(tenantId, async (tx) => {
          /**
           * ⚠️ **必须行锁（P1-4）。**
           *
           * 早期是 `findFirst` 读状态 → 后面无条件 `update`：
           *   两个并发的 approve / reject 都读到 AWAITING_APPROVAL
           *   → 都通过幂等检查 → 后一个覆盖前一个
           *   → 审批人看到"已通过"，但实际可能是"已拒绝"，
           *     或者同一 run 被投递两次（重复执行 + 双倍计费）。
           *
           * `SELECT ... FOR UPDATE` 让并发的审批请求串行化：
           * 第二个请求会等第一个提交，然后读到新状态，走幂等分支。
           */
          await tx.$queryRaw`SELECT id FROM runs WHERE id = ${runId} AND tenant_id = ${tenantId} FOR UPDATE`;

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
              /** 用于识别"审批已通过、仅入队失败"的可重试状态 */
              errorCode: true,
            },
          });
          if (!run) throw new NotFoundError('运行不存在');

          /**
           * ⚠️ **拒绝「针对上一个审批节点的迟到重试」（第十二轮 P1-3）。**
           *
           *   幂等检查（下面那段）只判断"当前是否在等审批"，无法区分
           *   这个请求原本是发给哪个节点的。于是：
           *
           *     节点 1 审批通过（approvalSeq: 0 → 1）
           *     → Worker 执行到节点 2，再次挂起
           *     → 节点 1 的迟到重试到达
           *     → 状态确实是 AWAITING_APPROVAL → **节点 2 被别人的旧请求放行**
           *
           *   `run.approvalSeq` 是"已经通过了几次审批"。
           *   客户端审批第 N 个节点时必须声明 N；若此刻数据库已 >= N，
           *   说明那个节点早就处理完了 —— 这次是重试，直接拒绝，
           *   绝不能让它落到下一个节点上。
           *
           *   注意用 409（冲突）而不是 400：请求本身合法，只是时序过期了。
           *   前端收到这个码应当刷新运行详情，而不是重试。
           */
          /**
           * ⚠️ **区分"过期重试"与"同一请求的成功重试"（第十三轮 P2-1）。**
           *
           *   `run.approvalSeq` 是**已通过的次数**。客户端审批第 N 个节点时传 N。
           *
           *   两种「序号已经追上」的情形，含义完全不同：
           *
           *     A) **同一次审批的重复提交**（网络超时后客户端重发）
           *        第一次成功了 → approvalSeq 从 N-1 变成 N
           *        重试时传的仍是 N → `approvalSeq >= expected` 成立
           *        但这次审批**已经生效**了，用户其实成功了。
           *
           *     B) **上一个节点的迟到重试**（真正要防的）
           *        节点 N 早已通过，worker 已走到节点 N+1 并再次挂起
           *        此时传 N 就是过期请求，绝不能放行节点 N+1。
           *
           *   两者的区分点：**run 当前的状态**。
           *     · 情形 A：run 已不等待审批（QUEUED/RUNNING/SUCCEEDED/FAILED）
           *       → 本次是重复提交，返回成功幂等结果（走到下面的 status 映射）
           *     · 情形 B：run 又变成 AWAITING_APPROVAL（在等下一个节点）
           *       → 本次是过期重试，必须拒绝
           *
           *   早期只判断序号，把 A 也拒成 409 ——
           *   用户看到「已处理完成」，会以为审批失败而去找人重试。
           */
          const isWaitingAgain = run.status === 'AWAITING_APPROVAL';
          if (run.approvalSeq >= expectedApprovalSeq && isWaitingAgain) {
            throw new AppError(
              'APPROVAL_ALREADY_DECIDED',
              `第 ${expectedApprovalSeq} 次审批已经处理完成（当前已进行到第 ${run.approvalSeq + 1} 次），本次请求是过期重试`,
              409,
              { approvalSeq: run.approvalSeq, expectedApprovalSeq },
            );
          }

          /**
           * ⚠️ **入队失败后的重试必须能真的重试（第六次复审 P1）。**
           *
           *   首次 approve 走到入队时队列不可用：
           *     · 事务已提交 → run 被标成 `FAILED` + `errorCode = QUEUE_UNAVAILABLE`
           *     · 接口返回 503，提示"请重试"
           *
           *   但原样重试时，状态已经不是 AWAITING_APPROVAL → 走到下面的幂等分支
           *   → 原样返回 `FAILED` + `deduplicated: true`，**永远不会重新入队**。
           *
           *   用户看到"请重试"，重试得到"已失败"—— 队列恢复后这个 run 仍然死着。
           *   而它其实只差一次入队：审批早已通过、下游节点一个都没跑。
           *
           *   修复：把 `FAILED + QUEUE_UNAVAILABLE` 识别为「审批已通过、只是没投递出去」，
           *   允许本次重试**重新入队**（幂等地推进 approvalSeq 并重新置 QUEUED）。
           *
           *   安全边界：
           *     · 只对这种特定 errorCode 放开 —— 真正的业务失败（APPROVAL_REJECTED 等）
           *       仍然走幂等返回，不会被"重试"变成成功
           *     · 仍然要 decision === 'approve'（reject 重试没意义）
           *     · 重新入队用与首次相同的 jobId 规则（approvalSeq 不变 → 幂等）
           */
          const retryableEnqueueFailure =
            run.status === 'FAILED' &&
            run.errorCode === 'QUEUE_UNAVAILABLE' &&
            decision === 'approve';

          if (retryableEnqueueFailure) {
            const retrySnapshot = readSnapshot(run.output);
            const retryNextNodeId = retrySnapshot?.nextNodeId ?? null;
            if (retryNextNodeId) {
              /**
               * 不推进 approvalSeq：这次重试针对的是**同一次审批**，
               * jobId 必须与首次一致，BullMQ 才能把它当作同一条任务。
               */
              const retrySeq = run.approvalSeq;
              await tx.run.update({
                where: { id: runId },
                data: {
                  status: 'QUEUED',
                  errorCode: null,
                  errorMessage: null,
                  endedAt: null,
                  /** 清掉可能残留的 owner，让 worker 能认领 */
                  claimedByJobId: null,
                },
              });
              return {
                runId,
                status: 'QUEUED' as const,
                deduplicated: false,
                nextNodeId: retryNextNodeId,
                approvalSeq: retrySeq,
              };
            }
            // 没有续跑目标（理论上不该出现）：退回幂等 FAILED 更安全
          }

          // 幂等：已经不在「等待审批」状态说明处理过了
          if (run.status !== 'AWAITING_APPROVAL') {
            /**
             * 返回**数据库里的真实状态**，不要自己发明映射。
             *
             * 早期有两处错乱：
             *   1. 已 SUCCEEDED 的运行再次提交时返回 `FAILED`
             *      —— 审批人看到"失败"，实际这个运行早已成功完成
             *   2. 已 RUNNING 的返回 `QUEUED`
             *      —— 前端会以为还在排队，实际已在执行
             *
             * 幂等语义是"再调一次得到同样结论"，那就该原样返回当前状态。
             */
            const mapped =
              run.status === 'RUNNING'
                ? ('RUNNING' as const)
                : run.status === 'SUCCEEDED'
                  ? ('SUCCEEDED' as const)
                  : run.status === 'FAILED' || run.status === 'CANCELLED'
                    ? ('FAILED' as const)
                    : ('QUEUED' as const);
            return { runId, status: mapped, deduplicated: true, approvalSeq: run.approvalSeq };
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

            // 拒绝是终态：必须广播 run.failed（早期完全没发）
            const rejectedBroadcast = await broadcastEvent(tx, tenantId, {
              event: 'run.failed',
              occurredAt: new Date().toISOString(),
              idempotencyKey: `run:${runId}:run.failed`,
              data: {
                runId,
                agentVersionId: run.agentVersionId,
                status: 'failed',
                error: comment ? `审批被拒绝：${comment}` : '审批被拒绝，运行已终止',
              },
            });
            return {
              runId,
              status: 'FAILED' as const,
              deduplicated: false,
              // 带出事务的「待入队」容器（只能消费，不能读 id）
              pending: rejectedBroadcast.pending,
              // 拒绝也是"这次审批已决定"，序号同样前进
              approvalSeq: run.approvalSeq + 1,
            };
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
            /**
             * ⚠️ **终态必须广播 Webhook。**
             *
             * 早期终点通过（SUCCEEDED）不发事件：订阅了 run.succeeded 的
             * 外部系统永远收不到通知，只能靠轮询 —— 而 run 已不会再变化。
             *
             * idempotencyKey 与 Worker 用同一格式，保证两条路径的事件可互相去重。
             */
            const succeededBroadcast = await broadcastEvent(tx, tenantId, {
              event: 'run.succeeded',
              occurredAt: new Date().toISOString(),
              idempotencyKey: `run:${runId}:run.succeeded`,
              data: { runId, agentVersionId: run.agentVersionId, status: 'succeeded' },
            });

            /**
             * ⚠️ 返回 **SUCCEEDED**，不是 QUEUED。
             *
             * 上面写库是 SUCCEEDED（审批即终点，运行已结束），
             * 早期却返回 QUEUED —— 前端会显示"排队中"并一直轮询，
             * 而实际上这个 run 永远不会再被任何 worker 处理。
             *
             * `deliveryIds` 必须带出事务，由事务外的统一入口入队（P2-3）：
             * `broadcastEvent` 只写 `webhook_delivery` 行、**不负责投递**，
             * 在事务内入队会让"事务回滚了但任务已发出"变成可能。
             */
            return {
              runId,
              status: 'SUCCEEDED' as const,
              deduplicated: false,
              pending: succeededBroadcast.pending,
              approvalSeq: run.approvalSeq + 1,
            };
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

          /**
           * ⚠️ 额度已在**事务外**预扣完毕（见 handler 开头的 precheck）。
           *
           *   这里只断言"该有时真的有"，**不再**在事务内调用 holdQuota ——
           *   那会申请第二条连接，单连接池下与行锁互相等死（第六次复审 P1）。
           *
           *   若预检与服务端状态不一致（预检说不需要、实际需要），
           *   说明状态在两次读之间变了。此时**宁可失败**也不要"没占额度就开始跑"：
           *   放过去等于让一次 Agent 运行完全绕过配额。
           */
          if (!approvalHold) {
            throw new AppError(
              'APPROVAL_STATE_CHANGED',
              '运行状态在审批过程中发生变化，请刷新后重试',
              409,
            );
          }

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
          // approvalSeq 让 jobId 稳定（重试幂等）且能区分多次审批。
          // 入队失败时 enqueueResume 会把 run 标为 FAILED 并抛出；
          // 预扣由下面的 catch 释放（approvalCommitted 尚未置位）。
          await enqueueResume(
            tenantId,
            runId,
            result.nextNodeId,
            result.approvalSeq,
            approvalHold ?? undefined,
          );
        }

        approvalCommitted = true;

        /**
         * ⚠️ **审批终态的 Webhook 必须在这里入队（P2-3）。**
         *
         *   `broadcastEvent` 只写 `webhook_delivery`（status=PENDING），
         *   **它不负责投递** —— 且返回的 `pending` 只能消费、不能读 id，
         *   所以"忘了入队"现在连编译都过不去（见 `PendingDeliveryIds`）。
         *
         *   早期两处 `await broadcastEvent(...)` 都丢弃了返回值：
         *     - 拒绝（run.failed）
         *     - 审批即终点（run.succeeded）
         *   于是这两种终态的 delivery 行**永远停在 PENDING**：
         *   订阅了 run.failed / run.succeeded 的外部系统收不到任何通知，
         *   而且数据库里有记录、看起来"已经发了" —— 比完全不写还难排查。
         */
        const pending = 'pending' in result ? result.pending : undefined;
        if (!result.deduplicated && pending !== undefined) {
          const { failed } = await pending.enqueueAll((deliveryId) =>
            // 不 catch：交给 enqueueAll 统一收集，一条失败不影响其余投递
            getQueue(QUEUE_NAMES.WEBHOOK_DELIVER).add(
              'deliver',
              { deliveryId, tenantId },
              { jobId: `wh_${deliveryId}` },
            ),
          );

          /**
           * 入队失败不能让整个审批失败（run 状态已提交、审批已生效），
           * 但必须留下可补投的日志 —— 含 deliveryId，可据此人工补投。
           */
          for (const item of failed) {
            request.log.error(
              {
                err: item.error instanceof Error ? item.error.message : String(item.error),
                deliveryId: item.deliveryId,
                tenantId,
                runId,
              },
              '审批终态 Webhook 入队失败（delivery 已记录，需人工补投）',
            );
          }
        }

        return {
          runId: result.runId,
          status: result.status,
          deduplicated: result.deduplicated,
          approvalSeq: result.approvalSeq,
        };
      } finally {
        /**
         * 事务回滚、入队失败、或任何中途抛错 → 释放本次预扣。
         *
         * ⚠️ 这里必须用 `approvalCommitted` 而不是 `catch`：
         *   入队**成功**时控制流不进 catch，但那时也不该释放
         *   （预扣随 job 交给 worker，任务结束时才 release）。
         *   用标志位表达"审批确实生效了"，语义比"有没有抛错"更准确。
         *
         * 否则一次 402 就会在 Redis 里留下 2000 token 的幽灵预扣，
         * 要等 15 分钟 TTL —— 而这期间用户的额度被白占。
         *
         * ⚠️ `approvalHold` 为 null 表示本次根本没预扣（reject /
         *   审批即终点 / 幂等重复请求）—— 这些分支连 Redis 都没碰过，
         *   自然也不需要释放。
         *
         * 局部变量是为了绕开 TS 的控制流窄化：`approvalHold` 只在
         * `withTenant` 的闭包里被赋值，tsc 在这里会把它推断成 never。
         */
        const held = approvalHold as Awaited<ReturnType<typeof holdQuota>> | null;
        if (!approvalCommitted && held) await held.release();
      }
    },
  );
};
