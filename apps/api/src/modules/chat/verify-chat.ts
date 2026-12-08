/**
 * 问答链路端到端测试（不需要 Docker / 真实模型 API）。
 *
 * 用 PGlite（真实 PostgreSQL）+ 假模型网关，跑通真实的 `runChat()`：
 *   检索 → 拼 prompt → 流式生成 → 落库 → 计费
 *
 * 为什么需要它：单元测试只验证了事件编排的**形状**，
 * 但真正会出问题的是「真实 Prisma 调用 + 真实 SQL + 真实事件流」的组合。
 * 例如注入点缺失时，代码会去连真实数据库——这个坑只有端到端测试能抓到。
 *
 * 用法：pnpm --filter @orbit/api verify:chat
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..', '..', '..');
const dbPkg = join(repoRoot, 'packages', 'db');

type Check = { name: string; pass: boolean; detail: string };
const results: Check[] = [];
const record = (name: string, pass: boolean, detail = ''): void => {
  results.push({ name, pass, detail });
  console.log(`${pass ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
};

/** PGlite 不提供的扩展；移除不影响被验证的逻辑 */
function sanitize(sql: string): string {
  return sql
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(
      /CREATE EXTENSION IF NOT EXISTS "(pg_trgm|pgcrypto|pg_stat_statements)";/gi,
      '-- skipped',
    )
    .replace(/CREATE INDEX[^;]*gin_trgm_ops[^;]*;/gi, '-- skipped');
}

