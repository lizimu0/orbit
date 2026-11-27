-- =============================================================================
-- 04_plans.sql — 套餐与价格基线（幂等 upsert，可重复执行）
-- 价格是「平台成本」口径，售价倍率在 BillingService 里按 plan 配置叠加。
-- =============================================================================

INSERT INTO plans (id, tier, name, limits, monthly_usd, is_public, created_at)
VALUES
  (
    'plan_free',
    'FREE',
    'Free',
    jsonb_build_object(
      'seats', 2,
      'projects', 1,
      'kbBytes', 52428800,              -- 50 MB
      'llmTokensPerMonth', 200000,
      'runsPerMonth', 500,
      'rateLimitPerMin', 30,
      'retentionDays', 7,
      'byoProviderKeys', false
    ),
    0,
    true,
    now()
  ),
  (
    'plan_pro',
    'PRO',
    'Pro',
    jsonb_build_object(
      'seats', 10,
      'projects', 10,
      'kbBytes', 5368709120,            -- 5 GB
      'llmTokensPerMonth', 10000000,
      'runsPerMonth', 50000,
      'rateLimitPerMin', 300,
      'retentionDays', 90,
      'byoProviderKeys', true
    ),
    49.00,
    true,
    now()
  ),
  (
    'plan_team',
    'TEAM',
    'Team',
    jsonb_build_object(
      'seats', 50,
      'projects', 100,
      'kbBytes', 53687091200,           -- 50 GB
      'llmTokensPerMonth', 100000000,
      'runsPerMonth', 500000,
      'rateLimitPerMin', 1200,
      'retentionDays', 365,
      'byoProviderKeys', true
    ),
    299.00,
    true,
    now()
  ),
  (
    'plan_enterprise',
    'ENTERPRISE',
    'Enterprise',
    jsonb_build_object(
      'seats', -1,                      -- -1 = 不限制，按合同
      'projects', -1,
      'kbBytes', -1,
      'llmTokensPerMonth', -1,
      'runsPerMonth', -1,
      'rateLimitPerMin', 6000,
      'retentionDays', 730,
      'byoProviderKeys', true
    ),
    NULL,
    false,
    now()
  )
-- ⚠️ 这里是**首次初始化**，不是同步。
--
-- 用 DO NOTHING 而不是 DO UPDATE：
--   管理员可以在管理端修改套餐（价格、限额、展示名）。
--   如果这里是 DO UPDATE，**每次重新部署都会把管理员改的值覆盖回基线**，
--   而且不会有任何报错 —— 客户发现套餐莫名恢复了原价。
--
--   需要主动同步基线时，用专门的脚本（sync-plans），不要靠部署时的迁移。
ON CONFLICT (tier) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 模型价格基线（USD / 1M tokens）。上线前用 `pnpm --filter @orbit/db run sync-prices`
-- 从各供应商官方价目同步，这里是可运行的开发期基线。
-- ---------------------------------------------------------------------------
INSERT INTO model_prices (id, provider, model, input_per_mtok, output_per_mtok, cached_per_mtok, embedding_per_mtok, effective_from, created_at)
VALUES
  ('mp_openai_gpt4o',        'OPENAI',    'gpt-4o',                    2.500000, 10.000000, 1.250000, NULL,     '2025-01-01T00:00:00Z', now()),
  ('mp_openai_gpt4o_mini',   'OPENAI',    'gpt-4o-mini',               0.150000,  0.600000, 0.075000, NULL,     '2025-01-01T00:00:00Z', now()),
  ('mp_openai_emb3s',        'OPENAI',    'text-embedding-3-small',    NULL,      NULL,      NULL,     0.020000, '2025-01-01T00:00:00Z', now()),
  ('mp_anthropic_sonnet',    'ANTHROPIC', 'anthropic-sonnet-4',  3.000000, 15.000000, 0.300000, NULL,     '2025-01-01T00:00:00Z', now()),
  ('mp_anthropic_haiku',     'ANTHROPIC', 'anthropic-haiku-4',   1.000000,  5.000000, 0.100000, NULL,     '2025-01-01T00:00:00Z', now()),
  ('mp_google_flash',        'GOOGLE',    'gemini-2.5-flash',          0.300000,  2.500000, NULL,     NULL,     '2025-01-01T00:00:00Z', now()),
  ('mp_deepseek_chat',       'DEEPSEEK',  'deepseek-chat',             0.270000,  1.100000, 0.070000, NULL,     '2025-01-01T00:00:00Z', now()),
  ('mp_dashscope_qwen_max',  'DASHSCOPE', 'qwen-max',                  1.600000,  6.400000, NULL,     NULL,     '2025-01-01T00:00:00Z', now())
ON CONFLICT (provider, model, effective_from) DO NOTHING;
