import { describe, expect, it } from 'vitest';
import { renderMarkdown } from './markdown.js';

/**
 * Markdown 渲染器的正确性与**安全性**。
 *
 * 这个渲染器的输出会进 `dangerouslySetInnerHTML`，
 * 所以每条 XSS 断言都不是"锦上添花"，而是能否上线的前提。
 */

describe('renderMarkdown：基本语法', () => {
  it('标题带 id（可锚点跳转）', () => {
    const html = renderMarkdown('# 标题一\n\n## 子标题');
    expect(html).toContain('<h1 id="标题一"');
    expect(html).toContain('<h2 id="子标题"');
  });

  it('段落、粗体、行内代码', () => {
    const html = renderMarkdown('这是 **粗体** 和 `code` 混排');
    expect(html).toContain('<strong>粗体</strong>');
    expect(html).toContain('<code');
    expect(html).toContain('code</code>');
  });

  it('无序与有序列表', () => {
    const ul = renderMarkdown('- 甲\n- 乙');
    expect(ul).toContain('<ul');
    expect(ul).toContain('<li>甲</li>');

    const ol = renderMarkdown('1. 第一\n2. 第二');
    expect(ol).toContain('<ol');
    expect(ol).toContain('<li>第一</li>');
  });

  it('代码块保留原文并转义', () => {
    const html = renderMarkdown('```ts\nconst x = 1 < 2;\n```');
    expect(html).toContain('<pre');
    expect(html).toContain('const x = 1 &lt; 2;');
    // 代码块里的 < 不能变成真标签
    expect(html).not.toContain('1 < 2');
  });

  it('表格', () => {
    const html = renderMarkdown('| 列1 | 列2 |\n| --- | --- |\n| a | b |');
    expect(html).toContain('<table');
    expect(html).toContain('<th');
    expect(html).toContain('<td');
  });

  it('引用块', () => {
    const html = renderMarkdown('> 引用内容');
    expect(html).toContain('<blockquote');
  });
});

describe('renderMarkdown：XSS 防护（关键）', () => {
  it('原始 HTML 标签被转义，不会执行', () => {
    const html = renderMarkdown('<script>alert(1)</script>');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('img onerror 注入被转义', () => {
    const html = renderMarkdown('<img src=x onerror=alert(1)>');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
  });

  it('javascript: 链接被丢弃（只留文字）', () => {
    /**
     * 这是最容易被忽略的一条：`[点我](javascript:alert(1))`
     * 在 Markdown 里看起来人畜无害。
     */
    const html = renderMarkdown('[点我](javascript:alert(1))');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('点我');
  });

  it('data: 链接被丢弃', () => {
    const html = renderMarkdown('[x](data:text/html,<script>alert(1)</script>)');
    expect(html).not.toContain('data:text/html');
  });

  it('file: 链接被丢弃', () => {
    const html = renderMarkdown('[x](file:///etc/passwd)');
    expect(html).not.toContain('file://');
  });

  it('协议相对地址 // 被丢弃（浏览器会解析成外站）', () => {
    /**
     * ── 为什么必须单独测这条（第十四轮）──
     *
     *   `href.startsWith('/')` 会放行 `//evil.example/x`，但浏览器把它
     *   解释为**协议相对 URL**，会带上当前站点的协议去访问外部域名：
     *
     *     '/docs'            → https://orbit.example/docs   （站内）
     *     '//evil.example/x' → https://evil.example/x       （**外站**）
     *
     *   更糟的是它被当作"站内"，因而不加 rel="noopener"。
     *
     *   原有测试只覆盖了 javascript:/data:/file:，没测协议相对 ——
     *   这正是漏洞长期存在的原因。
     */
    const html = renderMarkdown('[x](//evil.example/x)');
    expect(html).not.toContain('evil.example');
    expect(html).not.toContain('href="//');
  });

  it('三个及以上斜杠同样被丢弃', () => {
    // `///evil.example` 浏览器会折叠成 `//evil.example`，同样指向外站
    const html = renderMarkdown('[x](///evil.example/x)');
    expect(html).not.toContain('evil.example');
  });

  it('反斜杠变体的协议相对地址被丢弃（/\\ 与 \\\\ 会被浏览器当成 //）', () => {
    for (const href of ['/\\evil.example/x', '\\\\evil.example/x', '\\/evil.example/x']) {
      const html = renderMarkdown(`[x](${href})`);
      expect(html, href).not.toContain('evil.example');
      expect(html, href).not.toContain('<a ');
    }
  });

  it('夹带制表符的协议相对地址被丢弃（浏览器会先删掉 TAB）', () => {
    const html = renderMarkdown('[x](/\t/evil.example/x)');
    expect(html).not.toContain('evil.example');
    expect(html).not.toContain('<a ');
  });

  it('http/https 链接保留并加 noopener', () => {
    const html = renderMarkdown('[官网](https://example.com)');
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it('站内路径与锚点保留（不加 target）', () => {
    const html = renderMarkdown('[文档](/docs) 和 [章节](#sec-1)');
    expect(html).toContain('href="/docs"');
    expect(html).toContain('href="#sec-1"');
    expect(html).not.toContain('target="_blank"');
  });

  it('链接里的引号不会逃逸出属性', () => {
    const html = renderMarkdown('[x](https://a.com/"onmouseover="alert(1))');
    // URL 里的引号必须被转义成 &quot;
    expect(html).not.toMatch(/href="[^"]*"onmouseover=/);
  });

  it('行内代码里的 HTML 也被转义', () => {
    const html = renderMarkdown('`<b>粗</b>`');
    expect(html).toContain('&lt;b&gt;');
    expect(html).not.toContain('<b>粗</b>');
  });

  it('标题文本里的 HTML 不生成标签', () => {
    const html = renderMarkdown('## <img src=x onerror=alert(1)>');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
  });

  it('表格单元格里的 HTML 不生成标签', () => {
    const html = renderMarkdown('| a |\n| --- |\n| <script>alert(1)</script> |');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });
});

describe('renderMarkdown：真实文档渲染不崩', () => {
  it('渲染仓库里的架构文档（含复杂结构）', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const doc = readFileSync(
      join(import.meta.dirname, '..', '..', '..', '..', 'docs', '02-architecture.md'),
      'utf8',
    );
    const html = renderMarkdown(doc);
    // 要有实质输出，且没有漏出未转义的脚本
    expect(html.length).toBeGreaterThan(2000);
    expect(html).not.toContain('<script>');
  });
});
