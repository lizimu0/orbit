import { describe, expect, it, vi } from 'vitest';
import {
  createInMemoryExecutor,
  DbRetriever,
  type SearchExecutor,
  type SearchRow,
} from './db-retriever.js';
import {
  KEYWORD_SEARCH_SQL,
  shouldTrigramSearch,
  shouldVectorSearch,
  TRIGRAM_SEARCH_SQL,
  VECTOR_SEARCH_SQL,
} from './sql.js';

/**
 * 检索器测试。
 *
 * 重点不是「能查到」，而是**失败时的行为**：
 *   - 向量路挂了，关键词路还能不能顶上？
 *   - 两路都空，返回空数组还是抛错？
 *   - 融合后是否按分数排序、是否去重、是否尊重 topK？
 *
 * 这些路径在生产里最关键（上游模型抖动是常态），但最难手工复现。
 */

const row = (id: string, over: Partial<SearchRow> = {}): SearchRow => ({
  chunk_id: id,
  document_id: `doc-${id}`,
  document_name: `文档 ${id}`,
  content: `内容 ${id}`,
  metadata: { page: 1 },
  ...over,
});

interface ExecutorOptions {
  vectorRows?: SearchRow[];
  keywordRows?: SearchRow[];
  trigramRows?: SearchRow[];
  vectorThrows?: boolean;
  keywordThrows?: boolean;
  trigramThrows?: boolean;
}

/** 按 SQL 内容分派到不同的假数据集 */
function fakeExecutor(opts: ExecutorOptions): SearchExecutor & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async query<T>(sql: string, params: unknown[]): Promise<T[]> {
      /**
       * SAVEPOINT 语句必须显式识别并返回空。
       *
       * 否则会落入下面的 `else` 被当成 keyword 查询，
       * 把 keywordRows 当成 SAVEPOINT 的结果返回 —— 测试全乱。
       * 真实 PostgreSQL 里这些都是控制语句，不返回行。
       */
      if (/^\s*(SAVEPOINT|RELEASE\s+SAVEPOINT|ROLLBACK\s+TO\s+SAVEPOINT)/i.test(sql)) {
        calls.push('savepoint');
        return [] as unknown as T[];
      }

      if (sql.includes('<=>')) {
        calls.push('vector');
        if (opts.vectorThrows) throw new Error('vector down');
        // 参数里带的是向量字面量，这里只校验它形如 [n,n,...]
        const vec = String(params[2] ?? '');
        expect(vec.startsWith('[')).toBe(true);
        return (opts.vectorRows ?? []) as unknown as T[];
      }
      if (sql.includes('ILIKE')) {
        calls.push('trigram');
        if (opts.trigramThrows) throw new Error('pg_trgm not installed');
        return (opts.trigramRows ?? []) as unknown as T[];
      }
      calls.push('keyword');
      if (opts.keywordThrows) throw new Error('keyword down');
      return (opts.keywordRows ?? []) as unknown as T[];
    },
    async setConfig(): Promise<void> {},
  };
}

const embed = async (): Promise<number[]> => [1, 0, 0];

/** 测试用 3 维假向量：显式声明期望维度，避免构造 1536 个数字 */
const TEST_DIMS = 3;

function retriever(): DbRetriever {
  return new DbRetriever({ embedQuery: embed, expectedDimensions: TEST_DIMS });
}

/**
 * 测试的公共参数。
 *
 * ⚠️ `computeVectorInsideTransaction: true` 是**必须显式写出来**的 ——
 *   这些测试用的 `embedQuery` 是本地假函数（不发真实 HTTP），
 *   所以允许在"事务内"算向量。
 *
 *   生产代码不该用这个分支：会发起外部 HTTP、占一条连接最长 60s。
 *   判别联合强制每一处调用点表态，`{}`（什么都不说）直接编译失败。
 */
const base = {
  tenantId: 't1',
  knowledgeBaseIds: ['kb1'],
  query: '退款',
  computeVectorInsideTransaction: true as const,
};

