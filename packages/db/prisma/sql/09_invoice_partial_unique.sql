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

-- ─────────────────────────────────────────────────────────────────────────────
-- 清理可能已存在的重复有效账单
--
-- ⚠️ **绝不能无条件把重复项置为 VOID —— 已支付的账单作废会让账对不上。**
--
--   本脚本在**每次部署**都会被 `apply-sql.ts` 重放（不是一次性迁移）。
--   早期的写法是：
--
--     UPDATE invoices SET status = 'VOID'
--     FROM (...row_number()... rn > 1) d WHERE i.id = d.id;
--
--   它对**所有**重复项开刀，不管那张账单是否已收款。一旦接入真实收款
--   （Stripe）并有 PAID 记录，**每次部署都会把已收到的钱对应的账单打成作废**：
--     - 客户付了钱，账单显示 VOID（看起来没收到）
--     - 平台看板的 `paidUsd` 统计口径与银行流水对不上
--     - 且这个过程静默发生，没有任何告警
--
--   现在的顺序：
--     1. 优先保留 **已支付/有收款痕迹** 的那张（provider_ref 非空或 paidAt 非空）
--     2. 其次按"最早创建"保留一张
--     3. **只作废未支付的**重复项
--     4. 若一组重复里有多张已支付 → 不作废任何一张，让后面的建索引失败
--        （宁可部署失败让人看到，也不要静默作废已收款的账单）
-- ─────────────────────────────────────────────────────────────────────────────

/**
 * 是否存在"已收款"痕迹。
 *
 * 用 `provider_ref` / `paid_at` 两个信号而不是只看 status：
 * 有些流程会先置 PAID 再补 providerRef，也有相反顺序；
 * 任一存在就足以说明这张账单动过真钱。
 */
/**
 * ─────────────────────────────────────────────────────────────────────────────
 * 修复上一版脚本造成的错误状态（第十二轮 P1-2）
 *
 *   上一版的去重 UPDATE **无条件**把所有重复项置为 VOID，
 *   包括已经收过款的账单。那个版本已经部署出去过，
 *   因此某些库里可能存在：
 *
 *     status = 'VOID'  但 paid_at IS NOT NULL / provider_ref IS NOT NULL
 *
 *   这比"将来会误作废"更糟 —— 它是**已经发生**的账实不符：
 *     - 客户付了钱，账单显示"作废"
 *     - 平台看板的 paidUsd 少算了这笔
 *     - 而当前脚本第 89 行的 `WHERE status <> 'VOID'`
 *       永远排除这些行，它们**再也不会被任何逻辑碰到**
 *
 *   所以必须主动恢复。规则：
 *     · 有收款痕迹且被误置为 VOID → 恢复成 PAID
 *     · **但**若该周期已存在另一张有效账单，则不恢复
 *       （否则会撞下面的唯一索引让部署失败 —— 那种情况留给人工核对，
 *        因为"同一个周期收了两笔钱"本身就说明账目有问题）
 *     · 恢复时把原状态记为 UNCOLLECTIBLE 之外的值没有依据，
 *       直接用 PAID —— 有收款痕迹就是已支付
 * ─────────────────────────────────────────────────────────────────────────────
 */
DO $$
DECLARE
  restored_count integer;
  suspicious_count integer;