async function main(): Promise<void> {
  // service.ts 导入时会校验环境变量（启动即失败），这里提供测试用值
  process.env.DATABASE_URL ??= 'postgresql://verify:verify@127.0.0.1:1/verify';
  process.env.JWT_ACCESS_SECRET ??= 'verify_access_secret_at_least_32_characters_long';
  process.env.JWT_REFRESH_SECRET ??= 'verify_refresh_secret_at_least_32_characters_long';
  process.env.NODE_ENV ??= 'test';
  process.env.LOG_LEVEL ??= 'error';

  const { PGlite } = (await import('@electric-sql/pglite')) as unknown as {
    PGlite: new (opts: { extensions: Record<string, unknown> }) => Promise<PGliteLike>;
  };
  const { vector } = (await import('@electric-sql/pglite-pgvector')) as unknown as {
    vector: Record<string, unknown>;
  };

  const db = await new PGlite({ extensions: { vector } });

  // 建库：Prisma DDL + 全部原生 SQL
  try {
    const dbRequire = createRequire(join(dbPkg, 'package.json'));
    const prismaManifest = dbRequire.resolve('prisma/package.json');
    const { bin } = dbRequire(prismaManifest) as { bin: { prisma: string } };
    const ddl = execFileSync(
      process.execPath,
      [
        join(dirname(prismaManifest), bin.prisma),
        'migrate',
        'diff',
        '--from-empty',
        '--to-schema-datamodel',
        join(dbPkg, 'prisma', 'schema.prisma'),
        '--script',
      ],
      { encoding: 'utf8', cwd: dbPkg },
    );
    await db.exec(sanitize(ddl));

    const sqlDir = join(dbPkg, 'prisma', 'sql');
    for (const file of readdirSync(sqlDir)
      .filter((f) => f.endsWith('.sql'))
      .sort()) {
      await db.exec(sanitize(readFileSync(join(sqlDir, file), 'utf8')));
    }

    // 造数据：一个租户 / 项目 / 知识库 / 文档 / chunk（1536 维，与平台一致）
    const dense = (head: number[]): number[] => {
      const v = new Array(1536).fill(0);
      head.forEach((x, i) => {
        v[i] = x;
      });
      return v;
    };

    await db.exec(`
      INSERT INTO tenants (id,slug,name,status,plan_tier,settings,created_at,updated_at)
      VALUES ('tA','ta','A','ACTIVE','FREE','{}',now(),now());
      INSERT INTO projects (id,tenant_id,name,slug,status,settings,created_at,updated_at)
      VALUES ('pA','tA','PA','pa','ACTIVE','{}',now(),now());
      INSERT INTO knowledge_bases
        (id,tenant_id,project_id,name,embedding_model,dimensions,chunk_size,chunk_overlap,chunk_strategy,settings,created_at,updated_at)
      VALUES ('kbA','tA','pA','KBA','m',1536,800,120,'recursive','{}',now(),now());
      INSERT INTO documents
        (id,tenant_id,project_id,knowledge_base_id,name,source_type,status,metadata,created_at,updated_at)
      VALUES ('dA','tA','pA','kbA','退款政策.pdf','UPLOAD','READY','{}',now(),now());
    `);
    await db.query(
      `INSERT INTO document_chunks
         (id,tenant_id,project_id,knowledge_base_id,document_id,ordinal,content,token_count,metadata,content_hash,embedding,created_at)
       VALUES ('c1','tA','pA','kbA','dA',0,$1,10,'{"page":3}','h1',$2::vector,now())`,
      ['退款政策：七天无理由退货。', `[${dense([1, 0, 0]).join(',')}]`],
    );

    // 记录落库副作用（用一个最小的假 Prisma 替代真实连接）
    const created = {
      messages: [] as Array<{ role: string; content?: string }>,
      runs: [] as Array<Record<string, unknown>>,
      usage: [] as Array<{
        idempotencyKey: string;
        kind?: string;
        quantity?: number;
        costUsd?: number;
        unitCostUsd?: number;
        metadata?: unknown;
      }>,
    };
    let seq = 0;
    const nextId = (prefix: string): string => `${prefix}_${++seq}`;

    const fakeTx = {
      conversation: {
        async findFirst() {
          return null;
        },
        async create() {
          return { id: nextId('conv') };
        },
      },
      message: {
        async create({ data }: { data: { role: string } }) {
          created.messages.push(data);
          return { id: nextId('msg') };
        },
        async createMany({ data }: { data: Array<{ role: string }> }) {
          created.messages.push(...data);
          return { count: data.length };
        },
      },
      run: {
        async create({ data }: { data: Record<string, unknown> }) {
          const id = nextId('run');
          created.runs.push({ id, ...data });
          return { id };
        },
        async update({ where, data }: { where: { id: string }; data: Record<string, unknown> }) {
          const row = created.runs.find((r) => r.id === where.id);
          if (row) Object.assign(row, data);
          return row;
        },
      },
      usageEvent: {
        async createMany({ data }: { data: Array<{ idempotencyKey: string }> }) {
          created.usage.push(...data);
          return { count: data.length };
        },
      },
      async $queryRawUnsafe(sql: string, ...params: unknown[]) {
        return (await db.query(sql, params as never[])).rows;
      },
      async $executeRawUnsafe(sql: string, ...params: unknown[]) {
        await db.query(sql, params as never[]);
        return 1;
      },
    };

    const fakeGateway = {
      listAliases: () => ['smart'],
      async complete() {
        throw new Error('unused');
      },
      async *stream() {
        const meta = {
          alias: 'smart',
          provider: 'openai' as const,
          model: 'gpt-4o-mini',
          credentialLabel: 'platform:openai',
        };
        yield { type: 'text' as const, delta: '根据', ...meta };
        yield { type: 'text' as const, delta: '退款政策', ...meta };
        yield { type: 'usage' as const, usage: { inputTokens: 120, outputTokens: 18 }, ...meta };
      },
      async embed(_alias: string, input: string[]) {
        return {
          model: 'emb',
          embeddings: input.map(() => dense([1, 0, 0])),
          usage: { inputTokens: 5 },
          costUsd: 0,
        };
      },
    };

    // 装载真实的 chat service
    const svc = (await import(pathToFileURL(join(here, 'service.ts')).href)) as {
      __setChatDepsForTests: (deps: unknown) => void;
      runChat: (
        input: unknown,
        ctx: unknown,
      ) => AsyncGenerator<{
        type: string;
        delta?: string;
        citations?: unknown[];
        inputTokens?: number;
      }>;
    };

    svc.__setChatDepsForTests({
      gateway: fakeGateway,
      // 注入固定价格：lookupPrice 走 withBypass（绑定模块级 prisma），
      // 无法指向 PGlite。注入后既验证了「计费事实被写入」，
      // 又能验证成本金额是否算对。
      priceResolver: async () => ({ inputPerMtok: 3, outputPerMtok: 15 }),
      tenantRunner: async (_tenantId: string, fn: (tx: unknown) => Promise<unknown>) => fn(fakeTx),
    });

    const events: Array<{
      type: string;
      delta?: string;
      citations?: unknown[];
      inputTokens?: number;
    }> = [];
    for await (const event of svc.runChat(
      {
        messages: [{ role: 'user', content: '退款要几天' }],
        knowledgeBaseIds: ['kbA'],
        route: 'smart',
        stream: true,
        projectId: 'pA',
      },
      { tenantId: 'tA', projectId: 'pA', userId: 'u1' },
    )) {
      events.push(event);
    }

    const types = events.map((e) => e.type);

    console.log('\n— 事件序列 —');
    console.log(`  ${types.join(' → ')}`);
    record('事件序列完整', types[0] === 'start' && types.at(-1) === 'done', types.join('→'));
    record(
      'citations 在首个 token 之前',
      types.indexOf('citations') !== -1 && types.indexOf('citations') < types.indexOf('token'),
      '',
    );

    const answer = events
      .filter((e) => e.type === 'token')
      .map((e) => e.delta ?? '')
      .join('');
    record('回答文本被完整拼接', answer === '根据退款政策', JSON.stringify(answer));

    const citation = (
      events.find((e) => e.type === 'citations')?.citations as
        | Array<Record<string, unknown>>
        | undefined
    )?.[0];
    record(
      '引用来自真实检索结果',
      citation?.chunkId === 'c1' && citation?.documentName === '退款政策.pdf',
      `${String(citation?.chunkId)} / ${String(citation?.documentName)} / page=${String(citation?.page)}`,
    );

    console.log('\n— 落库与计费 —');
    record(
      '用户与助手消息都已落库',
      created.messages.length === 2 &&
        created.messages[0]?.role === 'USER' &&
        created.messages[1]?.role === 'ASSISTANT',
      created.messages.map((m) => m.role).join(','),
    );
    record(
      'run 状态为 SUCCEEDED 且记录 token',
      created.runs[0]?.status === 'SUCCEEDED' && created.runs[0]?.inputTokens === 120,
      `status=${String(created.runs[0]?.status)} inTok=${String(created.runs[0]?.inputTokens)}`,
    );
    record(
      '计费事实写入且带幂等键',
      created.usage.length >= 2 &&
        created.usage.every(
          (u) => typeof u.idempotencyKey === 'string' && u.idempotencyKey.length > 0,
        ),
      `${created.usage.length} 条: ${created.usage.map((u) => u.kind).join(',')}`,
    );

    // 成本必须真实计算，而不是写死 0（本轮改动的核心目标）
    const inputRow = created.usage.find((u) => u.kind === 'LLM_INPUT_TOKENS');
    const outputRow = created.usage.find((u) => u.kind === 'LLM_OUTPUT_TOKENS');
    // 注入价格：input 3 USD/1M, output 15 USD/1M；用量 120 / 18
    // 期望：120 * 0.000003 = 0.00036，18 * 0.000015 = 0.00027
    const expectedInput = 0.00036;
    const expectedOutput = 0.00027;
    record(
      '输入成本按价格表计算（不再是写死的 0）',
      Math.abs(Number(inputRow?.costUsd ?? 0) - expectedInput) < 1e-9,
      `实际=${String(inputRow?.costUsd)} 期望=${expectedInput}`,
    );
    record(
      '输出成本按价格表计算',
      Math.abs(Number(outputRow?.costUsd ?? 0) - expectedOutput) < 1e-9,
      `实际=${String(outputRow?.costUsd)} 期望=${expectedOutput}`,
    );
    record(
      'unitCostUsd 是每 token 单价（非每百万）',
      Math.abs(Number(inputRow?.unitCostUsd ?? 0) - 0.000003) < 1e-12,
      `实际=${String(inputRow?.unitCostUsd)}`,
    );

    // 幂等键必须是 run 维度：重试同一次 run 不会重复计费
    const keys = created.usage.map((u) => u.idempotencyKey).sort();
    /**
     * 幂等键的语义：每个事件唯一、都以 `run:` 开头、且**互不重复**。
     *
     * 早期断言写死 `length === 2`（只有 input + output）。
     * 加入 `LLM_CACHED_TOKENS` 与 `EMBEDDING_TOKENS` 之后事件变多 ——
     * 断言应表达"键唯一且格式正确"，而不是绑定具体条数。
     */
    record(
      '幂等键按 run 维度（重试不重复计费）',
      keys.length >= 2 &&
        new Set(keys).size === keys.length &&
        keys.every((k) => k.startsWith('run:')),
      `${keys.length} 个键，去重后 ${new Set(keys).size} 个`,
    );

    /**
     * 新增断言：RAG 查询的 embedding 必须真的入账（P2-d）。
     *
     * 这是本轮修复的核心之一：每次检索都要把问题转向量，
     * 早期这部分成本完全没记，平台白扛。
     */
    const embeddingRow = created.usage.find((u) => u.kind === 'EMBEDDING_TOKENS');
    record(
      'RAG 查询的 embedding 已入账（P2-d）',
      embeddingRow !== undefined,
      embeddingRow ? `${embeddingRow.quantity} tokens` : '未找到 EMBEDDING_TOKENS 事件',
    );

    /**
     * 新增断言：缓存部分若存在，必须单独成事件（P2-e）。
     *
     * 缓存命中通常便宜 10 倍，混进 LLM_INPUT_TOKENS 会按全价收。
     * 这个用例的 mock 不返回 cachedInputTokens，所以只验证"不混淆"：
     * 若出现 LLM_CACHED_TOKENS，它必须与 INPUT 不同键。
     */
    const cachedRow = created.usage.find((u) => u.kind === 'LLM_CACHED_TOKENS');
    record(
      '缓存 token 若存在则单独计价（P2-e）',
      cachedRow === undefined ||
        (cachedRow.idempotencyKey !== inputRow?.idempotencyKey && (cachedRow.quantity ?? 0) > 0),
      cachedRow ? `${cachedRow.quantity} cached tokens，独立事件` : '本用例无缓存命中（符合预期）',
    );
  } finally {
    await db.close();
  }

  const failed = results.filter((r) => !r.pass);
  console.log(`\n${'─'.repeat(60)}`);
  console.log(
    `总计 ${results.length} 项，通过 ${results.length - failed.length}，失败 ${failed.length}`,
  );
  if (failed.length > 0) process.exit(1);
  console.log('问答链路端到端验证通过 ✅');
}

interface PGliteLike {
  close(): Promise<void>;
  exec(sql: string): Promise<unknown>;
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

main().catch((error: unknown) => {
  console.error('\n验证脚本异常：', error);
  process.exit(1);
});
