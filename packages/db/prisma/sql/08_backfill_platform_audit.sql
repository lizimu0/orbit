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
  -- 历史记录里的 tenant_id 是「操作者所属租户」，不是被操作对象。
  -- 不猜测目标租户，置空更诚实（避免写入错误归属，误导后续审计）。
  NULL,
  a."before",
  a."after",
  a."ip",
  a."user_agent",
  a."created_at"
FROM "audit_logs" a
LEFT JOIN "users" u ON u."id" = a."actor_user_id"
WHERE a."action" LIKE 'platform.%'
ON CONFLICT ("id") DO NOTHING;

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

DELETE FROM "audit_logs" WHERE "action" LIKE 'platform.%';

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