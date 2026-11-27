-- usage_daily 的 NULL-safe 唯一索引由 07 创建，避免在重放时合并不同来源的用量。
CREATE UNIQUE INDEX IF NOT EXISTS model_routes_null_safe_uidx
  ON model_routes (tenant_id, COALESCE(project_id, ''), alias);

COMMENT ON INDEX model_routes_null_safe_uidx IS
  'NULL-safe：project_id 为 NULL 的租户级默认路由也必须唯一';
