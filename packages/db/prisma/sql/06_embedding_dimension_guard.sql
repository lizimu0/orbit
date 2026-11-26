-- =============================================================================
-- 06_embedding_dimension_guard.sql
--
-- 解决一个真实的架构缺陷：
--
--   KnowledgeBase.dimensions 是**可配置**的（不同嵌入模型维度不同：
--     text-embedding-3-small = 1536，text-embedding-3-large = 3072，
--     bge-m3 = 1024，nomic-embed = 768 ...）
--   但 document_chunks.embedding 在 Prisma schema 里被写死成 vector(1536)。
--
--   后果：租户把 KB 配成 3072 维时，worker 嵌入成功、写入直接失败，
--   文档永远停在 FAILED。而 worker 现有的校验只比较
--   「KB 配置维度 vs 模型返回维度」，**漏掉了「模型返回维度 vs 数据库列维度」**，
--   所以错误信息会误导用户去改一个本来没问题的配置。
--
-- 决策（ADR-013）：**数据库层固定 1536 维，KB 配置限定在支持的维度集合内**。
--
--   为什么不改成无维度 vector：
--     1. pgvector 的 HNSW 索引要求维度固定，无维度列无法建索引 → 检索退化为全表扫描；
--     2. 同一列混存不同维度向量无法做距离计算（维度不同直接报错）；
--     3. 用 jsonb 存向量会失去 pgvector 的全部能力，等于不用 pgvector。
--
--   为什么不用「每个维度一张表」：
--     组合爆炸（每个维度都要一套索引与 RLS），且租户升级模型时要做跨表迁移。
--
--   最终取舍：1536 覆盖了主流模型（OpenAI small/ada-002、bge、Qwen-embed 等），
--   把它作为**平台统一嵌入空间**。租户要换维度 → 新建知识库并重新入库（已有 UI 路径）。
--   3072 维等大模型可通过 `dimensions` 参数降维到 1536（OpenAI 支持），
--   这一步在 worker 里已经做（EmbeddingRequest.dimensions）。
--
-- 本文件用 CHECK 约束把「配置与列必须一致」固化到数据库层，
-- 让错误在写入时就以清晰信息暴露，而不是让 worker 抛晦涩的 pgvector 错误。
-- =============================================================================

-- 平台统一的向量维度，全库唯一真相
CREATE OR REPLACE FUNCTION app.embedding_dimensions() RETURNS int
  LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$ SELECT 1536 $$;

COMMENT ON FUNCTION app.embedding_dimensions() IS
  '平台统一向量维度。document_chunks.embedding 列的维度必须与此一致；'
  'KnowledgeBase.dimensions 也只能取此值（见 CHECK 约束）';

-- ---------------------------------------------------------------------------
-- 1) 给 KnowledgeBase 加约束：只允许平台支持的维度
--
--    这样在「创建知识库」时就会失败并给出明确原因，而不是等到入库阶段才炸。
--    将来支持多维度时，改这个约束 + 加分区/分表即可。
-- ---------------------------------------------------------------------------
ALTER TABLE knowledge_bases
  DROP CONSTRAINT IF EXISTS knowledge_bases_dimensions_supported;

ALTER TABLE knowledge_bases
  ADD CONSTRAINT knowledge_bases_dimensions_supported
  CHECK (dimensions = app.embedding_dimensions());

COMMENT ON CONSTRAINT knowledge_bases_dimensions_supported ON knowledge_bases IS
  '只允许平台统一的 1536 维（见 06_embedding_dimension_guard.sql 与 ADR-013）。'
  '不同维度的模型需通过 dimensions 参数降维后再入库。';

-- ---------------------------------------------------------------------------
-- 2) 校验 document_chunks.embedding 列的真实维度
--
--    用 pg_attribute 里记录的 typmod 反查，确保 schema 与函数常量一致。
--    如果有人改了 schema.prisma 的 vector(N)，这里会立刻失败。
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  actual_dim int;
  expected_dim int := app.embedding_dimensions();
BEGIN
  SELECT atttypmod INTO actual_dim
  FROM pg_attribute
  WHERE attrelid = 'document_chunks'::regclass
    AND attname = 'embedding';

  -- pgvector 的 typmod 就是维度；-1 表示无维度限制
  IF actual_dim IS DISTINCT FROM expected_dim THEN
    RAISE EXCEPTION
      '向量维度不一致：document_chunks.embedding 是 % 维，但平台期望 % 维。'
      '请同步修改 schema.prisma 的 vector(N)、app.embedding_dimensions() 与知识库 CHECK 约束。',
      actual_dim, expected_dim
      USING ERRCODE = 'data_exception';
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- 3) 写入守卫（说明为什么**不做**触发器）
--
--    实测结论（PGlite + 真实 pgvector 语义）：`'[1,0,0]'::vector` 这个**显式转换本身
--    不校验维度**，但 `INSERT ... VALUES ($1::vector)` 到 `vector(1536)` 列时，
--    PostgreSQL 会在**列类型强制转换（typmod coercion）阶段**就报
--    "expected 1536 dimensions, not 3"，这个阶段**早于 BEFORE INSERT 触发器**。
--
--    后果：触发器永远没有机会执行，写再友好的 RAISE 也到不了用户面前。
--    所以这里**不用触发器**，改为：
--      a. 数据库：列 typmod + knowledge_bases 的 CHECK 约束（已在上方）作为兜底；
--      b. 应用层：worker 在写入前显式比较维度并给出可操作的中文错误（真正的守卫）。
--
--    保留一个函数供应用层调用，保证「平台维度」只有一处定义。
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION app.assert_embedding_dim(dims int) RETURNS void
  LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF dims IS DISTINCT FROM app.embedding_dimensions() THEN
    RAISE EXCEPTION
      '嵌入维度错误：模型返回 % 维，平台要求 % 维。'
      '请检查嵌入模型是否支持 dimensions 参数降维，或改用 1536 维模型。',
      dims, app.embedding_dimensions()
      USING ERRCODE = 'data_exception';
  END IF;
END
$$;

COMMENT ON FUNCTION app.assert_embedding_dim(int) IS
  '供应用层/运维调用的维度断言；写库前调用可得到可读错误，'
  '否则 pgvector 会在 typmod 阶段抛出底层错误（早于触发器）';