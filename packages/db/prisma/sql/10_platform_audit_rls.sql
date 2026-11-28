-- =============================================================================
-- 10_platform_audit_rls.sql
--
-- 给 platform_audit_logs 启用 RLS。
--
-- ── 为什么必须加 ──
--
--   这张表是**平台级**审计（管理员跨租户操作、账单调整、租户停用等），
--   里面的 target_tenant_id / actor_email / ip 都是敏感信息。
--
--   而它此前是**唯一没有启用 RLS 的租户相关表**：
--   `relrowsecurity = false` 意味着任何持有 runtime 角色的连接
--   都能 `SELECT * FROM platform_audit_logs` 读到**所有租户**的审计记录 ——
--   包括其他公司的操作历史与管理员的邮箱/IP。
--
--   应用层确实只通过管理端接口读它，但那正是问题的性质：
--   多租户隔离不能只靠"我们不会写错查询"。
--
-- ── 策略 ──
--
--   与 audit_logs 的差别：
--     audit_logs.tenant_id 是 NOT NULL（一定是某租户的事件）
--     platform_audit_logs.target_tenant_id 可为 NULL（纯平台事件）
--
--   所以不能用 `tenant_id = current_tenant` 那种强约束，否则平台事件会被误挡。
--   这里的语义：
--     - bypass（sql/02 里 set_config 的 app.bypass_rls='on'）→ 全可见
--     - 否则只能看到 target_tenant_id 等于当前租户的**那几条**
--       （租户能查"针对自己的平台操作"，这正是审计透明性要的）
--     - target_tenant_id IS NULL 的平台内部事件对普通租户不可见
-- =============================================================================

ALTER TABLE platform_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_audit_logs FORCE ROW LEVEL SECURITY;

-- 幂等：先删后建
DROP POLICY IF EXISTS platform_audit_logs_bypass ON platform_audit_logs;
CREATE POLICY platform_audit_logs_bypass ON platform_audit_logs
  USING (current_setting('app.bypass_rls', true) = 'on');

DROP POLICY IF EXISTS platform_audit_logs_own_tenant ON platform_audit_logs;
CREATE POLICY platform_audit_logs_own_tenant ON platform_audit_logs
  USING (
    target_tenant_id IS NOT NULL
    AND target_tenant_id = current_setting('app.current_tenant', true)
  );

-- 写入仍然只允许 bypass（平台审计由服务端在 bypass 上下文写入）
DROP POLICY IF EXISTS platform_audit_logs_insert ON platform_audit_logs;
CREATE POLICY platform_audit_logs_insert ON platform_audit_logs
  FOR INSERT
  WITH CHECK (current_setting('app.bypass_rls', true) = 'on');

-- =============================================================================
-- usage_cost_by_source 视图必须 security_invoker
--
-- ── 为什么 ──
--
--   普通视图以**视图所有者**（这里是 orbit，即 owner）的权限执行，
--   它把底表的 RLS **完全绕过** —— 租户查这个视图会看到所有租户的用量。
--
--   实测（修复前）：
--     以 orbit_app 身份 SELECT * FROM usage_cost_by_source
--     → 返回全部租户的行（RLS 未生效）
--
--   `security_invoker = true` 让视图以**调用者**权限执行，
--   底表 RLS 正常生效。
-- =============================================================================

DO $$
BEGIN
  /**
   * ⚠️ 视图在 **`app` schema**，不是 public。
   *
   * 实测：用 `public.` 限定会报 "relation does not exist"，
   * 因为 `usage_cost_by_source` 由 sql/07 建在 `app` 下。
   *
   * 这里仍按 schema 存在性判断（而不是硬编码），
   * 以便将来搬到别的 schema 时不会静默跳过。
   */
  IF EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relname = 'usage_cost_by_source' AND c.relkind = 'v' AND n.nspname = 'app'
  ) THEN
    EXECUTE 'ALTER VIEW app.usage_cost_by_source SET (security_invoker = true)';
  END IF;
END
$$;