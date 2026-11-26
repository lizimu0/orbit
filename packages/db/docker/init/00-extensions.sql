-- 容器首次初始化时执行（早于 prisma migrate），保证扩展可用。
-- 注意：docker-entrypoint-initdb.d 只在数据卷为空时运行一次。
CREATE EXTENSION IF NOT EXISTS "vector";
CREATE EXTENSION IF NOT EXISTS "pg_trgm";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXTENSION IF NOT EXISTS "pg_stat_statements";
