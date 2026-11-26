-- =============================================================================
-- 07_credential_source_billing.sql
--
-- 修复一个**对客户不利**的计费缺陷：
--
--   在此之前，usage_events 没有记录「这次调用用的是平台密钥还是租户自带密钥」，
--   所以账单把所有成本都按平台承担来算（乘以倍率收费）。
--   后果：BYO 客户自己买了 token，平台又收了一遍模型费 —— 这是重复收费。
--
--   修复分三部分：
--     1. 增加 credential_source 维度（schema.prisma 已定义）
--     2. usage_daily 的唯一约束必须包含该维度，否则两种来源会被合并成一行
--     3. NULL-safe 唯一索引同步更新（project_id 可空，见 05 号文件）
--
-- ⚠️ 这个修复必须与 05_usage_daily_null_fix.sql 一起看：
--    05 解决「NULL 不参与唯一约束」，本文件解决「来源被合并」。
--    两个问题都表现为「汇总重复累加 / 少算」，但根因完全不同。
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1) 枚举类型（Prisma migrate 会创建；这里用 IF NOT EXISTS 兼容手工执行）
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'credential_source') THEN
    CREATE TYPE credential_source AS ENUM ('PLATFORM', 'BYO');
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- 2) 补列（历史数据默认 PLATFORM，与当时的计费口径一致）
-- ---------------------------------------------------------------------------
ALTER TABLE usage_events
  ADD COLUMN IF NOT EXISTS credential_source credential_source NOT NULL DEFAULT 'PLATFORM';

ALTER TABLE usage_events
  ADD COLUMN IF NOT EXISTS provider_credential_id text;

ALTER TABLE usage_daily
  ADD COLUMN IF NOT EXISTS credential_source credential_source NOT NULL DEFAULT 'PLATFORM';

COMMENT ON COLUMN usage_events.credential_source IS
  'PLATFORM = 平台承担成本（按倍率向客户收费）；BYO = 客户自带密钥，平台不收模型费';
COMMENT ON COLUMN usage_events.provider_credential_id IS
  '实际使用的 BYO 凭据，用于追溯「是哪把密钥花的钱」';

-- ---------------------------------------------------------------------------
-- 3) 重建 NULL-safe 唯一索引（**必须包含 credential_source**）
--
--    旧索引： (tenant_id, COALESCE(project_id,''), kind, day)
--    新索引： (tenant_id, COALESCE(project_id,''), kind, credential_source, day)
--
--    为什么必须改：如果不同来源合并成一行，PLATFORM 与 BYO 的成本会被加在一起，
--    账单就会按「全部平台承担」收费 —— BYO 部分被重复收钱。
-- ---------------------------------------------------------------------------
DROP INDEX IF EXISTS usage_daily_null_safe_uidx;

CREATE UNIQUE INDEX IF NOT EXISTS usage_daily_null_safe_uidx
  ON usage_daily (tenant_id, COALESCE(project_id, ''), kind, credential_source, day);

COMMENT ON INDEX usage_daily_null_safe_uidx IS
  'NULL-safe 唯一约束（project_id 可空）+ 按凭据来源区分，'
  '否则 BYO 与平台用量会被合并、导致重复收费';

-- ---------------------------------------------------------------------------
-- 4) 辅助索引：账单按来源聚合时用得上
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS usage_events_tenant_source_idx
  ON usage_events (tenant_id, credential_source, occurred_at);

CREATE INDEX IF NOT EXISTS usage_daily_tenant_source_idx
  ON usage_daily (tenant_id, credential_source, day);

-- ---------------------------------------------------------------------------
-- 5) 视图：按来源拆分的成本（账单生成直接用这个口径）
--
--    为什么做成视图而不是每次写 SQL：
--    账单、仪表盘、对账都要「按来源拆分成本」，
--    三处各写一版 SQL 必然漂移，而漂移的后果是账单算错。
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW app.usage_cost_by_source AS
SELECT
  tenant_id,
  date_trunc('day', day) AS day,
  credential_source,
  SUM(cost_usd) FILTER (WHERE kind IN ('LLM_INPUT_TOKENS', 'LLM_OUTPUT_TOKENS', 'LLM_CACHED_TOKENS', 'EMBEDDING_TOKENS')) AS model_cost_usd,
  SUM(quantity) FILTER (WHERE kind IN ('LLM_INPUT_TOKENS', 'LLM_OUTPUT_TOKENS')) AS tokens,
  SUM(cost_usd) AS total_cost_usd
FROM usage_daily
GROUP BY tenant_id, date_trunc('day', day), credential_source;

COMMENT ON VIEW app.usage_cost_by_source IS
  '按凭据来源拆分的用量成本：账单只对 credential_source = PLATFORM 的部分加价';