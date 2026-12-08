/**
 * 场景 3：向量检索延迟（有 / 无 HNSW 索引对比），以及过滤条件下的召回。
 *
 * 用法：node bench/vector-search.mjs [--rows 20000] [--queries 100] [--concurrency 8] [--keep]
 *
 * 流程：
 *   1. 在 demo 租户下建两个压测知识库：bench-large（90% 行）、bench-small（10% 行），
 *      写入 --rows 条 1536 维随机单位向量（与生产 embedding 维度一致）。
 *      写入前先删 HNSW 索引（逐行维护 HNSW 太慢），写完再重建并记录建索引耗时。
 *   2. 用**产品真实的 SQL**（从 packages/rag/src/sql.ts 读出 VECTOR_SEARCH_SQL），
 *      以运行时角色（orbit_app + RLS + app.current_tenant）在事务内执行，
 *      和 db-retriever 一样先 SET LOCAL hnsw.ef_search = 100。
 *   3. 两种模式：
 *        exact — SET LOCAL enable_indexscan = off（顺序扫描 + 排序，即「无索引」）
 *        hnsw  — 默认计划（走 document_chunks_embedding_hnsw_idx）
 *      分别测单客户端串行和 --concurrency 并发下的延迟；
 *      并以 exact 结果为真值计算 hnsw 的 recall@10 与「返回行数不足 10」的比例。
 *   4. 默认结束时删除压测数据并**保证 HNSW 索引存在**（--keep 保留数据）。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { adminPool, DEMO_EMAIL, ROOT, saveResult, stripPrismaParams, summarize } from './lib.mjs';

const { values } = parseArgs({
  options: {
    rows: { type: 'string', default: '20000' },
    queries: { type: 'string', default: '100' },
    concurrency: { type: 'string', default: '8' },
    limit: { type: 'string', default: '10' },
    keep: { type: 'boolean', default: false },
  },
});
const ROWS = Number(values.rows);
const QUERIES = Number(values.queries);
const CONC = Number(values.concurrency);
const LIMIT = Number(values.limit);
const DIM = 1536;
const INDEX = 'document_chunks_embedding_hnsw_idx';
const INDEX_DDL = `CREATE INDEX IF NOT EXISTS ${INDEX} ON document_chunks USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64)`;

// 与产品同源的 SQL：直接从 TS 源文件抽出模板字符串，避免两份 SQL 漂移
const sqlSrc = readFileSync(join(ROOT, 'packages/rag/src/sql.ts'), 'utf8');
const m = sqlSrc.match(/export const VECTOR_SEARCH_SQL = `([\s\S]*?)`;/);
if (!m) throw new Error('无法从 packages/rag/src/sql.ts 解析 VECTOR_SEARCH_SQL');
const VECTOR_SEARCH_SQL = m[1];

/**
 * 诊断用对照（**不是**产品 SQL）：先让 HNSW 取 100 个最近邻（= ef_search），再按租户/知识库
 * 后过滤——这正是「规划器走 HNSW 时」pgvector 的执行方式（过滤发生在索引扫描之后）。
 * 事务内 `SET LOCAL enable_seqscan/enable_bitmapscan = off` 强制走索引。
 * 用来回答「如果规划器肯走 HNSW，延迟/召回会是多少」——见 docs 报告的瓶颈分析。
 *
 * 为什么需要强制：1536 维向量约 6KB，被 TOAST 到行外；规划器按堆页数估算顺序扫描成本，
 * 不计 detoast 开销，于是认为「Seq/Bitmap Scan + Sort」比 HNSW 便宜，产品 SQL 永远不走索引。
 */
const DIRECT_SQL = `
SELECT chunk_id, vector_score FROM (
  SELECT c.id AS chunk_id, c.tenant_id, c.knowledge_base_id,
         1 - (c.embedding <=> $3::vector) AS vector_score,
         c.embedding <=> $3::vector AS dist
  FROM document_chunks c
  ORDER BY c.embedding <=> $3::vector
  LIMIT 100 -- = ef_search：HNSW 一次能给出的候选上限
) t
WHERE t.tenant_id = $1 AND t.knowledge_base_id = ANY($2::text[])
ORDER BY t.dist
LIMIT $4
`;

function randomUnitVector() {
  const v = new Float32Array(DIM);
  let norm = 0;
  for (let i = 0; i < DIM; i++) {
    // Box-Muller 近似高斯，单位化后在球面上均匀
    const g =
      Math.sqrt(-2 * Math.log(Math.random() + 1e-12)) * Math.cos(2 * Math.PI * Math.random());
    v[i] = g;
    norm += g * g;
  }
  norm = Math.sqrt(norm);
  return `[${Array.from(v, (x) => (x / norm).toFixed(6)).join(',')}]`;
}

