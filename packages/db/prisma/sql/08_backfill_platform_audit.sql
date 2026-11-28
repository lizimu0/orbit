-- =============================================================================
-- 08_backfill_platform_audit.sql
--
-- 把历史遗留的「平台操作」审计记录从租户可见的 audit_logs 迁到 platform_audit_logs。
--
-- ── 为什么不能只放在 Prisma 迁移里 ──
--
--   迁移 `20261128000000_platform_audit_logs` 只在**首次应用**时执行一次。
--   已经跑过该迁移的部署（升级路径），`_prisma_migrations` 里已有记录，
--   `migrate deploy` 会直接跳过 —— 而历史泄漏恰恰属于这类部署。
--   实测：升级场景下迁移被跳过，platform.* 记录仍留在 audit_logs 里。
--
--   放在这里（sql:apply）的原因：本脚本**每次部署都会重放**（见 apply-sql.ts），
--   因此已部署的库也能被清理。
--
-- ── 幂等性 ──
--
--   只处理「仍留在 audit_logs 里的 platform.* 」。
--   已迁移过的记录不在 audit_logs 中，重复执行不会产生副作用；
--   若目标表已有同 id 记录（迁移里先复制过），ON CONFLICT DO NOTHING 跳过。
-- =============================================================================

-- 1) 复制到平台审计表
--
-- ── ⚠️ 必须区分「租户该不该看到」，不能一刀切（P2-4）──
--
--   早期把**所有** `platform.%` 记录都搬走并从 audit_logs 删除，
--   并把这些记录的 `target_tenant_id` 一律置为 NULL。后果：
--
--     - `platform.tenant.suspended` / `restored` 是**针对某个租户**的操作。
--       租户本来能在自己的审计里看到"我的账号为什么被停用" ——
--       搬走后租户端彻底看不到，只剩下"某天开始登录失败"。
--     - 同时 `target_tenant_id` 被置空，平台侧也失去了归属：
--       查询"这个租户被谁在什么时候停过"变成不可能，只能靠 actor_email 猜。
--
--   也就是说数据两头都丢了可用性，而这并非迁移的目的 ——
--   目的是**不把跨租户的平台内部操作泄漏给租户看**。
--
--   现在的划分：
--     · 针对单个租户的处置（suspend/restore）→ 保留在 audit_logs，
--       租户可见（这是审计透明性要的）；同时**也**写进平台表并纠正归属，
--       让平台侧能按租户检索。
--     · 纯平台内部操作（改套餐、授撤管理员）→ 迁到平台表并从租户侧删除。
-- ─────────────────────────────────────────────────────────────────────────────

INSERT INTO "platform_audit_logs"
  ("id", "actor_user_id", "actor_email", "action", "resource_type", "resource_id",
   "target_tenant_id", "before", "after", "ip", "user_agent", "created_at")
SELECT
  a."id",
  a."actor_user_id",
  u."email",
  a."action",
  a."resource_type",
  a."resource_id",
  /**
   * 归属修正：
   *   · 针对单个租户的处置 → 用这条审计自身的 tenant_id（就是被处置的租户）
   *   · 纯平台操作 → NULL（不猜测目标租户，避免写入错误归属）
   *
   * 判据用动作白名单而不是"tenant_id 非空"：
   * 平台管理员自己也属于某个租户，其操作的 tenant_id 恒非空，
   * 用它当判据会把所有平台操作都错误归到管理员自己那个租户头上。
   */
  CASE
    WHEN a."action" IN ('platform.tenant.suspended', 'platform.tenant.restored')
      THEN a."tenant_id"
    ELSE NULL
  END,
  a."before",
  a."after",
  a."ip",
  a."user_agent",
  a."created_at"
FROM "audit_logs" a
LEFT JOIN "users" u ON u."id" = a."actor_user_id"
WHERE a."action" LIKE 'platform.%'
/**
 * ⚠️ **不能只用 `DO NOTHING`（第十二轮 P2-3）。**
 *
 *   本脚本每次部署都会重放。上一版把 `target_tenant_id` 一律写成 NULL，
 *   那些记录已经在库里了 —— 于是：
 *
 *     · `DO NOTHING`  → 已存在的记录**永远不会被修正**，
 *       历史上被置空归属的 "tenant.suspended" 永久丢失租户信息
 *     · 重复执行也不会产生新行（id 是主键），
 *       所以"重复记录"本身不是问题；**问题是旧记录无法自我修复**
 *
 *   现在改成 `DO UPDATE`，且**只**更新 target_tenant_id：
 *   - 不动 created_at / before / after / ip 等审计原始字段
 *     （审计日志一旦写入就不该被改写，这是 append-only 的精神）
 *   - 只在"本次算出了非空归属、而库里是空"时修正，
 *     绝不把已有的非空值改小或改错
 *
 *   这样已部署的库在下次部署时会自动补齐归属，且不会篡改历史内容。
 */
ON CONFLICT ("id") DO UPDATE
  SET "target_tenant_id" = EXCLUDED."target_tenant_id"
  WHERE
    -- 仅当本次能确定归属，且库里尚无归属时才修正
    EXCLUDED."target_tenant_id" IS NOT NULL
    AND "platform_audit_logs"."target_tenant_id" IS NULL;

-- 2) 从租户可见的审计中删除（临时禁用 append-only 触发器）
--
-- audit_logs 有 append-only 触发器，正常 DELETE 会被拒。
-- 这里是**有意的数据迁移**，不是篡改：记录被移到平台表，
-- 平台管理员仍能查到，只是不再对普通租户可见。
--
-- 触发器可能不存在：
--   - 全新部署：02_rls.sql 与 08 在同一事务里，02 先执行，触发器已存在
--   - 某些历史库：可能从未装过
-- 用 pg_trigger 守卫，避免 42704 让整个部署失败。
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'audit_logs_append_only'
      AND tgrelid = 'public.audit_logs'::regclass
  ) THEN
    ALTER TABLE "audit_logs" DISABLE TRIGGER "audit_logs_append_only";
  END IF;
END
$$;

/**
 * ⚠️ **只删「租户不该看到」的那部分（P2-4）。**
 *
 *   针对单个租户的处置（suspend / restore）必须留在 audit_logs ——
 *   那是租户"为什么我被停用"的唯一记录，删掉等于剥夺审计透明性。
 *
 *   它们已经同时写进了 platform_audit_logs（见上面的 INSERT），
 *   所以平台侧照样能按租户检索，不存在"两边都没有"的情况。
 */
DELETE FROM "audit_logs"
WHERE "action" LIKE 'platform.%'
  AND "action" NOT IN ('platform.tenant.suspended', 'platform.tenant.restored');

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'audit_logs_append_only'
      AND tgrelid = 'public.audit_logs'::regclass
  ) THEN
    ALTER TABLE "audit_logs" ENABLE TRIGGER "audit_logs_append_only";
  END IF;
END
$$;