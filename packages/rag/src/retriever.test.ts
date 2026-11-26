import { describe, expect, it } from 'vitest';
import {
  buildContextBlock,
  dedupeChunks,
  jaccardSimilarity,
  reciprocalRankFusion,
  selectWithinBudget,
  type RetrievedChunk,
} from './retriever.js';

/**
 * 检索融合的测试重点：
 *   - RRF 对「两路都靠前」的结果给更高分（这正是融合的意义）
 *   - 去重不能误杀不同文档的相似内容
 *   - 预算裁剪按分数优先，且不超预算
 */

function chunk(id: string, overrides: Partial<RetrievedChunk> = {}): RetrievedChunk {
  return {
    chunkId: id,
    documentId: `doc-${id}`,
    documentName: `文档 ${id}`,
    content: `内容 ${id}`,
    score: 0,
    ...overrides,
  };
}

describe('reciprocalRankFusion', () => {
  it('两路都排第一的结果融合分最高', () => {
    const vector = [chunk('a'), chunk('b')];
    const keyword = [chunk('a'), chunk('c')];
    const fused = reciprocalRankFusion([{ chunks: vector }, { chunks: keyword }], 60);

    expect(fused[0]?.chunkId).toBe('a');
    // a 在两路都是 rank 1：2 * 1/61
    expect(fused[0]?.score).toBeCloseTo(2 / 61, 5);
  });

  it('只在一路出现的结果仍然被保留', () => {
    const fused = reciprocalRankFusion([
      { chunks: [chunk('a')] },
      { chunks: [chunk('z')] },
    ]);
    expect(fused.map((c) => c.chunkId).sort()).toEqual(['a', 'z']);
  });

  it('相同 chunkId 的元信息被合并，不会重复出现', () => {
    const fused = reciprocalRankFusion([
      { chunks: [chunk('a', { vectorScore: 0.9 })] },
      { chunks: [chunk('a', { keywordScore: 0.5 })] },
    ]);
    expect(fused).toHaveLength(1);
    expect(fused[0]?.vectorScore).toBe(0.9);
    expect(fused[0]?.keywordScore).toBe(0.5);
  });

  it('空输入返回空数组', () => {
    expect(reciprocalRankFusion([])).toEqual([]);
    expect(reciprocalRankFusion([{ chunks: [] }])).toEqual([]);
  });

  it('权重影响融合结果', () => {
    const vector = [chunk('v')];
    const keyword = [chunk('k')];
    const fused = reciprocalRankFusion([
      { chunks: vector, weight: 10 },
      { chunks: keyword, weight: 1 },
    ]);
    expect(fused[0]?.chunkId).toBe('v');
  });
});

describe('jaccardSimilarity', () => {
  it('完全相同为 1', () => {
    expect(jaccardSimilarity('abcdef', 'abcdef')).toBeCloseTo(1, 5);
  });

  it('完全不同为 0', () => {
    expect(jaccardSimilarity('abcdef', 'xyzuvw')).toBe(0);
  });

  it('空字符串不崩溃且返回 0', () => {
    expect(jaccardSimilarity('', 'abc')).toBe(0);
    expect(jaccardSimilarity('', '')).toBe(0);
  });
});

describe('dedupeChunks', () => {
  it('同一文档下高度相似的内容被合并', () => {
    const text = '这是一段完全相同的内容用于测试去重逻辑。';
    const chunks = [
      chunk('1', { documentId: 'd1', content: text }),
      chunk('2', { documentId: 'd1', content: text }),
    ];
    expect(dedupeChunks(chunks)).toHaveLength(1);
  });

  it('不同文档的相同内容不会被合并', () => {
    const text = '这是一段完全相同的内容用于测试去重逻辑。';
    const chunks = [
      chunk('1', { documentId: 'd1', content: text }),
      chunk('2', { documentId: 'd2', content: text }),
    ];
    expect(dedupeChunks(chunks)).toHaveLength(2);
  });

  it('内容不同的相邻 chunk 都被保留', () => {
    const chunks = [
      chunk('1', { documentId: 'd1', content: '退款政策是七天无理由。' }),
      chunk('2', { documentId: 'd1', content: '物流时效为三到五个工作日。' }),
    ];
    expect(dedupeChunks(chunks)).toHaveLength(2);
  });
});

describe('selectWithinBudget', () => {
  const estimate = (text: string): number => text.length;

  it('按顺序选取直到超预算', () => {
    const chunks = [
      chunk('1', { content: 'a'.repeat(10) }),
      chunk('2', { content: 'b'.repeat(10) }),
      chunk('3', { content: 'c'.repeat(10) }),
    ];
    const selected = selectWithinBudget(chunks, 25, estimate);
    expect(selected).toHaveLength(2);
  });

  it('第一个就超预算时返回空数组（不会硬塞）', () => {
    const selected = selectWithinBudget([chunk('1', { content: 'x'.repeat(100) })], 10, estimate);
    expect(selected).toEqual([]);
  });

  it('预算充足时全部返回', () => {
    const chunks = [chunk('1'), chunk('2')];
    expect(selectWithinBudget(chunks, 10_000, estimate)).toHaveLength(2);
  });
});

describe('buildContextBlock', () => {
  it('带编号与来源', () => {
    const block = buildContextBlock([
      chunk('1', { documentName: '产品手册', content: '退款七天无理由', page: 3 }),
    ]);
    expect(block).toContain('[1]');
    expect(block).toContain('产品手册');
    expect(block).toContain('第 3 页');
    expect(block).toContain('退款七天无理由');
  });

  it('多个 chunk 之间用分隔线隔开', () => {
    const block = buildContextBlock([chunk('1'), chunk('2')]);
    expect(block).toContain('---');
    expect(block).toContain('[2]');
  });
});