#!/usr/bin/env tsx
/**
 * 数据库层验证（PGlite：真实 PostgreSQL 编译为 WASM，无需 Docker）
 *
 * 为什么需要这个脚本：
 *   CI 与很多开发机没有 Docker，但**数据库迁移与 RLS 策略恰恰是最不能靠「看代码」验证的部分**。
 *   本项目最早的两个真实 bug（可空列唯一约束失效、ModelPrice 非空字段）都是靠它发现的，
 *   而不是靠类型检查或单元测试。
 *
 * 它验证什么：
 *   1. 已提交的 Prisma 迁移能否从空库建表
 *   2. 原生 SQL 能否全部执行（RLS / 索引 / 套餐 / NULL-safe 修复）
 *   3. RLS 是否真的隔离租户（SELECT / INSERT / UPDATE / DELETE 四个方向）
 *   4. append-only 触发器是否真的拦住改写
 *   5. NULL-safe 唯一索引是否真的让 UPSERT 生效（并反证旧写法失效）
 *   6. HNSW 索引、套餐与价格种子是否就位
 *
 * 不验证什么：
 *   - 性能与索引选择（需要真实数据量与 EXPLAIN）
 *   - 并发与锁行为
 *   - 真实 pg_trgm / pg_stat_statements（PGlite 不提供这两个扩展）
 *
 * 用法：
 *   pnpm --filter @orbit/db verify:db
 *
 * 依赖（仅开发）：@electric-sql/pglite、@electric-sql/pglite-pgvector
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const prismaDir = join(here, '..', 'prisma');
const sqlDir = join(prismaDir, 'sql');
const migrationsDir = join(prismaDir, 'migrations');

type PGliteLike = {
  close(): Promise<void>;
  exec(sql: string): Promise<unknown>;
  query<T = Record<string, unknown>>(sql: string): Promise<{ rows: T[]; affectedRows?: number }>;
};
type PGliteCtor = new (opts: { extensions: Record<string, unknown> }) => Promise<PGliteLike>;

interface CheckResult {
  name: string;
  pass: boolean;
  detail: string;
}

const results: CheckResult[] = [];
const record = (name: string, pass: boolean, detail: string): void => {
  results.push({ name, pass, detail });
  const icon = pass ? '✅' : '❌';
  console.log(`${icon} ${name}${detail ? ` — ${detail}` : ''}`);
};

/**
 * PGlite 不提供 pg_trgm / pgcrypto / pg_stat_statements。
 * 这三个扩展在真实 PG 里有，移除它们不影响被验证的核心逻辑：
 *   - pg_trgm 只影响「文档名模糊搜索」索引，纯性能
 *   - pgcrypto 的 gen_random_uuid 在 PG13+ 已内置
 *   - pg_stat_statements 是观测工具
 */
function sanitize(sql: string): string {
  return sql
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(
      /CREATE EXTENSION IF NOT EXISTS "(pg_trgm|pgcrypto|pg_stat_statements)";/gi,
      '-- skipped (PGlite)',
    )
    .replace(/CREATE INDEX[^;]*gin_trgm_ops[^;]*;/gi, '-- skipped (pg_trgm)')
    .replace(/CREATE INDEX[^;]*content_trgm_idx[^;]*;/gi, '-- skipped (pg_trgm)');
}

