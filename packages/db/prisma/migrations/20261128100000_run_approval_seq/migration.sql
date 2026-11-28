-- 审批序号：让同一 run 的多次审批得到不同的队列 jobId。
--
-- ── 为什么需要这一列 ──
--
-- 审批通过后要把恢复任务投入队列，jobId 必须满足：
--   - 重试幂等（同一逻辑事件 → 同一 id）
--   - 多次审批可区分（不同事件 → 不同 id）
--
-- 早期把序号存在 run.output 里。但 worker 恢复执行时会**覆盖 output**
-- （写入新的节点结果与 resume 快照），序号随之丢失：
--   第二次审批又算出 1 → jobId 与第一次相同
--   → BullMQ 当作重复任务丢弃 → run 永远停在 QUEUED，无任何错误。
--
-- 实测：含多个审批节点的 Agent 无法继续。
--
-- 改成独立列后，worker 覆盖 output 不影响序号。

-- AlterTable
ALTER TABLE "runs" ADD COLUMN "approval_seq" INTEGER NOT NULL DEFAULT 0;