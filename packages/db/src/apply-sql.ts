/**
 * 按顺序应用 prisma/sql 下的原生 SQL。
 *
 * 为什么需要这个脚本：Prisma 的 schema 语言表达不了
 *   - pgvector 的 HNSW 索引
 *   - tsvector 生成列
 *   - RLS 策略与 FORCE ROW LEVEL SECURITY
 *   - 触发器
 * 这些都必须用原生 SQL 维护，且要在 `prisma migrate` 之后执行。
 *
 * 每次部署按顺序重放。事务内设置 RLS 上下文，避免强制 RLS 过滤维护数据。
 */
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { prepareRuntimeRole, verifyRuntimeRole } from './runtime-role.js';

const here = dirname(fileURLToPath(import.meta.url));
const sqlDir = join(here, '..', 'prisma', 'sql');

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('[db:sql] DATABASE_URL is not set');
    process.exit(1);
  }

  const files = (await readdir(sqlDir)).filter((f) => f.endsWith('.sql')).sort();
  if (files.length === 0) {
    console.warn(`[db:sql] no .sql files found in ${sqlDir}`);
    return;
  }

  const client = new Client({ connectionString: url });
  const runtimeUrl = process.env.RUNTIME_DATABASE_URL;
  await client.connect();

  try {
    await client.query('BEGIN');
    await client.query(
      "SELECT pg_advisory_xact_lock(1869767268, 1), set_config('app.bypass_rls', 'on', true)",
    );
    for (const file of files) {
      const path = join(sqlDir, file);
      const sql = await readFile(path, 'utf8');
      const startedAt = Date.now();
      try {
        await client.query(sql);
        console.log(`[db:sql] ✓ ${file} (${Date.now() - startedAt}ms)`);
      } catch (error) {
        console.error(`[db:sql] ✗ ${file}`);
        console.error(error instanceof Error ? error.message : error);
        throw error;
      }
    }
    if (runtimeUrl) {
      await prepareRuntimeRole(client, runtimeUrl);
    }
    await client.query('COMMIT');
    if (runtimeUrl) {
      await verifyRuntimeRole(runtimeUrl);
    }
    console.log('[db:sql] all SQL applied');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