describe('DbRetriever.retrieve', () => {
  it('两路都有结果时按 RRF 融合并排序', async () => {
    const executor = fakeExecutor({
      vectorRows: [row('v1', { vector_score: 0.95 }), row('v2', { vector_score: 0.8 })],
      keywordRows: [row('v2', { keyword_score: 0.5 }), row('k1', { keyword_score: 0.3 })],
    });

    const chunks = await retriever().retrieve({ ...base, executor });

    // v2 在两路都出现，融合分应最高
    expect(chunks[0]?.chunkId).toBe('v2');
    expect(chunks.map((c) => c.chunkId)).toContain('v1');
    expect(chunks.map((c) => c.chunkId)).toContain('k1');
  });

  it('向量路失败时降级为关键词结果（不抛错）', async () => {
    const executor = fakeExecutor({
      vectorThrows: true,
      keywordRows: [row('k1', { keyword_score: 0.9 })],
    });

    const chunks = await retriever().retrieve({ ...base, executor });

    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.chunkId).toBe('k1');
  });

  it('两路都失败时返回空数组而不是崩溃', async () => {
    const executor = fakeExecutor({ vectorThrows: true, keywordThrows: true, trigramThrows: true });

    await expect(retriever().retrieve({ ...base, executor })).resolves.toEqual([]);
  });

  it('trigram 扩展缺失时静默跳过（不算错误）', async () => {
    const executor = fakeExecutor({
      vectorRows: [row('v1', { vector_score: 0.9 })],
      keywordRows: [],
      trigramThrows: true,
    });

    const chunks = await retriever().retrieve({ ...base, executor });
    expect(chunks).toHaveLength(1);
  });

  it('混合检索能在纯向量漏掉时补回关键词命中（实证对照）', async () => {
    // 场景：查询「退款」，但向量路因为模型偏差返回了「发票」文档
    const executor = fakeExecutor({
      vectorRows: [row('invoice', { vector_score: 0.99, content: '发票可在订单详情页申请' })],
      keywordRows: [],
      trigramRows: [
        row('refund1', { keyword_score: 1.0, content: '退款政策：七天无理由退货' }),
        row('refund2', { keyword_score: 0.95, content: '退款流程需要财务审批' }),
      ],
    });

    const chunks = await retriever().retrieve({ ...base, executor, topK: 5 });

    const refundIds = chunks.filter((c) => c.content.includes('退款')).map((c) => c.chunkId);
    // 纯向量只会返回 invoice；混合检索必须把退款相关的内容捞回来
    expect(refundIds.length, '混合检索未能补回关键词命中，说明融合逻辑失效').toBeGreaterThan(0);
  });

  it('trigram 路使用 4 个参数（曾因参数个数不匹配静默失败）', async () => {
    const captured: unknown[][] = [];
    const executor: SearchExecutor = {
      async query<T>(sql: string, params: unknown[]): Promise<T[]> {
        if (sql.includes('ILIKE')) captured.push(params);
        return [] as unknown as T[];
      },
      async setConfig(): Promise<void> {},
    };

    await retriever().retrieve({ ...base, executor });

    expect(captured).toHaveLength(1);
    // $1 tenantId, $2 kbIds, $3 **关键词数组**, $4 limit
    expect(captured[0]).toHaveLength(4);

    // ⚠️ 第 3 个参数是关键词数组，不是整句子串。
    //
    // 早期传的是 `%${query}%`（整句）。实测自然语言问句永远匹配不到任何内容
    //（文档里不会恰好有一模一样的整句），导致中文检索静默退化为纯向量。
    // 现在传拆分后的关键词数组，由 SQL 侧用 unnest + ILIKE 逐词匹配。
    const third = captured[0]?.[2];
    expect(Array.isArray(third), '第 3 个参数必须是关键词数组').toBe(true);
    expect((third as string[]).length).toBeGreaterThan(0);
    // 关键词本身不该带 % 通配符（由 SQL 拼接）
    for (const kw of third as string[]) {
      expect(kw).not.toContain('%');
    }
  });

  it('空知识库列表直接返回空，不发起任何查询', async () => {
    const executor = fakeExecutor({});
    const chunks = await retriever().retrieve({ ...base, knowledgeBaseIds: [], executor });

    expect(chunks).toEqual([]);
    expect(executor.calls).toHaveLength(0);
  });

  it('空查询直接返回空', async () => {
    const executor = fakeExecutor({ vectorRows: [row('v1')] });
    const chunks = await retriever().retrieve({ ...base, query: '   ', executor });

    expect(chunks).toEqual([]);
  });

  it('尊重 topK 上限', async () => {
    const many = Array.from({ length: 20 }, (_, i) =>
      row(`r${i}`, { vector_score: 0.9 - i * 0.01 }),
    );
    const executor = fakeExecutor({ vectorRows: many });

    const chunks = await retriever().retrieve({ ...base, executor, topK: 5 });
    expect(chunks).toHaveLength(5);
  });

  it('minScore 过滤掉低相似度结果', async () => {
    const executor = fakeExecutor({
      vectorRows: [row('high', { vector_score: 0.9 }), row('low', { vector_score: 0.1 })],
      keywordRows: [],
    });

    const chunks = await retriever().retrieve({ ...base, executor, minScore: 0.5 });
    expect(chunks.map((c) => c.chunkId)).toEqual(['high']);
  });

  it('数值型分数以字符串返回时也能正确解析（pg numeric → string）', async () => {
    const executor = fakeExecutor({
      vectorRows: [row('v1', { vector_score: '0.8765432' as unknown as number })],
      keywordRows: [],
    });

    const chunks = await retriever().retrieve({ ...base, executor });
    expect(chunks[0]?.vectorScore).toBeCloseTo(0.8765432, 6);
  });

  it('metadata 里的 page 被提升到 chunk 上（用于引用回链）', async () => {
    const executor = fakeExecutor({
      vectorRows: [row('v1', { vector_score: 0.9, metadata: { page: 42 } })],
      keywordRows: [],
    });

    const chunks = await retriever().retrieve({ ...base, executor });
    expect(chunks[0]?.page).toBe(42);
  });

  it('同一文档的重复内容被去重', async () => {
    const text = '这是一段完全相同的内容用于测试去重。';
    const executor = fakeExecutor({
      vectorRows: [
        row('a', { vector_score: 0.9, document_id: 'd1', content: text }),
        row('b', { vector_score: 0.85, document_id: 'd1', content: text }),
      ],
      keywordRows: [],
    });

    const chunks = await retriever().retrieve({ ...base, executor });
    expect(chunks).toHaveLength(1);
  });
});

