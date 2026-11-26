-- =============================================================================
-- 01_extensions.sql — 扩展与基础 schema
-- 由 `pnpm db:sql` 在 prisma migrate 之后执行（也可作为容器 init 脚本提前执行）
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS "vector";      -- pgvector：向量检索
CREATE EXTENSION IF NOT EXISTS "pg_trgm";     -- 模糊匹配 / 文档名搜索
CREATE EXTENSION IF NOT EXISTS "pgcrypto";    -- gen_random_uuid 等
CREATE EXTENSION IF NOT EXISTS "pg_stat_statements"; -- 慢查询分析（需 shared_preload_libraries）

-- 应用层辅助函数与常量放这里，避免与 public 业务表混在一起
CREATE SCHEMA IF NOT EXISTS app;

COMMENT ON SCHEMA app IS 'Orbit 应用层辅助对象（RLS 函数、工具函数）';
