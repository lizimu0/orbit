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
-- 历史数据迁移在 sql/08_backfill_platform_audit.sql（**不在这里**）
-- ===========================================================================
--
-- 为什么不做这一步：
--
--   这段逻辑必须在**每次部署**时重放，因为已部署的库早已记录本迁移为
--   "已应用"，`migrate deploy` 会跳过它 —— 而历史泄漏恰恰存在于那些库。
--   放在迁移里只能覆盖「首次建表」的那一次。
--
--   所以实际执行位置是 `prisma/sql/08_backfill_platform_audit.sql`，
--   由 `sql:apply` 每次部署重放（幂等）。
--
--   早期版本在本文件里做过同样的复制+删除，对全新部署有效，
--   但对升级路径静默失效 —— 实测确认。
