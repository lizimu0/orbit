import { describe, expect, it } from 'vitest';
import {
  isAsyncFormat,
  parseCsv,
  parseHtml,
  parseJson,
  parseMarkdown,
  parsePlainText,
  resolveParser,
} from './parsers.js';

/**
 * 解析器测试。
 *
 * 重点：
 *   - HTML 必须剥离 script/style（否则 JS 代码混进向量，严重拉低检索质量）
 *   - HTML 标题要转成 markdown 井号（下游切分器依赖它识别层级）
 *   - CSV 的引号/转义/换行必须正确（财务数据常含逗号）
 *   - 不支持的格式要给**可操作**的错误，而不是静默产出空文本
 */

const buf = (s: string): Buffer => Buffer.from(s, 'utf8');

describe('resolveParser', () => {
  it('按 mime 选择解析器', () => {
    expect(resolveParser('text/plain', 'a.txt')(buf('x'), 'a.txt').parser).toBe('plain-text');
    expect(resolveParser('text/markdown', 'a.md')(buf('# x'), 'a.md').parser).toBe('markdown');
    expect(resolveParser('text/html', 'a.html')(buf('<p>x</p>'), 'a.html').parser).toBe('html');
    expect(resolveParser('text/csv', 'a.csv')(buf('a,b\n1,2'), 'a.csv').parser).toBe('csv');
  });

  it('mime 缺失时按扩展名兜底', () => {
    expect(resolveParser('', 'readme.md')(buf('# x'), 'readme.md').parser).toBe('markdown');
    expect(
      resolveParser('application/octet-stream', 'data.csv')(buf('a\n1'), 'data.csv').parser,
    ).toBe('csv');
  });

  it('PDF 是异步解析器，同步入口会明确拒绝（防止误用）', () => {
    // PDF 现在已支持，但必须走 parseDocumentAsync（unpdf 需要 await）。
    // 同步的 resolveParser 直接抛错，避免调用方拿到一个不完整的解析器。
    expect(() => resolveParser('application/pdf', 'a.pdf')).toThrow(/异步解析器/);
  });

  it('isAsyncFormat 正确识别 PDF', () => {
    expect(isAsyncFormat('application/pdf', 'a.pdf')).toBe(true);
    expect(isAsyncFormat('', 'report.PDF')).toBe(true);
    expect(isAsyncFormat('text/markdown', 'a.md')).toBe(false);
  });

  it('DOCX 给出明确的不支持提示', () => {
    expect(() => resolveParser('', 'a.docx')).toThrow(/Word 解析尚未实现/);
  });

  it('未知类型报错并列出支持的格式', () => {
    expect(() => resolveParser('application/x-7z', 'a.7z')).toThrow(/当前支持/);
  });
});

describe('parsePlainText', () => {
  it('保留原文并统计行数', () => {
    const doc = parsePlainText(buf('第一行\n第二行\n第三行'), 'a.txt');
    expect(doc.text).toBe('第一行\n第二行\n第三行');
    expect(doc.metadata.lines).toBe(3);
  });

  it('空文件不崩溃', () => {
    const doc = parsePlainText(buf(''), 'a.txt');
    expect(doc.text).toBe('');
  });
});

describe('parseMarkdown', () => {
  it('保留原始标记（切分器依赖 # 识别标题）', () => {
    const md = '# 标题\n\n正文\n\n## 二级\n\n更多';
    const doc = parseMarkdown(buf(md), 'a.md');
    expect(doc.text).toContain('# 标题');
    expect(doc.text).toContain('## 二级');
  });

  it('提取标题信息到 metadata', () => {
    const doc = parseMarkdown(buf('# 一级\n## 二级\n### 三级'), 'a.md');
    expect(doc.metadata.headingCount).toBe(3);
    expect(doc.metadata.firstHeading).toBe('一级');
  });

  it('无标题时 headingCount 为 0', () => {
    const doc = parseMarkdown(buf('纯正文，没有标题'), 'a.md');
    expect(doc.metadata.headingCount).toBe(0);
    expect(doc.metadata.firstHeading).toBeNull();
  });
});

