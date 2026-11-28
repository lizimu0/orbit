-- =============================================================================
-- 02_rls.sql — 多租户行级隔离（纵深防御的最后一层）
--
-- 设计：
--   1. 每个租户表都有 tenant_id，RLS 强制 `tenant_id = app.current_tenant_id()`。
--   2. FORCE ROW LEVEL SECURITY 让表 owner 也受约束，防止应用连接池意外越权。
--   3. 迁移/运维任务通过 `SET LOCAL app.bypass_rls = 'on'` 显式提权（仅限受信上下文）。
--   4. sessions / users / plans / model_prices 是全局表，不做 RLS：
--      - sessions 靠不可猜测的 token_hash 访问，登录前无租户上下文；
--      - users 是跨租户身份，访问由 App 层 membership 校验；
--      - plans / model_prices 是平台配置，只读。
--
-- 重要：应用层必须仍然按 tenant_id 过滤（Repository 层强制），
--       RLS 是兜底，不是唯一防线。
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 上下文读取函数
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.current_tenant_id() RETURNS text
  LANGUAGE sql STABLE PARALLEL SAFE AS $$
    SELECT nullif(current_setting('app.current_tenant', true), '')
  $$;

CREATE OR REPLACE FUNCTION app.rls_bypass() RETURNS boolean
  LANGUAGE sql STABLE PARALLEL SAFE AS $$
    SELECT coalesce(current_setting('app.bypass_rls', true), 'off') = 'on'
  $$;

COMMENT ON FUNCTION app.current_tenant_id() IS
  '当前事务的租户上下文，由 @orbit/db 的 withTenant() 用 set_config(..., true) 设置';

-- ---------------------------------------------------------------------------
-- 租户表统一策略
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  tenant_tables text[] := ARRAY[
    'memberships',
    'invitations',
    'api_keys',
    'projects',
    'provider_credentials',
    'model_routes',
    'knowledge_bases',
    'documents',
    'document_chunks',
    'agents',
    'agent_versions',
    'tools',
    'runs',
    'run_steps',
    'conversations',
    'messages',
    'usage_events',
    'usage_daily',
    'subscriptions',
    'invoices',
    'credit_ledger',
    'prompts',
    'prompt_versions',
    'audit_logs',
    'webhook_endpoints',
    'webhook_deliveries'
  ];
BEGIN
  FOREACH t IN ARRAY tenant_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format($f$
      CREATE POLICY tenant_isolation ON %I
        USING (app.rls_bypass() OR tenant_id = app.current_tenant_id())
        WITH CHECK (app.rls_bypass() OR tenant_id = app.current_tenant_id())
    $f$, t);
  END LOOP;
END
$$;

-- ---------------------------------------------------------------------------
-- tenants 表：按主键自隔离
-- ---------------------------------------------------------------------------
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_self ON tenants;
CREATE POLICY tenant_self ON tenants
  USING (app.rls_bypass() OR id = app.current_tenant_id())
  WITH CHECK (app.rls_bypass() OR id = app.current_tenant_id());

-- ---------------------------------------------------------------------------
-- 不可变性保护：审计日志与用量事实表禁止 UPDATE / DELETE
-- （合规要求；运维清理走分区 DROP）
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.reject_mutation() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'table % is append-only, % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;

DROP TRIGGER IF EXISTS audit_logs_append_only ON audit_logs;
CREATE TRIGGER audit_logs_append_only
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION app.reject_mutation();

DROP TRIGGER IF EXISTS usage_events_append_only ON usage_events;
CREATE TRIGGER usage_events_append_only
  BEFORE UPDATE OR DELETE ON usage_events
  FOR EACH ROW EXECUTE FUNCTION app.reject_mutation();

-- 平台审计同样必须只追加。
--
-- 这张表记录的是**跨租户的管理操作**（停用租户、授予管理员、改套餐），
-- 是绕过 RLS 之后唯一的追责依据。如果管理员能篡改或删除自己的操作记录，
-- 审计就失去了意义 —— 而这恰恰是权限最高的人最想抹掉的痕迹。
--
-- ⚠️ 用 DO 块包住：platform_audit_logs 是后来新增的表，
--    更早的部署在跑本文件时可能还没有它（sql:apply 是幂等重放，
--    顺序上 02 早于迁移）。表不存在时跳过，不让整个脚本失败。
DO $$
BEGIN
  IF to_regclass('public.platform_audit_logs') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS platform_audit_logs_append_only ON platform_audit_logs;
    CREATE TRIGGER platform_audit_logs_append_only
      BEFORE UPDATE OR DELETE ON platform_audit_logs
      FOR EACH ROW EXECUTE FUNCTION app.reject_mutation();
  END IF;
END
$$;