const admin = adminPool();
const runtimeUrl = process.env.RUNTIME_DATABASE_URL;
if (!runtimeUrl) throw new Error('RUNTIME_DATABASE_URL 未设置（运行时角色，带 RLS）');
const runtime = new pg.Pool({ connectionString: stripPrismaParams(runtimeUrl), max: CONC });

const t0 = Date.now();
const { rows: ctx } = await admin.query(
  `SELECT m.tenant_id, p.id AS project_id
     FROM memberships m JOIN users u ON u.id = m.user_id
     JOIN projects p ON p.tenant_id = m.tenant_id
    WHERE u.email = $1 LIMIT 1`,
  [DEMO_EMAIL],
);
if (!ctx[0]) throw new Error('找不到 demo 租户/项目，先跑 pnpm db:seed');
const { tenant_id: tenantId, project_id: projectId } = ctx[0];

async function cleanup() {
  await admin.query(
    `DELETE FROM document_chunks WHERE knowledge_base_id IN ('bench-kb-large','bench-kb-small')`,
  );
  await admin.query(
    `DELETE FROM documents WHERE knowledge_base_id IN ('bench-kb-large','bench-kb-small')`,
  );
  await admin.query(`DELETE FROM knowledge_bases WHERE id IN ('bench-kb-large','bench-kb-small')`);
}

