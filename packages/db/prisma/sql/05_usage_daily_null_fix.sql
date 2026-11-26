-- =============================================================================
-- 05_usage_daily_null_fix.sql
--
-- 修复一个真实的正确性缺陷：
--
--   Prisma 生成的 `@@unique([tenantId, projectId, kind, day])` 在 project_id 可空时
--   **完全失效**——PostgreSQL 的 UNIQUE 把 NULL 视为互不相等（NULL != NULL），
--   所以同一租户、同一天、同一类型、project_id 为 NULL 的汇总行可以被无限次插入。
--
--   后果：租户级用量（不归属具体项目的调用）会被重复累加，直接算错账单。
--   这不是「可能的边界情况」——usage-rollup 的 SQL 里 project_id 直接来自
--   usage_events.project_id，而该字段可空，所以这是必然会发生的路径。
--
-- 修复：用 COALESCE 把 NULL 规范成哨兵值再建唯一索引。
--   为什么用独立唯一索引而不是部分索引（WHERE project_id IS NOT NULL）：
--   部分索引只保护非 NULL 行，NULL 行仍然会重复——问题原样存在。
--
-- 同时提供 usage-rollup 应使用的 UPSERT 目标（ON CONFLICT 的推断列）。
-- =============================================================================

-- 先清理可能已产生的重复行（幂等：没有重复时不做任何事）
-- 规则：保留 updated_at 最新的一行，把同键其余行的 quantity/cost 合并进来。
WITH ranked AS (
  SELECT
    id,
    tenant_id,
    project_id,
    kind,
    day,
    SUM(quantity) OVER (PARTITION BY tenant_id, COALESCE(project_id, ''), kind, day) AS total_quantity,
    SUM(cost_usd) OVER (PARTITION BY tenant_id, COALESCE(project_id, ''), kind, day) AS total_cost,
    ROW_NUMBER() OVER (
      PARTITION BY tenant_id, COALESCE(project_id, ''), kind, day
      ORDER BY updated_at DESC, id DESC
    ) AS rn
  FROM usage_daily
)
UPDATE usage_daily d
SET quantity = r.total_quantity,
    cost_usd = r.total_cost,
    updated_at = now()
FROM ranked r
WHERE d.id = r.id AND r.rn = 1 AND (
  SELECT count(*)
  FROM usage_daily d2
  WHERE d2.tenant_id = d.tenant_id
    AND COALESCE(d2.project_id, '') = COALESCE(d.project_id, '')
    AND d2.kind = d.kind
    AND d2.day = d.day
) > 1;

DELETE FROM usage_daily d
USING (
  SELECT id, ROW_NUMBER() OVER (
    PARTITION BY tenant_id, COALESCE(project_id, ''), kind, day
    ORDER BY updated_at DESC, id DESC
  ) AS rn
  FROM usage_daily
) sub
WHERE d.id = sub.id AND sub.rn > 1;

-- ---------------------------------------------------------------------------
-- NULL-safe 唯一索引
--
-- 表达式索引要求表达式 IMMUTABLE。COALESCE 对 text 是 immutable，可用。
-- 注意：这里必须用 `COALESCE(project_id, '')` 而不是 IS NULL 判断，
-- 因为 ON CONFLICT 需要能与索引表达式精确匹配。
-- ---------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS usage_daily_null_safe_uidx
  ON usage_daily (tenant_id, COALESCE(project_id, ''), kind, day);

COMMENT ON INDEX usage_daily_null_safe_uidx IS
  'NULL-safe 唯一约束：project_id 为 NULL 的租户级用量也必须唯一，'
  '否则 ON CONFLICT 不生效、汇总会重复累加导致账单错误';

-- ---------------------------------------------------------------------------
-- 同样的隐患检查：其它表上是否有「可空列参与唯一约束」的组合
--
-- 已人工审查，以下 Prisma @@unique 包含可空列，需要逐一确认：
--   ModelRoute  @@unique([tenantId, projectId, alias])  ← projectId 可空
--   UsageDaily  @@unique([tenantId, projectId, kind, day]) ← 已修复
--   Prompt      @@unique([tenantId, key])                ← 无空列，安全
--   ApiKey      keyHash @unique                          ← 无空列，安全
--
-- ModelRoute 的修法相同：另行创建 NULL-safe 唯一索引。
-- 这里一并处理，避免留下同类隐患。
-- ---------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS model_routes_null_safe_uidx
  ON model_routes (tenant_id, COALESCE(project_id, ''), alias);

COMMENT ON INDEX model_routes_null_safe_uidx IS
  'NULL-safe：project_id 为 NULL 的租户级默认路由也必须唯一（避免同一别名配出两条默认路由）';