async function main(): Promise<void> {
  // 动态 import：这两个包是 devDependencies，生产构建不该被打进去
  const { PGlite } = (await import('@electric-sql/pglite')) as unknown as { PGlite: PGliteCtor };
  const { vector } = (await import('@electric-sql/pglite-pgvector')) as unknown as {
    vector: Record<string, unknown>;
  };

  const db = await new PGlite({ extensions: { vector } });
  const q = async <T = Record<string, unknown>>(sql: string): Promise<T[]> => {
    const res = await db.query<T>(sql);
    return res.rows;
  };

  try {
    // -----------------------------------------------------------------------
    // 1. Prisma schema
    // -----------------------------------------------------------------------
    console.log('\n— Prisma schema —');
    try {
      const migrations = readdirSync(migrationsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
      for (const migration of migrations) {
        await db.exec(
          sanitize(readFileSync(join(migrationsDir, migration, 'migration.sql'), 'utf8')),
        );
      }
      const tables = await q<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public'`,
      );
      record('建表', (tables[0]?.n ?? 0) >= 25, `${tables[0]?.n} 张表`);
    } catch (error) {
      record('建表', false, String(error instanceof Error ? error.message : error).slice(0, 200));
      throw error;
    }

    // -----------------------------------------------------------------------
    // 2. 原生 SQL
    // -----------------------------------------------------------------------
    console.log('\n— 原生 SQL —');
    const sqlFiles = readdirSync(sqlDir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    for (const file of sqlFiles) {
      try {
        await db.exec(sanitize(readFileSync(join(sqlDir, file), 'utf8')));
        record(file, true, '');
      } catch (error) {
        record(file, false, String(error instanceof Error ? error.message : error).slice(0, 200));
      }
    }

    // -----------------------------------------------------------------------
    // 3. RLS 隔离（必须用非超级用户，超级用户会绕过所有策略）
    // -----------------------------------------------------------------------
    console.log('\n— RLS 多租户隔离 —');
    await db.exec(`
      CREATE ROLE orbit_app LOGIN PASSWORD 'x' NOSUPERUSER NOBYPASSRLS;
      GRANT USAGE ON SCHEMA public, app TO orbit_app;
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO orbit_app;
      INSERT INTO tenants (id,slug,name,status,plan_tier,settings,created_at,updated_at)
      VALUES ('tA','ta','A','ACTIVE','FREE','{}',now(),now()),
             ('tB','tb','B','ACTIVE','FREE','{}',now(),now());
      INSERT INTO projects (id,tenant_id,name,slug,status,settings,created_at,updated_at)
      VALUES ('pA','tA','ProjA','pa','ACTIVE','{}',now(),now()),
             ('pB','tB','ProjB','pb','ACTIVE','{}',now(),now());
    `);

    const asTenant = async (tenant: string): Promise<void> => {
      await db.exec('SET ROLE orbit_app');
      await db.exec(`SELECT set_config('app.current_tenant','${tenant}',false)`);
    };
    const asSuper = async (): Promise<void> => {
      await db.exec('RESET ROLE');
    };

    await asTenant('tA');
    const aRows = await q<{ id: string }>(`SELECT id FROM projects ORDER BY id`);
    await asTenant('tB');
    const bRows = await q<{ id: string }>(`SELECT id FROM projects ORDER BY id`);
    await asTenant('');
    const noCtx = await q<{ c: number }>(`SELECT count(*)::int AS c FROM projects`);
    record(
      'SELECT 隔离',
      aRows.length === 1 &&
        aRows[0]?.id === 'pA' &&
        bRows.length === 1 &&
        bRows[0]?.id === 'pB' &&
        noCtx[0]?.c === 0,
      `A=${JSON.stringify(aRows.map((r) => r.id))} B=${JSON.stringify(bRows.map((r) => r.id))} 无上下文=${noCtx[0]?.c}`,
    );

    await asTenant('tA');
    const del = await db.query(`DELETE FROM projects WHERE id='pB'`);
    await asSuper();
    const pbAlive = await q(`SELECT id FROM projects WHERE id='pB'`);
    record(
      'DELETE 跨租户无效',
      (del.affectedRows ?? -1) === 0 && pbAlive.length === 1,
      `affected=${del.affectedRows}`,
    );

    await asTenant('tA');
    const upd = await db.query(`UPDATE projects SET name='hacked' WHERE id='pB'`);
    await asSuper();
    const pbName = await q<{ name: string }>(`SELECT name FROM projects WHERE id='pB'`);
    record(
      'UPDATE 跨租户无效',
      (upd.affectedRows ?? -1) === 0 && pbName[0]?.name === 'ProjB',
      `affected=${upd.affectedRows} name=${pbName[0]?.name}`,
    );

    await asTenant('tA');
    let insertBlocked = false;
    try {
      await db.exec(
        `INSERT INTO projects (id,tenant_id,name,slug,status,settings,created_at,updated_at)
         VALUES ('pX','tB','x','x','ACTIVE','{}',now(),now())`,
      );
    } catch {
      insertBlocked = true;
    }
    record('INSERT 跨租户被拒', insertBlocked, insertBlocked ? 'RLS 抛错' : '居然写进去了');

    await asTenant('tA');
    const del2 = await db.query(`DELETE FROM projects WHERE id='pA'`);
    await asSuper();
    const paGone = await q(`SELECT id FROM projects WHERE id='pA'`);
    record(
      'DELETE 本租户生效',
      (del2.affectedRows ?? -1) === 1 && paGone.length === 0,
      `affected=${del2.affectedRows}`,
    );

    // -----------------------------------------------------------------------
    // 4. append-only 触发器
    // -----------------------------------------------------------------------
    console.log('\n— append-only 触发器 —');
    await asTenant('tA');
    await db.exec(
      `INSERT INTO audit_logs (id,tenant_id,actor_type,action,resource_type,created_at)
       VALUES ('a1','tA','user','test','project',now())`,
    );
    let auditUpd = false;
    try {
      await db.exec(`UPDATE audit_logs SET action='tampered' WHERE id='a1'`);
    } catch {
      auditUpd = true;
    }
    let auditDel = false;
    try {
      await db.exec(`DELETE FROM audit_logs WHERE id='a1'`);
    } catch {
      auditDel = true;
    }
    record(
      'audit_logs 禁止改写',
      auditUpd && auditDel,
      `UPDATE=${auditUpd ? 'blocked' : 'allowed'} DELETE=${auditDel ? 'blocked' : 'allowed'}`,
    );

    await asSuper();
    await db.exec(
      `INSERT INTO usage_events (id,tenant_id,kind,quantity,unit_cost_usd,cost_usd,idempotency_key,metadata,occurred_at,created_at)
       VALUES ('e1','tA','LLM_INPUT_TOKENS',100,0.001,0.0001,'k1','{}',now(),now())`,
    );
    await asTenant('tA');
    let usageUpd = false;
    try {
      await db.exec(`UPDATE usage_events SET quantity=999 WHERE id='e1'`);
    } catch {
      usageUpd = true;
    }
    record('usage_events 禁止改写', usageUpd, `UPDATE=${usageUpd ? 'blocked' : 'allowed'}`);

    // -----------------------------------------------------------------------
    // 5. NULL-safe 唯一索引（曾经导致账单算错的 bug）
    // -----------------------------------------------------------------------
    console.log('\n— NULL-safe 唯一约束 —');
    await asTenant('tA');
    await db.exec(
      `INSERT INTO usage_daily (id,tenant_id,project_id,kind,credential_source,day,quantity,cost_usd,updated_at)
       VALUES ('u1','tA',NULL,'LLM_INPUT_TOKENS','PLATFORM','2026-01-01',100,1.5,now())`,
    );
    await db.exec(
      `INSERT INTO usage_daily (id,tenant_id,project_id,kind,credential_source,day,quantity,cost_usd,updated_at)
       VALUES ('u2','tA',NULL,'LLM_INPUT_TOKENS','PLATFORM','2026-01-01',50,0.5,now())
       ON CONFLICT (tenant_id, COALESCE(project_id,''), kind, credential_source, day)
       DO UPDATE SET quantity = usage_daily.quantity + EXCLUDED.quantity,
                     cost_usd = usage_daily.cost_usd + EXCLUDED.cost_usd,
                     updated_at = now()`,
    );
    const upsert = await q<{ c: number; sq: string }>(
      `SELECT count(*)::int AS c, sum(quantity)::numeric AS sq FROM usage_daily WHERE project_id IS NULL`,
    );
    record(
      'NULL-safe UPSERT 累加正确',
      upsert[0]?.c === 1 && Number(upsert[0]?.sq) === 150,
      `rows=${upsert[0]?.c} sum=${upsert[0]?.sq}`,
    );

    // 反证：旧写法（不加 COALESCE）必须无法命中，证明修复是必要的而非过度设计
    await asSuper();
    let legacyBroken = false;
    try {
      await db.exec(
        `INSERT INTO usage_daily (id,tenant_id,project_id,kind,day,quantity,cost_usd,updated_at)
         VALUES ('u3','tA',NULL,'LLM_INPUT_TOKENS','2026-01-01',10,0.1,now())
         ON CONFLICT (tenant_id, project_id, kind, day) DO UPDATE SET quantity = usage_daily.quantity`,
      );
    } catch {
      legacyBroken = true;
    }
    record(
      '反证：旧式 ON CONFLICT 失效',
      legacyBroken,
      legacyBroken ? '确实无法命中' : '意外命中（修复必要性存疑）',
    );

    // -----------------------------------------------------------------------
    // 6. 索引与种子
    // -----------------------------------------------------------------------
    console.log('\n— 索引与种子数据 —');
    const hnsw = await q<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE indexname LIKE '%hnsw%'`,
    );
    record('HNSW 向量索引存在', hnsw.length >= 1, hnsw.map((r) => r.indexname).join(','));

    const triggers = await q<{ tgname: string }>(
      `SELECT tgname FROM pg_trigger WHERE tgname IN ('audit_logs_append_only','usage_events_append_only')`,
    );
    record('append-only 触发器已创建', triggers.length === 2, `${triggers.length}/2`);

    const plans = await q<{ tier: string; monthly_usd: string | null }>(
      `SELECT tier, monthly_usd FROM plans ORDER BY tier`,
    );
    record(
      '套餐种子 4 档',
      plans.length === 4,
      plans.map((p) => `${p.tier}=${p.monthly_usd}`).join(' '),
    );

    const prices = await q<{ c: number }>(`SELECT count(*)::int AS c FROM model_prices`);
    record('模型价格种子', (prices[0]?.c ?? 0) >= 8, `${prices[0]?.c} 条`);

    const rlsTables = await q<{ c: number }>(
      `SELECT count(*)::int AS c FROM pg_class c
       JOIN pg_namespace n ON n.oid=c.relnamespace
       WHERE n.nspname='public' AND c.relrowsecurity AND c.relforcerowsecurity`,
    );
    // --- 凭据来源计费（曾导致 BYO 客户被重复收费） ---
    const credCols = await q<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_name IN ('usage_events','usage_daily') AND column_name = 'credential_source'`,
    );
    record('凭据来源字段已就位', credCols.length === 2, `${credCols.length}/2 张表`);

    // 同一天两种来源必须能共存（否则账单会把 BYO 成本并进平台部分重复收费）
    await asTenant('tA');
    await db.exec(
      `INSERT INTO usage_daily (id,tenant_id,project_id,kind,credential_source,day,quantity,cost_usd,updated_at)
       VALUES ('uByo','tA',NULL,'LLM_INPUT_TOKENS','BYO','2026-02-01',1000,2,now())`,
    );
    await db.exec(
      `INSERT INTO usage_daily (id,tenant_id,project_id,kind,credential_source,day,quantity,cost_usd,updated_at)
       VALUES ('uPlat','tA',NULL,'LLM_INPUT_TOKENS','PLATFORM','2026-02-01',1000,1,now())`,
    );
    const bothSources = await q<{ c: number }>(
      `SELECT count(*)::int AS c FROM usage_daily
       WHERE tenant_id='tA' AND day='2026-02-01'`,
    );
    record('PLATFORM 与 BYO 可共存（不合并）', bothSources[0]?.c === 2, `${bothSources[0]?.c} 行`);

    await asSuper();

    for (const file of ['05_usage_daily_null_fix.sql', '07_credential_source_billing.sql']) {
      await db.exec(readFileSync(join(sqlDir, file), 'utf8'));
    }
    const replayed = await q<{ credential_source: string; cost: string }>(
      `SELECT credential_source::text, cost_usd::text AS cost
       FROM usage_daily WHERE tenant_id='tA' AND day='2026-02-01' ORDER BY credential_source`,
    );
    const costs = new Map(replayed.map((row) => [row.credential_source, Number(row.cost)]));
    record(
      '重放 SQL 保留 BYO 与平台成本',
      costs.get('PLATFORM') === 1 && costs.get('BYO') === 2,
      JSON.stringify(replayed),
    );

    record('FORCE RLS 覆盖表数', (rlsTables[0]?.c ?? 0) >= 20, `${rlsTables[0]?.c} 张表`);

    // -----------------------------------------------------------------------
    // 7. 向量维度守卫（ADR-013）
    //
    // 这一组检查覆盖一个被真实数据库验证发现的缺陷：
    //   KnowledgeBase.dimensions 可配置，但 document_chunks.embedding 写死 1536。
    //   配置成 3072 时嵌入成功、写库失败，文档永久停在 FAILED。
    // -----------------------------------------------------------------------
    console.log('\n— 向量维度守卫 —');

    const platformDims = await q<{ d: number }>(`SELECT app.embedding_dimensions() AS d`);
    record('平台维度常量存在', platformDims[0]?.d === 1536, `${platformDims[0]?.d} 维`);

    // 维度常量必须与真实列类型一致，否则 schema 与 SQL 已经漂移
    const colDim = await q<{ d: number }>(
      `SELECT atttypmod AS d FROM pg_attribute
       WHERE attrelid='document_chunks'::regclass AND attname='embedding'`,
    );
    record(
      '列维度与常量一致',
      colDim[0]?.d === platformDims[0]?.d,
      `列=${colDim[0]?.d} 常量=${platformDims[0]?.d}`,
    );

    // CHECK 约束必须拒绝不支持的维度（在创建知识库时就失败，而不是入库时）
    await db.exec(`
      INSERT INTO tenants (id,slug,name,status,plan_tier,settings,created_at,updated_at)
      VALUES ('tDim','tdim','Dim','ACTIVE','FREE','{}',now(),now()) ON CONFLICT DO NOTHING;
      INSERT INTO projects (id,tenant_id,name,slug,status,settings,created_at,updated_at)
      VALUES ('pDim','tDim','PD','pd','ACTIVE','{}',now(),now()) ON CONFLICT DO NOTHING;
    `);

    let unsupportedRejected = false;
    try {
      await db.exec(
        `INSERT INTO knowledge_bases
           (id,tenant_id,project_id,name,embedding_model,dimensions,chunk_size,chunk_overlap,chunk_strategy,settings,created_at,updated_at)
         VALUES ('kb3072','tDim','pDim','K3072','text-embedding-3-large',3072,800,120,'recursive','{}',now(),now())`,
      );
    } catch {
      unsupportedRejected = true;
    }
    record(
      '不支持的维度被 CHECK 拒绝',
      unsupportedRejected,
      unsupportedRejected ? '3072 维被拒' : '居然允许了',
    );

    // 支持维度必须能创建
    let supportedAccepted = false;
    try {
      await db.exec(
        `INSERT INTO knowledge_bases
           (id,tenant_id,project_id,name,embedding_model,dimensions,chunk_size,chunk_overlap,chunk_strategy,settings,created_at,updated_at)
         VALUES ('kb1536','tDim','pDim','K1536','text-embedding-3-small',1536,800,120,'recursive','{}',now(),now())`,
      );
      supportedAccepted = true;
    } catch {
      supportedAccepted = false;
    }
    record('支持的维度可创建', supportedAccepted, supportedAccepted ? '1536 维通过' : '被误拒');

    // app.assert_embedding_dim() 供应用层调用，必须能明确报错
    let assertWorks = false;
    try {
      await db.exec(`SELECT app.assert_embedding_dim(3072)`);
    } catch {
      assertWorks = true;
    }
    record(
      'app.assert_embedding_dim 断言生效',
      assertWorks,
      assertWorks ? '3072 触发异常' : '未拦截',
    );
  } finally {
    await db.close();
  }

  // -------------------------------------------------------------------------
  // 汇总
  // -------------------------------------------------------------------------
  const failed = results.filter((r) => !r.pass);
  console.log(`\n${'─'.repeat(60)}`);
  console.log(
    `总计 ${results.length} 项，通过 ${results.length - failed.length}，失败 ${failed.length}`,
  );
  if (failed.length > 0) {
    console.log('\n失败项：');
    for (const f of failed) console.log(`  ❌ ${f.name}: ${f.detail}`);
    process.exit(1);
  }
  console.log('数据库层验证全部通过 ✅');
}

main().catch((error: unknown) => {
  console.error('\n验证脚本异常：', error);
  process.exit(1);
});