BEGIN
  /**
   * ⚠️ **恢复前必须确认金额合理（第十三轮 P1-4）。**
   *
   *   上一版的恢复逻辑只检查"有收款痕迹"，**完全没看金额**：
   *     - `total_usd = 0` 却标 PAID → 平台看板的 `paidUsd` 混入零元单，
   *       平均值/转化率全部失真
   *     - 金额为负（历史脏数据）→ 直接从收入里减掉
   *   有 `paid_at` 不等于"金额可信"。恢复是**改账**动作，
   *   改之前至少要看一眼改完之后的数是不是正常的。
   */
  SELECT count(*) INTO suspicious_count
  FROM invoices i
  WHERE i.status = 'VOID'
    AND (i.paid_at IS NOT NULL OR i.provider_ref IS NOT NULL)
    AND (i.total_usd <= 0 OR i.total_usd IS NULL)
    AND NOT EXISTS (
      SELECT 1 FROM invoices o
      WHERE o.tenant_id = i.tenant_id
        AND o.period_start = i.period_start
        AND o.status <> 'VOID'
        AND o.id <> i.id
    );

  WITH candidates AS (
    SELECT i.id
    FROM invoices i
    WHERE i.status = 'VOID'
      AND (i.paid_at IS NOT NULL OR i.provider_ref IS NOT NULL)
      -- 金额必须为正：零元/负元的账不该被标成"已收款"
      AND i.total_usd IS NOT NULL
      AND i.total_usd > 0
      -- 该周期还没有其他有效账单，恢复后不会撞唯一索引
      AND NOT EXISTS (
        SELECT 1 FROM invoices o
        WHERE o.tenant_id = i.tenant_id
          AND o.period_start = i.period_start
          AND o.status <> 'VOID'
          AND o.id <> i.id
      )
  )
  UPDATE invoices
  SET status = 'PAID'
  WHERE id IN (SELECT id FROM candidates);

  GET DIAGNOSTICS restored_count = ROW_COUNT;

  IF restored_count > 0 THEN
    RAISE NOTICE
      '已恢复 % 张被上一版脚本误作废的已收款账单（VOID → PAID）。'
      '请核对这些账单的 paid_at / provider_ref 是否与银行流水一致。',
      restored_count;
  END IF;

  IF suspicious_count > 0 THEN
    RAISE WARNING
      '有 % 张账单有收款痕迹但金额 <= 0（或为空），未自动恢复。'
      '这类账目本身可疑，请人工核对后再决定是否计入收入。',
      suspicious_count;
  END IF;
END
$$;

/**
 * 剩下的「VOID 且有收款痕迹、但同周期已有别的有效账单」，
 * 属于账目本身有冲突的情况 —— 不自动处理，只在部署时提示。
 */
DO $$
DECLARE
  conflict_count integer;
BEGIN
  SELECT count(*) INTO conflict_count
  FROM invoices i
  WHERE i.status = 'VOID'
    AND (i.paid_at IS NOT NULL OR i.provider_ref IS NOT NULL)
    AND EXISTS (
      SELECT 1 FROM invoices o
      WHERE o.tenant_id = i.tenant_id
        AND o.period_start = i.period_start
        AND o.status <> 'VOID'
        AND o.id <> i.id
    );

  IF conflict_count > 0 THEN
    RAISE WARNING
      '有 % 张已收款账单仍为 VOID（同周期已存在有效账单），'
      '未自动恢复。请人工核对该周期的收款记录。',
      conflict_count;
  END IF;
END
$$;

DO $$
DECLARE
  paid_conflict_count integer;
BEGIN
  -- 先检查：同一周期若有多张"已收款"的重复账单，说明数据本身有严重问题，
  -- 不能靠自动作废蒙混过关 —— 直接让部署失败并报出明细。
  SELECT count(*) INTO paid_conflict_count
  FROM (
    SELECT tenant_id, period_start
    FROM invoices
    WHERE status <> 'VOID'
      AND (status = 'PAID' OR paid_at IS NOT NULL OR provider_ref IS NOT NULL)
    GROUP BY tenant_id, period_start
    HAVING count(*) > 1
  ) AS conflicts;

  IF paid_conflict_count > 0 THEN
    RAISE EXCEPTION
      '发现 % 个计费周期存在多张已收款账单，拒绝自动作废（会造成账实不符）。'
      '请人工核对这些周期的 invoices 后再部署。',
      paid_conflict_count;
  END IF;

  -- 作废重复项：**只动未收款的**。
  -- 排序优先级：已收款的排前面（rn 小）→ 保留它；同组内再按创建时间。
  WITH dupes AS (
    SELECT id,
           row_number() OVER (
             PARTITION BY tenant_id, period_start
             ORDER BY
               -- 已收款的排最前，保证它一定被保留
               (status = 'PAID' OR paid_at IS NOT NULL OR provider_ref IS NOT NULL) DESC,
               created_at ASC,
               id ASC
           ) AS rn
    FROM invoices
    WHERE status <> 'VOID'
  )
  UPDATE invoices i
  SET status = 'VOID'
  FROM dupes d
  WHERE i.id = d.id
    AND d.rn > 1
    -- 兜底：即使上面的排序有意外，也绝不把已收款的账单置为 VOID
    AND i.status <> 'PAID'
    AND i.paid_at IS NULL
    AND i.provider_ref IS NULL;
END
$$;

-- 部分唯一索引
CREATE UNIQUE INDEX IF NOT EXISTS invoices_tenant_period_unique_idx
  ON invoices (tenant_id, period_start)
  WHERE status <> 'VOID';