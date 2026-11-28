-- =============================================================================
-- 09_invoice_partial_unique.sql
--
-- 同一租户、同一计费周期只能有一张**有效**账单（排除 VOID）。
--
-- ── 为什么需要数据库约束 ──
--
--   出账的幂等靠应用层 `findPeriodInvoice` 先查后插，那是 TOCTOU：
--   月结任务与租户手工触发同时到达时，两个事务都查不到已有账单，
--   于是各插一张 —— 同一周期被收了两次钱。
--
--   部分唯一索引让第二个插入直接失败，从根上消除竞态。
--
-- ── 为什么是「部分」唯一（WHERE status <> 'VOID'）──
--
--   作废（VOID）的语义是"这张算错了，作废重开"。如果唯一索引不排除 VOID，
--   作废后该周期就再也无法重新出账 —— 那一个月的收入彻底丢失。
--   而历史作废记录需要保留（审计线索），所以允许多张 VOID 并存。
-- =============================================================================

-- 先清理可能已存在的重复有效账单（保留最早创建的那张，其余置为 VOID）
-- 这是**一次性修复**：如果有历史重复，直接建唯一索引会失败。
DO $$
BEGIN
  WITH dupes AS (
    SELECT id,
           row_number() OVER (
             PARTITION BY tenant_id, period_start
             ORDER BY created_at ASC, id ASC
           ) AS rn
    FROM invoices
    WHERE status <> 'VOID'
  )
  UPDATE invoices i
  SET status = 'VOID'
  FROM dupes d
  WHERE i.id = d.id AND d.rn > 1;

  IF EXISTS (SELECT 1 FROM pg_class WHERE relname = 'invoices_tenant_period_unique_idx') THEN
    RETURN;
  END IF;
END
$$;

-- 部分唯一索引
CREATE UNIQUE INDEX IF NOT EXISTS invoices_tenant_period_unique_idx
  ON invoices (tenant_id, period_start)
  WHERE status <> 'VOID';