import { describe, expect, it } from 'vitest';
import { looksLikeMarkdown, resolveChunkStrategy } from './chunking-strategy.js';
import { extractKeywords } from './sql.js';

/**
 * 切分策略与关键词拆分的回归测试。
 *
 * 这两处都是**实测发现的问题**，且改回去不会让其他测试失败 ——
 * 所以专门锁住。
 */

describe('looksLikeMarkdown', () => {
  it('至少两行标题才算结构化', () => {
    expect(looksLikeMarkdown('# 标题\n\n正文\n\n## 小节\n\n更多正文')).toBe(true);
  });

  it('只有一行标题不算（按标题切等于不切）', () => {
    // 单个标题的文档通常只是「标题 + 一段正文」，
    // 走 markdown 会退化成一整块，反而丢掉 recursive 的重叠上下文。
    expect(looksLikeMarkdown('# 唯一标题\n\n一大段正文……')).toBe(false);
  });

  it('纯文本不算', () => {
    expect(looksLikeMarkdown('这是一段没有任何标题的纯文本。\n还有第二段。')).toBe(false);
  });

  it('# 后面必须有内容才算标题', () => {
    // 「#### 」后面空着不是标题（Markdown 规范要求至少一个非空白字符）
    expect(looksLikeMarkdown('#\n\n#\n\n正文')).toBe(false);
  });
});

describe('resolveChunkStrategy', () => {
  const markdownDoc = '# 一\n\n内容\n\n## 二\n\n内容';

  it('默认 recursive + Markdown 文档 → 自动用 markdown', () => {
    // 这是修复的核心：默认值 recursive 对结构化文档切得太粗
    // （实测 1718 字符手册只切 2 块，一块横跨 5 个章节）。
    expect(resolveChunkStrategy('recursive', markdownDoc)).toBe('markdown');
  });

  it('默认 recursive + 纯文本文档 → 仍是 recursive', () => {
    expect(resolveChunkStrategy('recursive', '纯文本没有标题')).toBe('recursive');
  });

  it('显式选择 fixed/semantic 时不被覆盖', () => {
    // 用户显式选了策略就照办，只对默认值做智能替换
    expect(resolveChunkStrategy('fixed', markdownDoc)).toBe('fixed');
    expect(resolveChunkStrategy('semantic', markdownDoc)).toBe('semantic');
    expect(resolveChunkStrategy('markdown', '纯文本')).toBe('markdown');
  });

  it('未知策略回落 recursive（不让已上传的文件失败）', () => {
    expect(resolveChunkStrategy('unknown-strategy', '纯文本')).toBe('recursive');
  });
});

describe('extractKeywords', () => {
  it('拆出实词，去掉疑问词', () => {
    const kw = extractKeywords('两步验证的动态码多久刷新');
    expect(kw).toContain('两步验证');
    // 「多久」是疑问词，不该作为检索词
    expect(kw.join()).not.toContain('多久');
  });

  it('不做滑动窗口（不产生文档里不存在的生造词）', () => {
    // 早期按 4 字窗口切出「密钥最多」「最多创建」这类词，
    // 在文档里根本不存在，既无召回又添噪音。
    const kw = extractKeywords('API 密钥最多能创建几个');
    expect(kw).not.toContain('最多创建');
    expect(kw).not.toContain('创建几个');
  });

  it('长片段给出前缀片段以便命中（密钥 → API 密钥管理）', () => {
    const kw = extractKeywords('API 密钥最多能创建几个');
    expect(kw.some((w) => w.includes('密钥'))).toBe(true);
  });

  it('按长度降序（长词更有区分度）', () => {
    const kw = extractKeywords('忘记密码后重置链接多久过期');
    const lengths = kw.map((w) => w.length);
    expect(lengths).toEqual([...lengths].sort((a, b) => b - a));
  });

  it('过滤掉单字词', () => {
    const kw = extractKeywords('的 了 是');
    expect(kw).toEqual([]);
  });

  it('空查询返回空数组（不抛错）', () => {
    expect(extractKeywords('')).toEqual([]);
    expect(extractKeywords('   ')).toEqual([]);
  });

  it('去重', () => {
    const kw = extractKeywords('密钥 密钥 密钥');
    expect(new Set(kw).size).toBe(kw.length);
  });

  it('截断到 maxKeywords', () => {
    const kw = extractKeywords('一 二 三 四 五 六 七 八 九 十 十一 十二', 3);
    expect(kw.length).toBeLessThanOrEqual(3);
  });
});