describe('parseHtml', () => {
  it('剥离 script 与 style（否则 JS/CSS 会污染向量）', () => {
    const html = `
      <html><head>
        <script>var secret = "should-not-appear";</script>
        <style>.a { color: red; }</style>
      </head><body><p>正文内容</p></body></html>`;
    const doc = parseHtml(buf(html), 'a.html');

    expect(doc.text).toContain('正文内容');
    expect(doc.text).not.toContain('should-not-appear');
    expect(doc.text).not.toContain('color: red');
  });

  it('标题转成 markdown 井号（保留层级给切分器用）', () => {
    const doc = parseHtml(buf('<h1>主标题</h1><p>正文</p><h2>小节</h2><p>细节</p>'), 'a.html');
    expect(doc.text).toContain('# 主标题');
    expect(doc.text).toContain('## 小节');
  });

  it('列表项加前缀', () => {
    const doc = parseHtml(buf('<ul><li>第一项</li><li>第二项</li></ul>'), 'a.html');
    expect(doc.text).toContain('- 第一项');
    expect(doc.text).toContain('- 第二项');
  });

  it('块级标签转成换行（保证段落边界）', () => {
    const doc = parseHtml(buf('<p>段落一</p><p>段落二</p>'), 'a.html');
    expect(doc.text.split('\n').filter(Boolean).length).toBeGreaterThanOrEqual(2);
  });

  it('解码常见实体', () => {
    const doc = parseHtml(buf('<p>a &amp; b &lt;c&gt; &quot;d&quot; &nbsp;e</p>'), 'a.html');
    expect(doc.text).toContain('a & b');
    expect(doc.text).toContain('<c>');
    expect(doc.text).toContain('"d"');
  });

  it('提取 title', () => {
    const doc = parseHtml(buf('<title>页面标题</title><p>x</p>'), 'a.html');
    expect(doc.metadata.title).toBe('页面标题');
  });

  it('纯脚本页面（无正文）报可读错误', () => {
    expect(() => parseHtml(buf('<html><script>var x=1;</script></html>'), 'spa.html')).toThrow(
      /没有任何文本内容/,
    );
  });

  it('畸形 HTML 不崩溃', () => {
    const doc = parseHtml(buf('<p>未闭合<div>嵌套<span>内容'), 'bad.html');
    expect(doc.text).toContain('内容');
  });
});

describe('parseCsv', () => {
  it('首行当表头，数据行转成键值对', () => {
    const doc = parseCsv(buf('产品,退款天数\nA,7\nB,15'), 'a.csv');
    expect(doc.text).toContain('产品: A');
    expect(doc.text).toContain('退款天数: 7');
    expect(doc.metadata.rows).toBe(2);
    expect(doc.metadata.header).toEqual(['产品', '退款天数']);
  });

  it('引号内的逗号不被切开（财务数据常见）', () => {
    const doc = parseCsv(buf('名称,金额\n"张三,李四",1000'), 'a.csv');
    expect(doc.text).toContain('名称: 张三,李四');
  });

  it('引号内的转义引号被还原成 ""', () => {
    const doc = parseCsv(buf('名称\n"他说""你好"""'), 'a.csv');
    expect(doc.text).toContain('他说"你好"');
  });

  it('引号内的换行保留在同一字段', () => {
    const doc = parseCsv(buf('名称,备注\nA,"第一行\n第二行"'), 'a.csv');
    expect(doc.text).toContain('备注: 第一行\n第二行');
    // 只有一条数据行（换行被引号吞掉）
    expect(doc.metadata.rows).toBe(1);
  });

  it('CRLF 行尾正确处理', () => {
    const doc = parseCsv(buf('a,b\r\n1,2\r\n3,4'), 'a.csv');
    expect(doc.metadata.rows).toBe(2);
    expect(doc.text).toContain('a: 1');
  });

  it('只有表头没有数据行时报错', () => {
    expect(() => parseCsv(buf('a,b'), 'a.csv')).toThrow(/没有数据行/);
  });

  it('空文件报错', () => {
    expect(() => parseCsv(buf('   '), 'a.csv')).toThrow(/为空/);
  });
});

describe('parseJson', () => {
  it('展开成路径: 值，便于检索', () => {
    const doc = parseJson(
      buf(JSON.stringify({ refund: { days: 7, policy: '七天无理由' } })),
      'a.json',
    );
    expect(doc.text).toContain('refund.days: 7');
    expect(doc.text).toContain('refund.policy: 七天无理由');
  });

  it('数组用下标展开', () => {
    const doc = parseJson(buf(JSON.stringify({ items: ['a', 'b'] })), 'a.json');
    expect(doc.text).toContain('items[0]: a');
    expect(doc.text).toContain('items[1]: b');
  });

  it('null 值明确标记', () => {
    const doc = parseJson(buf(JSON.stringify({ a: null })), 'a.json');
    expect(doc.text).toContain('a: null');
  });

  it('非法 JSON 报错并带上原因', () => {
    expect(() => parseJson(buf('{invalid'), 'a.json')).toThrow(/JSON 格式非法/);
  });

  it('超深嵌套被截断而不是栈溢出', () => {
    let deep: unknown = 'leaf';
    for (let i = 0; i < 60; i += 1) deep = { a: deep };
    const doc = parseJson(buf(JSON.stringify(deep)), 'deep.json');
    expect(doc.text).toContain('嵌套过深');
  });
});