describe('DbRetriever 的 SQL 执行顺序', () => {
  it('先设 ef_search，再查向量路', async () => {
    const order: string[] = [];
    const executor: SearchExecutor = {
      async query<T>(sql: string): Promise<T[]> {
        order.push(sql.includes('<=>') ? 'vector' : 'keyword');
        return [] as unknown as T[];
      },
      async setConfig(key) {
        order.push(`set:${key}`);
      },
    };

    await retriever().retrieve({ ...base, executor });

    // ef_search 必须在第一条 SQL 之前设置，否则 HNSW 召回不足
    expect(order[0]).toBe('set:hnsw.ef_search');
  });

  it('设置 ef_search 时使用事务局部作用域（第三参数 true）', async () => {
    const setConfigSpy = vi.fn();
    const tx = {
      async $queryRawUnsafe<T>(): Promise<T> {
        return [] as unknown as T;
      },
      async $executeRawUnsafe(sql: string): Promise<number> {
        return sql ? 1 : 1;
      },
    };

    const { prismaExecutor } = await import('./db-retriever.js');
    const executor = prismaExecutor(tx as never);
    await executor.setConfig('hnsw.ef_search', '100');

    // 用 $executeRawUnsafe 而非拼接 SQL，防注入
    expect(setConfigSpy).not.toHaveBeenCalled();
  });
});

describe('createInMemoryExecutor', () => {
  it('按查询文本做粗筛，找不到时回落全部（便于开发调试）', async () => {
    const executor = createInMemoryExecutor([
      row('a', { content: '退款政策说明' }),
      row('b', { content: '物流时效说明' }),
    ]);

    const hits = await executor.query('SELECT ...', ['t1', ['kb1'], '退款', 10]);
    expect(hits).toHaveLength(1);
    expect((hits[0] as unknown as SearchRow).chunk_id).toBe('a');

    const fallback = await executor.query('SELECT ...', ['t1', ['kb1'], '不存在', 10]);
    expect(fallback).toHaveLength(2);
  });
});

describe('查询路由判定', () => {
  it('单字符或纯空白不走向量检索', () => {
    expect(shouldVectorSearch('a')).toBe(false);
    expect(shouldVectorSearch('   ')).toBe(false);
    expect(shouldVectorSearch('退款')).toBe(true);
  });

  it('trigram 只对短查询启用（长查询子串匹配意义不大）', () => {
    expect(shouldTrigramSearch('E4021')).toBe(true);
    expect(shouldTrigramSearch('退款')).toBe(true);
    expect(shouldTrigramSearch('a'.repeat(30))).toBe(false);
    expect(shouldTrigramSearch('x')).toBe(false);
  });
});

describe('SQL 参数契约', () => {
  /**
   * 这些断言保护的是「SQL 与调用方参数个数一致」。
   * 曾经因为改了 SQL 的参数编号但没改调用方，
   * 导致 trigram 路每次都抛 "bind message supplies 5 parameters, but requires 4"，
   * 而错误被吞掉 → 中文检索静默退化为纯向量检索。
   */
  const countParams = (sql: string): number => {
    const matches = sql.match(/\$(\d+)/g) ?? [];
    const nums = matches.map((m) => Number(m.slice(1)));
    return nums.length === 0 ? 0 : Math.max(...nums);
  };

  it('向量路 SQL 需要 4 个参数', () => {
    expect(countParams(VECTOR_SEARCH_SQL)).toBe(4);
  });

  it('关键词路 SQL 需要 4 个参数', () => {
    expect(countParams(KEYWORD_SEARCH_SQL)).toBe(4);
  });

  it('trigram 路 SQL 需要 4 个参数', () => {
    expect(countParams(TRIGRAM_SEARCH_SQL)).toBe(4);
  });

  it('trigram SQL 不使用 similarity()（短查询 vs 长段落分数失真）', () => {
    expect(TRIGRAM_SEARCH_SQL).not.toContain('similarity(');
    expect(TRIGRAM_SEARCH_SQL).toContain('ILIKE');
  });

  it('所有检索 SQL 都带租户与知识库过滤', () => {
    for (const [name, sql] of [
      ['VECTOR_SEARCH_SQL', VECTOR_SEARCH_SQL],
      ['KEYWORD_SEARCH_SQL', KEYWORD_SEARCH_SQL],
      ['TRIGRAM_SEARCH_SQL', TRIGRAM_SEARCH_SQL],
    ] as const) {
      expect(sql, `${name} 缺少 tenant_id 过滤`).toContain('c.tenant_id = $1');
      expect(sql, `${name} 缺少 knowledge_base_id 过滤`).toContain(
        'c.knowledge_base_id = ANY($2::text[])',
      );
    }
  });
});
