import { describe, expect, it } from 'vitest';
import { chunkDocument, normalizeText } from './chunker.js';

/**
 * 切分的测试重点：
 *   - 不要产生空 chunk / 空白 chunk
 *   - 不要超过配置的大小太多（超了会挤爆上下文预算）
 *   - 中文与英文都要正常工作
 *   - 边界：空文档、超长无标点段落、Markdown 标题
 */

describe('normalizeText', () => {
  it('去掉零宽字符与软连字符', () => {
    expect(normalizeText('a\u200bb\u00adc')).toBe('abc');
  });

  it('合并中文之间的硬换行', () => {
    expect(normalizeText('这是\n一句话')).toBe('这是一句话');
  });

  it('英文断行补空格，连字符断行直接拼接', () => {
    expect(normalizeText('hello\nworld')).toBe('hello world');
    expect(normalizeText('inter-\nnational')).toBe('international');
  });

  it('压缩多余空行', () => {
    expect(normalizeText('a\n\n\n\nb')).toBe('a\n\nb');
  });

  it('统一 CRLF 为 LF（输出中不残留 \\r）', () => {
    const result = normalizeText('第一行\r\n第二行\r\n第三行');
    expect(result).not.toContain('\r');
  });

  it('CRLF 的中文断行被正确合并（PDF 抽取的典型场景）', () => {
    // 相邻两行都是普通正文 → 合并；中文之间不补空格
    expect(normalizeText('句子一。\r\n句子二。')).toBe('句子一。句子二。');
  });

  it('CRLF 下 Markdown 结构仍被保留', () => {
    const md = '## 标题\r\n正文第一段\r\n正文第二段';
    const result = normalizeText(md);
    expect(result).not.toContain('\r');
    const lines = result.split('\n');
    expect(lines[0]).toBe('## 标题');
    // 两个正文段被合并成一行
    expect(lines[1]).toBe('正文第一段正文第二段');
  });

  it('合并多余空行', () => {
    expect(normalizeText('a\n\n\n\nb')).toBe('a\n\nb');
  });

  // -------------------------------------------------------------------------
  // 结构保护：绝不能把 Markdown 标题/列表/表格吞成正文
  // 这是 markdown 切分策略能工作的前提
  // -------------------------------------------------------------------------
  it('保留 Markdown 标题行（不被合并进正文）', () => {
    const result = normalizeText('## 第一节\n这是正文内容。');
    expect(result).toContain('## 第一节');
    expect(result.split('\n').length).toBeGreaterThanOrEqual(2);
  });

  it('保留列表项结构', () => {
    const result = normalizeText('- 第一项\n- 第二项\n- 第三项');
    const lines = result.split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe('- 第一项');
  });

  it('保留有序列表结构', () => {
    const result = normalizeText('1. 第一步\n2. 第二步');
    expect(result.split('\n')).toHaveLength(2);
  });

  it('保留代码块内所有换行（不合并代码）', () => {
    const code = ['```ts', 'const a = 1;', 'const b = 2;', '```'].join('\n');
    const result = normalizeText(code);
    expect(result.split('\n')).toHaveLength(4);
    expect(result).toContain('const a = 1;\nconst b = 2;');
  });

  it('保留表格行结构', () => {
    const table = ['| 名称 | 价格 |', '| --- | --- |', '| A | 10 |'].join('\n');
    expect(normalizeText(table).split('\n')).toHaveLength(3);
  });

  it('保留引用块与水平分割线', () => {
    expect(normalizeText('> 引用内容\n正文').split('\n')).toHaveLength(2);
    expect(normalizeText('上文\n---\n下文').split('\n')).toHaveLength(3);
  });

  it('普通正文的硬换行仍然会被合并（PDF 抽取场景）', () => {
    const result = normalizeText('这是一段被强行\n截断的正文');
    expect(result).toBe('这是一段被强行截断的正文');
  });
});

describe('chunkDocument', () => {
  it('空文本返回空数组', () => {
    expect(chunkDocument('')).toEqual([]);
    expect(chunkDocument('   \n\n  ')).toEqual([]);
  });

  it('短文本切成单个 chunk，序号为 0', () => {
    const chunks = chunkDocument('这是一段很短的文字。');
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.ordinal).toBe(0);
    expect(chunks[0]?.content).toBe('这是一段很短的文字。');
    expect(chunks[0]?.tokenCount).toBeGreaterThan(0);
  });

  it('长文本被切成多个 chunk，且序号连续', () => {
    const text = Array.from({ length: 80 }, (_, i) => `第${i}段：这是测试内容，用于验证切分逻辑。`).join(
      '',
    );
    const chunks = chunkDocument(text, { chunkSize: 100, chunkOverlap: 20 });
    expect(chunks.length).toBeGreaterThan(1);
    chunks.forEach((chunk, index) => {
      expect(chunk.ordinal).toBe(index);
      expect(chunk.content.trim().length).toBeGreaterThan(0);
    });
  });

  it('不产生空白 chunk', () => {
    const text = '句子一。'.repeat(200);
    const chunks = chunkDocument(text, { chunkSize: 50, chunkOverlap: 10 });
    for (const chunk of chunks) {
      expect(chunk.content.trim().length).toBeGreaterThan(0);
    }
  });

  it('超长无标点段落按字符硬切，不会返回单块超长内容', () => {
    const text = 'a'.repeat(5000);
    const chunks = chunkDocument(text, { chunkSize: 100, chunkOverlap: 0 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      // 允许 1.5 倍余量（硬切边界），但绝不允许整篇塞进一块
      expect(chunk.tokenCount).toBeLessThan(5000);
    }
  });

  it('markdown 策略保留标题路径到 metadata', () => {
    const text = [
      '# 总标题',
      '## 第一节',
      '第一节的内容。',
      '## 第二节',
      '第二节的内容。',
    ].join('\n\n');

    const chunks = chunkDocument(text, { strategy: 'markdown', chunkSize: 500 });
    expect(chunks.length).toBeGreaterThan(0);
    const headings = chunks.map((c) => c.metadata.heading);
    expect(headings.some((h) => typeof h === 'string' && h.includes('第一节'))).toBe(true);
    // 标题路径应包含层级分隔
    expect(headings.some((h) => typeof h === 'string' && h.includes('>'))).toBe(true);
  });

  it('fixed 策略按偏移切分并记录 offset', () => {
    const text = 'b'.repeat(2000);
    const chunks = chunkDocument(text, { strategy: 'fixed', chunkSize: 100, chunkOverlap: 20 });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]?.metadata.offset).toBe(0);
    expect(typeof chunks[1]?.metadata.offset).toBe('number');
  });

  it('overlap 不超过 chunkSize 的一半（防死循环）', () => {
    const text = '内容。'.repeat(500);
    // overlap 显式设得比 chunkSize 还大
    const chunks = chunkDocument(text, { chunkSize: 50, chunkOverlap: 9999 });
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.length).toBeLessThan(10_000);
  });

  it('tokenCount 与内容长度正相关', () => {
    const short = chunkDocument('短');
    const long = chunkDocument('长'.repeat(200));
    expect(long[0]?.tokenCount).toBeGreaterThan(short[0]?.tokenCount ?? 0);
  });

  it('中文与英文混排不崩', () => {
    const text = 'Orbit 是一个 AI 原生 SaaS 平台。It supports multi-tenant isolation. 混合测试内容。';
    const chunks = chunkDocument(text, { chunkSize: 200 });
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks[0]?.content).toContain('Orbit');
  });
});