const result = { rows: ROWS, queries: QUERIES, concurrency: CONC, limit: LIMIT, dim: DIM };
try {
  await cleanup();
  for (const kb of ['large', 'small']) {
    await admin.query(
      `INSERT INTO knowledge_bases (id, tenant_id, project_id, name, embedding_model, updated_at)
       VALUES ($1, $2, $3, $4, 'bench-random-1536', now())`,
      [`bench-kb-${kb}`, tenantId, projectId, `bench-${kb}`],
    );
    await admin.query(
      `INSERT INTO documents (id, tenant_id, project_id, knowledge_base_id, name, updated_at)
       VALUES ($1, $2, $3, $4, $5, now())`,
      [`bench-doc-${kb}`, tenantId, projectId, `bench-kb-${kb}`, `bench-${kb}.txt`],
    );
  }

  // 1) 写入：先删索引
  await admin.query(`DROP INDEX IF EXISTS ${INDEX}`);
  const tInsert = Date.now();
  const BATCH = 250;
  for (let off = 0; off < ROWS; off += BATCH) {
    const n = Math.min(BATCH, ROWS - off);
    const ids = [];
    const kbs = [];
    const docs = [];
    const ords = [];
    const vecs = [];
    for (let i = 0; i < n; i++) {
      const k = off + i;
      const kb = k % 10 === 0 ? 'small' : 'large';
      ids.push(`bench-chunk-${k}`);
      kbs.push(`bench-kb-${kb}`);
      docs.push(`bench-doc-${kb}`);
      ords.push(k);
      vecs.push(randomUnitVector());
    }
    await admin.query(
      `INSERT INTO document_chunks
         (id, tenant_id, project_id, knowledge_base_id, document_id, ordinal, content, token_count, content_hash, embedding)
       SELECT id, $1, $2, kb, doc, ord, 'bench chunk ' || ord, 8, md5(id), vec::vector
         FROM unnest($3::text[], $4::text[], $5::text[], $6::int[], $7::text[]) AS t(id, kb, doc, ord, vec)`,
      [tenantId, projectId, ids, kbs, docs, ords, vecs],
    );
    if ((off / BATCH) % 20 === 0) process.stdout.write(`  insert ${off + n}/${ROWS}\r`);
  }
  result.insertSeconds = (Date.now() - tInsert) / 1000;
  await admin.query('ANALYZE document_chunks');
  const { rows: totalRows } = await admin.query(
    'SELECT count(*)::int AS n FROM document_chunks WHERE embedding IS NOT NULL',
  );
  result.totalChunksWithEmbedding = totalRows[0].n;
  console.log(
    `\n写入 ${ROWS} 行：${result.insertSeconds}s（表内共 ${totalRows[0].n} 条带向量的 chunk）`,
  );

  // 固定查询向量集，两种模式用同一批
  const queries = Array.from({ length: QUERIES }, randomUnitVector);

  async function search(kbId, vec, mode) {
    const c = await runtime.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `SELECT set_config('app.bypass_rls', 'off', true), set_config('app.current_tenant', $1, true)`,
        [tenantId],
      );
      await c.query('SET LOCAL hnsw.ef_search = 100');
      if (mode === 'exact') await c.query('SET LOCAL enable_indexscan = off');
      if (mode === 'direct')
        await c.query('SET LOCAL enable_seqscan = off; SET LOCAL enable_bitmapscan = off');
      const t = performance.now();
      const sql = mode === 'direct' ? DIRECT_SQL : VECTOR_SEARCH_SQL;
      const r = await c.query(sql, [tenantId, [kbId], vec, LIMIT]);
      const ms = performance.now() - t;
      await c.query('COMMIT');
      return { ms, ids: r.rows.map((x) => x.chunk_id) };
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  async function runMode(kbId, mode, conc) {
    const lat = [];
    const out = new Array(queries.length);
    let next = 0;
    const t = performance.now();
    await Promise.all(
      Array.from({ length: conc }, async () => {
        while (next < queries.length) {
          const i = next++;
          const r = await search(kbId, queries[i], mode);
          lat.push(r.ms);
          out[i] = r.ids;
        }
      }),
    );
    const wall = (performance.now() - t) / 1000;
    return {
      stats: { ...summarize(lat), qps: Math.round((queries.length / wall) * 10) / 10 },
      out,
    };
  }

  async function plan(kbId, sql = VECTOR_SEARCH_SQL) {
    const c = await runtime.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `SELECT set_config('app.bypass_rls', 'off', true), set_config('app.current_tenant', $1, true)`,
        [tenantId],
      );
      await c.query('SET LOCAL hnsw.ef_search = 100');
      if (sql === DIRECT_SQL)
        await c.query('SET LOCAL enable_seqscan = off; SET LOCAL enable_bitmapscan = off');
      const r = await c.query(`EXPLAIN ${sql}`, [tenantId, [kbId], queries[0], LIMIT]);
      await c.query('COMMIT');
      // 计划里会内联 1536 维查询向量，替换掉以免结果文件膨胀
      return r.rows
        .map((x) => x['QUERY PLAN'].replace(/'\[[^\]]*\]'::vector/g, "'<query>'::vector"))
        .join('\n');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  // 2) 无索引
  result.modes = {};
  result.plans = {};
  const exact = {};
  for (const kb of ['bench-kb-large', 'bench-kb-small']) {
    result.plans[`noindex ${kb}`] = await plan(kb);
    const serial = await runMode(kb, 'exact', 1);
    const conc = await runMode(kb, 'exact', CONC);
    exact[kb] = serial.out;
    result.modes[`no-index ${kb}`] = { serial: serial.stats, concurrent: conc.stats };
    console.log(`无索引 ${kb}: 串行`, serial.stats, ` 并发${CONC}`, conc.stats);
  }

  // 3) 建索引（必须在同一条连接上设 maintenance_work_mem 并执行 CREATE INDEX，避免落到池内不同连接）
  const tIdx = Date.now();
  const idxClient = await admin.connect();
  try {
    await idxClient.query(`SELECT set_config('maintenance_work_mem', $1, false)`, [
      process.env.BENCH_MAINT_MEM ?? '256MB',
    ]);
    await idxClient.query(INDEX_DDL);
  } finally {
    await idxClient.query('RESET maintenance_work_mem').catch(() => {});
    idxClient.release();
  }
  result.indexBuildSeconds = (Date.now() - tIdx) / 1000;
  console.log(`HNSW 建索引：${result.indexBuildSeconds}s`);

  for (const [kb, mode] of [
    ['bench-kb-large', 'hnsw'],
    ['bench-kb-small', 'hnsw'],
    ['bench-kb-large', 'direct'],
    ['bench-kb-small', 'direct'],
  ]) {
    result.plans[`${mode} ${kb}`] = await plan(
      kb,
      mode === 'direct' ? DIRECT_SQL : VECTOR_SEARCH_SQL,
    );
    const usesHnsw = result.plans[`${mode} ${kb}`].includes(INDEX);
    const serial = await runMode(kb, mode, 1);
    const conc = await runMode(kb, mode, CONC);
    let hit = 0;
    let short = 0;
    let returned = 0;
    for (let i = 0; i < queries.length; i++) {
      const truth = new Set(exact[kb][i]);
      const got = serial.out[i];
      returned += got.length;
      if (got.length < LIMIT) short++;
      for (const id of got) if (truth.has(id)) hit++;
    }
    const recall = Math.round((hit / (queries.length * LIMIT)) * 1000) / 1000;
    result.modes[`${mode === 'direct' ? 'forced-hnsw(后过滤对照)' : 'with-index(产品SQL)'} ${kb}`] =
      {
        serial: serial.stats,
        concurrent: conc.stats,
        recallAt10: recall,
        avgReturned: Math.round((returned / queries.length) * 10) / 10,
        shortResultRatio: Math.round((short / queries.length) * 1000) / 1000,
        planUsesHnsw: usesHnsw,
      };
    console.log(
      `${mode} ${kb}（计划${usesHnsw ? '走' : '未走'} HNSW）: 串行`,
      serial.stats,
      ` 并发${CONC}`,
      conc.stats,
      ` recall@10=${recall} 平均返回=${returned / queries.length} 不足${LIMIT}条比例=${short / queries.length}`,
    );
  }
  result.totalSeconds = (Date.now() - t0) / 1000;
  saveResult(`vector-search-${ROWS}`, result);
} finally {
  if (!values.keep) await cleanup();
  // 无论成败都保证生产索引存在
  await admin.query(INDEX_DDL).catch((e) => console.error('重建索引失败', e));
  await runtime.end();
  await admin.end();
}
