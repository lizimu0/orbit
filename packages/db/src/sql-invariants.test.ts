import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * SQL 层的不变量检查（纯静态，不需要数据库）。
 *
 * 为什么值得写：数据库迁移脚本是本仓库**唯一无法用类型系统保护**的代码。
 * 一个错误的唯一约束不会让构建失败，只会在生产里静默算错账单。
 * 这些断言把「已经踩过的坑」固化成可执行的回归测试。
 */

const here = dirname(fileURLToPath(import.meta.url));
const prismaDir = join(here, '..', 'prisma');
const sqlDir = join(prismaDir, 'sql');
const schemaPath = join(prismaDir, 'schema.prisma');

function readSchema(): string {
  return readFileSync(schemaPath, 'utf8');
}

function readAllSql(): Array<{ name: string; content: string }> {
  return readdirSync(sqlDir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((name) => ({ name, content: readFileSync(join(sqlDir, name), 'utf8') }));
}

describe('Prisma schema 与 RLS 的一致性', () => {
  /** 取出所有带 tenantId 的 model 名（这些表必须有 RLS） */
  function tenantModels(): string[] {
    const schema = readSchema();
    const models: string[] = [];
    // 按 model 块切分，检查块内是否含 tenantId 字段
    const blocks = schema.split(/^model\s+/m).slice(1);
    for (const block of blocks) {
      const nameMatch = /^(\w+)\s*\{/m.exec(block);
      const name = nameMatch?.[1];
      if (!name) continue;
      const body = block.slice(0, block.indexOf('\n}'));
      if (/^\s*tenantId\s+String/m.test(body)) models.push(name);
    }
    return models;
  }

  /** schema 里 model 名 → 数据库表名（@@map） */
  function tableNameFor(model: string): string | null {
    const schema = readSchema();
    const re = new RegExp(`^model\\s+${model}\\s*\\{([\\s\\S]*?)^\\}`, 'm');
    const block = re.exec(schema)?.[1];
    if (!block) return null;
    const mapped = /@@map\("([^"]+)"\)/.exec(block)?.[1];
    return mapped ?? null;
  }

  it('RLS 覆盖了所有带 tenant_id 的表', () => {
    const rls = readAllSql().find((f) => f.name.includes('02_rls'));
    expect(rls).toBeDefined();
    const sql = rls?.content ?? '';

    // 收集 RLS 脚本里列出的表名
    const declared = new Set<string>();
    const arrayBlock = /tenant_tables text\[\] := ARRAY\[([\s\S]*?)\];/.exec(sql)?.[1] ?? '';
    for (const m of arrayBlock.matchAll(/'([a-z_]+)'/g)) {
      if (m[1]) declared.add(m[1]);
    }
    // tenants 表是单独处理的
    if (/ALTER TABLE tenants ENABLE ROW LEVEL SECURITY/.test(sql)) declared.add('tenants');

    const missing: string[] = [];
    // 有意的全局表白名单（理由见 02_rls.sql 头部注释）：
    //   Tenant      —— 按主键自隔离，单独策略
    //   User        —— 跨租户身份，登录前无租户上下文
    //   Session     —— 靠不可猜测的 token_hash 访问，登录前无租户上下文
    //   Plan        —— 平台配置，只读
    //   ModelPrice  —— 平台价格表，只读
    const GLOBAL_TABLES = new Set(['Tenant', 'User', 'Session', 'Plan', 'ModelPrice']);

    for (const model of tenantModels()) {
      if (GLOBAL_TABLES.has(model)) continue;
      const table = tableNameFor(model);
      if (!table) continue;
      if (!declared.has(table)) missing.push(`${model} (${table})`);
    }

    expect(missing, `以下表含 tenant_id 但缺少 RLS 策略：${missing.join(', ')}`).toEqual([]);
  });

  it('全局表必须有书面理由（防止将来随意扩大白名单）', () => {
    const sql = readAllSql().find((f) => f.name.includes('02_rls'))?.content ?? '';
    // 每个全局表都应在注释里被解释过
    for (const table of ['sessions', 'users', 'plans', 'model_prices']) {
      expect(sql, `02_rls.sql 未说明 ${table} 为何不做 RLS`).toContain(table);
    }
  });

  it('所有 RLS 表都使用了 FORCE ROW LEVEL SECURITY', () => {
    const sql = readAllSql().find((f) => f.name.includes('02_rls'))?.content ?? '';
    // 动态 DO 块里必须对每个表同时执行 ENABLE 与 FORCE
    expect(sql).toMatch(/ALTER TABLE %I ENABLE ROW LEVEL SECURITY/);
    expect(sql).toMatch(/ALTER TABLE %I FORCE ROW LEVEL SECURITY/);
  });

  it('审计日志与用量事实表被禁止修改（append-only 触发器）', () => {
    const sql = readAllSql().find((f) => f.name.includes('02_rls'))?.content ?? '';
    expect(sql).toMatch(
      /CREATE TRIGGER audit_logs_append_only[\s\S]*?BEFORE UPDATE OR DELETE ON audit_logs/,
    );
    expect(sql).toMatch(
      /CREATE TRIGGER usage_events_append_only[\s\S]*?BEFORE UPDATE OR DELETE ON usage_events/,
    );
  });
});

describe('可空列唯一约束（曾导致账单错误的真实 bug）', () => {
  const sqlFiles = readAllSql();

  it('usage_daily 存在 NULL-safe 唯一索引', () => {
    const found = sqlFiles.some((f) =>
      /CREATE UNIQUE INDEX[\s\S]*?usage_daily[\s\S]*?COALESCE\(project_id,\s*''\)/i.test(f.content),
    );
    expect(
      found,
      'usage_daily.project_id 可空，普通 UNIQUE(tenant,project,kind,day) 对 NULL 行失效，' +
        '必须用 COALESCE 表达式索引（见 05_usage_daily_null_fix.sql）',
    ).toBe(true);
  });

  it('model_routes 存在 NULL-safe 唯一索引', () => {
    const found = sqlFiles.some((f) =>
      /CREATE UNIQUE INDEX[\s\S]*?model_routes[\s\S]*?COALESCE\(project_id,\s*''\)/i.test(
        f.content,
      ),
    );
    expect(
      found,
      'model_routes.project_id 可空，同样需要 NULL-safe 唯一索引，否则同一别名可配出多条默认路由',
    ).toBe(true);
  });

  it('schema 中 projectId 确实是可空的（说明上述修复是必要的）', () => {
    const schema = readSchema();
    // 只要 projectId 仍可空，NULL-safe 索引就不是过度设计
    expect(schema).toMatch(/projectId\s+String\?\s+@map\("project_id"\)/);
  });
});

describe('凭据来源计费（曾导致 BYO 客户被重复收费的真实 bug）', () => {
  const sqlFiles = readAllSql();

  it('schema 定义了 CredentialSource 枚举', () => {
    const schema = readSchema();
    expect(schema, '缺少 CredentialSource 枚举，账单无法区分平台承担与客户自付').toMatch(
      /enum CredentialSource\s*\{[\s\S]*?PLATFORM[\s\S]*?BYO[\s\S]*?\}/,
    );
  });

  it('usage_events 与 usage_daily 都带 credentialSource', () => {
    const schema = readSchema();
    // 事实表与汇总表都要有：只有事实表的话账单汇总时拿不到来源
    const matches = schema.match(/credentialSource\s+CredentialSource/g) ?? [];
    expect(
      matches.length,
      'usage_events 与 usage_daily 都必须有 credentialSource 字段',
    ).toBeGreaterThanOrEqual(2);
  });

  it('usage_daily 的函数唯一索引包含 credential_source', () => {
    // 这是本 bug 的核心：索引不含来源维度时，PLATFORM 与 BYO 会被合并成一行，
    // 账单按「全部平台承担」收费 → BYO 客户被重复收钱。
    const found = sqlFiles.some((f) =>
      /CREATE UNIQUE INDEX[\s\S]*?usage_daily[\s\S]*?COALESCE\(project_id,\s*''\)[\s\S]*?credential_source[\s\S]*?day/i.test(
        f.content,
      ),
    );
    expect(
      found,
      'usage_daily 的唯一索引必须同时包含 COALESCE(project_id) 与 credential_source，' +
        '否则两种来源被合并、BYO 部分被重复收费（见 07_credential_source_billing.sql）',
    ).toBe(true);
  });

  it('schema 的唯一约束与 SQL 索引一致（两处必须同步）', () => {
    const schema = readSchema();
    // Prisma 侧约束变了但 SQL 索引没跟上 → ON CONFLICT 失效 → 汇总重复累加
    expect(schema).toMatch(/@@unique\(\[tenantId, projectId, kind, credentialSource, day\]\)/);
  });

  it('usage-rollup 的 ON CONFLICT 目标与索引完全一致', () => {
    const rollup = readFileSync(
      join(here, '..', '..', '..', 'apps', 'worker', 'src', 'processors', 'usage-rollup.ts'),
      'utf8',
    );
    // ON CONFLICT 的表达式必须与索引定义逐字一致，否则永不命中
    expect(
      rollup,
      'usage-rollup 的 ON CONFLICT 必须包含 credential_source，否则 ON CONFLICT 不命中',
    ).toMatch(
      /ON CONFLICT \(tenant_id, COALESCE\(project_id,\s*''\), kind, credential_source, day\)/,
    );
  });

  it('提供按来源拆分的视图（账单口径单一真相）', () => {
    const found = sqlFiles.some((f) =>
      /CREATE OR REPLACE VIEW app\.usage_cost_by_source/i.test(f.content),
    );
    expect(
      found,
      '账单/仪表盘/对账都要按来源拆分，三处各写 SQL 必然漂移，需要一个视图统一口径',
    ).toBe(true);
  });

  it('credentialSource 有默认值（历史数据兼容）', () => {
    const found = sqlFiles.some(
      (f) =>
        /ADD COLUMN IF NOT EXISTS credential_source[\s\S]*?DEFAULT 'PLATFORM'/i.test(f.content) ||
        /ALTER TABLE usage_daily[\s\S]*?credential_source[\s\S]*?DEFAULT 'PLATFORM'/i.test(
          f.content,
        ),
    );
    expect(
      found,
      '加字段前已存在的用量记录没有来源信息，必须默认 PLATFORM（与当时计费口径一致）',
    ).toBe(true);
  });
});

describe('索引脚本', () => {
  const sqlFiles = readAllSql();

  it('向量列使用 HNSW + cosine 距离', () => {
    const sql = readAllSql().find((f) => f.name.includes('03_indexes'))?.content ?? '';
    expect(sql).toMatch(/USING hnsw \(embedding vector_cosine_ops\)/);
    // 与检索 SQL 的 `<=>` 操作符必须一致，否则索引不被使用
    expect(sql).toMatch(/vector_cosine_ops/);
  });

  it('全文检索列是 tsvector 生成列并有 GIN 索引', () => {
    const sql = readAllSql().find((f) => f.name.includes('03_indexes'))?.content ?? '';
    expect(sql).toMatch(/content_tsv tsvector\s*\n?\s*GENERATED ALWAYS AS/);
    expect(sql).toMatch(/USING gin \(content_tsv\)/);
  });

  it('所有原生 SQL 都是幂等的（可重复执行）', () => {
    for (const file of sqlFiles) {
      // CREATE INDEX 必须带 IF NOT EXISTS；CREATE EXTENSION 同理
      const createIndexes = file.content.match(/CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/gi) ?? [];
      expect(
        createIndexes,
        `${file.name} 中有不带 IF NOT EXISTS 的 CREATE INDEX，重复执行会失败`,
      ).toEqual([]);

      const createExtensions = file.content.match(/CREATE EXTENSION (?!IF NOT EXISTS)/gi) ?? [];
      expect(createExtensions, `${file.name} 中有不带 IF NOT EXISTS 的 CREATE EXTENSION`).toEqual(
        [],
      );
    }
  });

  it('策略与触发器在重建前先 DROP，保证可重复执行', () => {
    const sql = readAllSql().find((f) => f.name.includes('02_rls'))?.content ?? '';
    expect(sql).toMatch(/DROP POLICY IF EXISTS/);
    expect(sql).toMatch(/DROP TRIGGER IF EXISTS/);
  });
});

describe('向量维度守卫（ADR-013）', () => {
  const sqlFiles = readAllSql();

  it('存在平台维度常量函数', () => {
    const found = sqlFiles.some((f) => /app\.embedding_dimensions\(\)/.test(f.content));
    expect(found, '缺少 app.embedding_dimensions()，维度会散落在多处').toBe(true);
  });

  it('knowledge_bases 有维度 CHECK 约束', () => {
    const found = sqlFiles.some(
      (f) =>
        /knowledge_bases_dimensions_supported/.test(f.content) &&
        /CHECK\s*\(\s*dimensions\s*=\s*app\.embedding_dimensions\(\)/.test(f.content),
    );
    expect(found, 'knowledge_bases.dimensions 必须受 CHECK 约束，否则可配置成列不支持的维度').toBe(
      true,
    );
  });

  it('schema 里的 vector(N) 与 SQL 中的常量一致', () => {
    const schema = readSchema();
    const schemDim = /vector\((\d+)\)/.exec(schema)?.[1];
    expect(schemDim, 'schema 中找不到 vector(N) 维度').toBeDefined();

    // 从 SQL 里抠出常量值
    const guard = sqlFiles.find((f) => f.name.includes('06_embedding'))?.content ?? '';
    const sqlDim = /app\.embedding_dimensions\(\)\s*RETURNS\s+int[\s\S]*?SELECT\s+(\d+)/i.exec(
      guard,
    )?.[1];
    expect(sqlDim, 'SQL 中找不到维度常量').toBeDefined();
    expect(sqlDim, 'schema 与 SQL 的维度定义已漂移，运行时必然失败').toBe(schemDim);
  });

  it('提供应用层可调用的维度断言函数', () => {
    // 触发器拿不到机会（pgvector 在 typmod 阶段就报错），所以必须有应用层可调函数
    const found = sqlFiles.some((f) =>
      /app\.assert_embedding_dim\(\s*dims\s+int\s*\)/.test(f.content),
    );
    expect(found, '缺少 app.assert_embedding_dim()，应用层无法给出可读错误').toBe(true);
  });

  it('共享维度常量与 schema 一致', () => {
    // 常量已从 worker 提升到 @orbit/config（api 与 worker 共用）。
    // 此前两边各有一份字面量，改一处漏一处会导致
    // 「入库 1536、查询 1024」这种静默错误 —— 向量维度不匹配时
    // 相似度计算完全无意义，但不会报错。
    const configSrc = readFileSync(
      join(here, '..', '..', '..', 'packages', 'config', 'src', 'constants.ts'),
      'utf8',
    );
    const configDim = /PLATFORM_EMBEDDING_DIMENSIONS\s*=\s*(\d+)/.exec(configSrc)?.[1];
    expect(configDim, 'config 里找不到 PLATFORM_EMBEDDING_DIMENSIONS').toBeDefined();

    const schemaDim = /vector\((\d+)\)/.exec(readSchema())?.[1];
    expect(configDim, 'config 与 schema 的维度定义已漂移').toBe(schemaDim);
  });

  it('消费方从 config 引入，不再各自硬编码', () => {
    // 确保没有人又写了一份 `const PLATFORM_EMBEDDING_DIMENSIONS = 1536`
    const consumers = [
      ['apps', 'worker', 'src', 'processors', 'document-ingest.ts'],
      ['apps', 'api', 'src', 'modules', 'chat', 'service.ts'],
      ['apps', 'worker', 'src', 'processors', 'agent-run.ts'],
    ];

    for (const parts of consumers) {
      const src = readFileSync(join(here, '..', '..', '..', ...parts), 'utf8');
      const path = parts.join('/');

      // 必须从 @orbit/config 引入
      expect(src, `${path} 应从 @orbit/config 引入维度常量`).toMatch(
        /PLATFORM_EMBEDDING_DIMENSIONS[^;]*from '@orbit\/config'/,
      );

      // 且不能再有本地赋值
      expect(
        /PLATFORM_EMBEDDING_DIMENSIONS\s*=\s*\d+/.test(src),
        `${path} 不应再硬编码维度（会与 config 漂移）`,
      ).toBe(false);
    }
  });
});

describe('套餐种子数据', () => {
  it('四个档位都有定义', () => {
    const sql = readAllSql().find((f) => f.name.includes('04_plans'))?.content ?? '';
    for (const tier of ['FREE', 'PRO', 'TEAM', 'ENTERPRISE']) {
      expect(sql, `缺少 ${tier} 档位`).toContain(`'${tier}'`);
    }
  });

  it('使用 ON CONFLICT 保证可重复执行', () => {
    const sql = readAllSql().find((f) => f.name.includes('04_plans'))?.content ?? '';
    expect(sql).toMatch(/ON CONFLICT \(tier\)/);
  });

  it('**不能**用 DO UPDATE —— 会覆盖管理员在后台改的套餐', () => {
    // 这是真实 bug 的防回归：
    //   早期用 ON CONFLICT DO UPDATE，每次重新部署都会把管理员
    //   在 /v1/admin/plans 里改的价格/限额覆盖回基线，
    //   而且**不会有任何报错** —— 客户发现套餐莫名恢复原价。
    //
    //   正确行为：首次插入（DO NOTHING），后续同步走专门的脚本。
    const sql = readAllSql().find((f) => f.name.includes('04_plans'))?.content ?? '';
    expect(sql, '04_plans.sql 不能用 ON CONFLICT DO UPDATE（会覆盖管理端的修改）').not.toMatch(
      /ON CONFLICT \(tier\)\s+DO UPDATE/,
    );
    expect(sql).toMatch(/ON CONFLICT \(tier\)\s+DO NOTHING/);
  });

  it('ENTERPRISE 的月费为 NULL（走商务合同）', () => {
    const sql = readAllSql().find((f) => f.name.includes('04_plans'))?.content ?? '';
    expect(sql).toMatch(/NULL,\s*\n\s*false/);
  });
});
