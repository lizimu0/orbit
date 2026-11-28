-- 平台级审计：跨租户的管理操作（停用租户、授予管理员、改套餐）。
--
-- 为什么不复用 audit_logs：
--   audit_logs.tenant_id 是 NOT NULL 且有外键，平台操作没有租户归属。
--   早期把它记到「操作者自己所属的租户」下，导致该租户的管理员
--   能看到跨租户的运维行为。
--
-- 这张表没有 tenant_id，只有 target_tenant_id（被操作对象，可为空），
-- 只对平台管理员可见（/v1/admin/audit-logs）。

-- CreateTable
CREATE TABLE "platform_audit_logs" (
    "id" TEXT NOT NULL,
    "actor_user_id" TEXT,
    "actor_email" TEXT,
    "action" TEXT NOT NULL,
    "resource_type" TEXT NOT NULL,
    "resource_id" TEXT,
    "target_tenant_id" TEXT,
    "before" JSONB,
    "after" JSONB,
    "ip" TEXT,
    "user_agent" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "platform_audit_logs_created_at_idx" ON "platform_audit_logs"("created_at");

-- CreateIndex
CREATE INDEX "platform_audit_logs_target_tenant_id_created_at_idx" ON "platform_audit_logs"("target_tenant_id", "created_at");

-- CreateIndex
CREATE INDEX "platform_audit_logs_action_created_at_idx" ON "platform_audit_logs"("action", "created_at");

-- ===========================================================================
-- 迁移历史数据：把已泄漏给租户的「平台操作」记录移出新表可见范围
-- ===========================================================================
--
-- ⚠️ 为什么需要这一步：
--
--   在 platform_audit_logs 存在之前，平台操作（停用租户 / 授予管理员 / 改套餐）
--   被写进了 audit_logs 并挂在「操作者所属的租户」下。
--   该租户的管理员在**自己的审计页面**能看到跨租户的运维行为 ——
--   这是信息泄露。
--
--   建了新表之后，**新写入**不再进 audit_logs，但**历史记录仍在**。
--   不清理的话，泄漏对升级后的部署依然存在。
--
-- 处理方式：把这些行的 tenant_id 迁移到新表再删除。
--   注意 audit_logs 有 append-only 触发器，正常 DELETE 会被拒 ——
--   这里在迁移中临时禁用触发器（DDL 权限，业务连接没有）。

-- 1) 复制历史平台操作到新表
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
  -- 历史记录里 tenant_id 是「操作者所属租户」，不是被操作对象。
  -- 无法可靠还原目标租户，因此置空（不猜测，避免写入错误归属）。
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

-- 2) 从租户可见的 audit_logs 中删除（临时禁用 append-only 触发器）
--
-- ⚠️ 必须用 IF EXISTS 且用 DO 块守卫：
--   迁移执行顺序是 `migrate deploy`（本文件）→ `sql:apply`（02_rls.sql 装触发器）。
--   所以在**全新部署**上，这个触发器此时还不存在 ——
--   直接 DISABLE 会报 `trigger "audit_logs_append_only" does not exist`（42704），
--   整个迁移回滚，空库部署直接失败。实测踩到。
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
