-- =============================================================================
-- 03_indexes.sql — 向量 / 全文 / 部分索引
-- Prisma 无法表达 pgvector 索引与生成列，必须用原生 SQL 维护。
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 全文检索生成列（中文用 simple + pg_trgm 兜底；生产建议接 zhparser 或走 ES）
-- ---------------------------------------------------------------------------
ALTER TABLE document_chunks
  ADD COLUMN IF NOT EXISTS content_tsv tsvector
  GENERATED ALWAYS AS (to_tsvector('simple', coalesce(content, ''))) STORED;

CREATE INDEX IF NOT EXISTS document_chunks_content_tsv_idx
  ON document_chunks USING gin (content_tsv);

CREATE INDEX IF NOT EXISTS document_chunks_content_trgm_idx
  ON document_chunks USING gin (content gin_trgm_ops);

-- ---------------------------------------------------------------------------
-- 向量索引
-- HNSW 不支持按 tenant_id 做部分索引（每个租户一个索引不现实），
-- 因此建全局 HNSW，检索时先按 tenant_id/kb_id 过滤 + 提高 ef_search 补偿召回。
-- 单租户数据量 > 500 万 chunk 时，为该租户单独建部分索引（见 docs/04）。
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS document_chunks_embedding_hnsw_idx
  ON document_chunks USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

-- 过滤用的复合索引：租户 + 知识库 + 文档
CREATE INDEX IF NOT EXISTS document_chunks_scope_idx
  ON document_chunks (tenant_id, knowledge_base_id, document_id);

-- ---------------------------------------------------------------------------
-- 常用查询路径
-- ---------------------------------------------------------------------------
-- 文档列表：按知识库 + 状态 + 时间
CREATE INDEX IF NOT EXISTS documents_kb_status_created_idx
  ON documents (knowledge_base_id, status, created_at DESC);

-- 运行列表：租户最近 run
CREATE INDEX IF NOT EXISTS runs_tenant_created_desc_idx
  ON runs (tenant_id, created_at DESC);

-- 待处理文档队列扫描
CREATE INDEX IF NOT EXISTS documents_pending_idx
  ON documents (status, created_at)
  WHERE status IN ('PENDING', 'PROCESSING');

-- Webhook 重试扫描
CREATE INDEX IF NOT EXISTS webhook_deliveries_due_idx
  ON webhook_deliveries (next_retry_at)
  WHERE status = 'PENDING' AND next_retry_at IS NOT NULL;

-- 会话消息时间序
CREATE INDEX IF NOT EXISTS messages_conv_created_idx
  ON messages (conversation_id, created_at DESC);
