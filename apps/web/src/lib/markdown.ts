/**
 * 极简 Markdown → HTML 渲染（零依赖）。
 *
 * ── 为什么自己写而不是引入 marked / react-markdown ──
 *
 *   我们只需要渲染仓库 `docs/*.md` —— 那是**我们自己的**文件，
 *   语法范围可控（标题、段落、列表、表格、代码块、行内代码、粗体、链接）。
 *   引入通用解析器会带来额外的供应链依赖，且仍需自己接 sanitizer。
 *
 * ── 安全要点（输出会进 dangerouslySetInnerHTML）──
 *
 *   1. 输入先整体做 HTML 转义 —— `<script>` 变成 `&lt;script&gt;`
 *   2. 之后的替换只插入**我们自己生成的**标签
 *   3. 链接只允许 http(s) / 站内路径 / 锚点，其余（`javascript:` 等）丢弃
 *
 *   这三条都有对应测试（`markdown.test.ts` 里 11 条 XSS 断言）。
 */

/** 转义 HTML 实体，避免文档内容里的尖括号被当成标签 */
function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 校验链接目标是否安全。
 *
 * 只放行三类：站内绝对路径 `/xxx`、锚点 `#xxx`、http/https 绝对地址。
 * `javascript:`、`data:`、`file:` 等一律丢弃（返回 null，调用方渲染成纯文本）。
 *
 * ── ⚠️ 为什么必须显式排除 `//`（第十四轮）──
 *
 *   早期写的是 `href.startsWith('/')` —— 它把 `//evil.example/x` 也放行了。
 *   但浏览器把 `//` 开头解释为**协议相对 URL**（protocol-relative），
 *   会带上当前站点的协议去访问外部域名：
 *
 *     '/docs'            → https://orbit.example/docs   （站内）
 *     '//evil.example/x' → https://evil.example/x       （**外站**）
 *     '///evil.example/x'→ https://evil.example/x       （外站，多余斜杠被折叠）
 *
 *   更糟的是这些链接会被当作"站内"，因而不加 `rel="noopener"`。
 *
 *   现在先挡掉 `//` 开头，再判断站内。多余的 `///` 同理拦下。
 */
function safeHref(raw: string): string | null {
  /**
   * ── 反斜杠与制表符同样能构成协议相对 URL ──
   *
   *   WHATWG URL 解析器会先**删除** URL 中的 TAB / LF / CR，
   *   并把特殊协议（http/https）下的 `\` 当作 `/`：
   *
   *     '/\\evil.example'  → https://evil.example/   （外站）
   *     '\\\\evil.example' → https://evil.example/   （外站）
   *     '/\t/evil.example' → https://evil.example/   （外站）
   *
   *   只挡 `//` 会被这几种写法绕过。这里先按浏览器的规则剥掉 TAB/LF/CR，
   *   再拒绝任何以两个「斜杠或反斜杠」开头的目标。
   *   与 `safe-redirect.ts` 的防护保持同一口径。
   */
  const href = raw.trim().replace(/[\t\n\r]/g, '');
  // 协议相对（`//`、`/\`、`\\` 等开头）→ 会被浏览器解析成外站，必须拒绝
  if (/^[/\\]{2}/.test(href)) return null;
  if (href.startsWith('/') || href.startsWith('#')) return href;
  if (/^https?:\/\//i.test(href)) return href;
  return null;
}

/**
 * 行内代码的占位符。
 *
 * 用 U+E000（Unicode 私用区）而不是 `\u0000` —— 控制字符在正则里会触发
 * `noControlCharactersInRegex`，且某些环境对 NUL 的处理不一致。
 * 私用区字符不会出现在真实文档正文里。
 */
const CODE_MARK = '\uE000';

/** 行内元素：`code`、**bold**、[text](url) */
function renderInline(text: string): string {
  let out = escapeHtml(text);

  // 行内代码先处理：它内部的内容不该再被当粗体/链接解析
  const codeSlots: string[] = [];
  out = out.replace(/`([^`]+)`/g, (_m, code: string) => {
    codeSlots.push(`<code class="rounded bg-muted px-1.5 py-0.5 text-[0.9em]">${code}</code>`);
    return `${CODE_MARK}CODE${codeSlots.length - 1}${CODE_MARK}`;
  });

  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_match, label: string, href: string) =>
    renderLink(label, href),
  );

  // 还原行内代码
  out = out.replace(
    new RegExp(`${CODE_MARK}CODE(\\d+)${CODE_MARK}`, 'g'),
    (_m, i: string) => codeSlots[Number(i)] ?? '',
  );
  return out;
}

/** 单个链接：不安全的目标降级成纯文本 */
function renderLink(label: string, escapedHref: string): string {
  // href 在 escapeHtml 之后可能已含 `&amp;`，还原再校验
  const safe = safeHref(escapedHref.replace(/&amp;/g, '&'));
  if (!safe) return label;
  const external = /^https?:/i.test(safe);
  return `<a href="${escapeHtml(safe)}"${
    external ? ' target="_blank" rel="noopener noreferrer"' : ''
  } class="underline underline-offset-2 hover:text-foreground">${label}</a>`;
}

// ── 块级元素的渲染 ─────────────────────────────────────────────

const HEADING_SIZES: Record<number, string> = {
  1: 'text-2xl font-semibold mt-8 mb-3',
  2: 'text-xl font-semibold mt-7 mb-3',
  3: 'text-lg font-semibold mt-6 mb-2',
  4: 'text-base font-semibold mt-5 mb-2',
  5: 'text-sm font-semibold mt-4 mb-2',
  6: 'text-sm font-semibold mt-4 mb-2',
};

/** 从标题文本生成锚点 id（保留中文） */
function headingId(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\w\u4e00-\u9fa5]+/g, '-')
    .replace(/^-|-$/g, '');
}

function renderHeading(level: number, text: string): string {
  const cls = HEADING_SIZES[level] ?? HEADING_SIZES[3];
  return `<h${level} id="${escapeHtml(headingId(text))}" class="${cls} scroll-mt-20">${renderInline(text)}</h${level}>`;
}

function renderCodeBlock(lang: string, body: string): string {
  return `<pre class="my-4 overflow-x-auto rounded-lg border border-border bg-muted/60 p-4 text-[0.85em] leading-relaxed"><code${
    lang ? ` data-lang="${escapeHtml(lang)}"` : ''
  }>${escapeHtml(body)}</code></pre>`;
}

function renderTable(headers: string[], rows: string[][]): string {
  const head =
    '<thead><tr>' +
    headers
      .map(
        (h) =>
          `<th class="border-b border-border px-3 py-2 text-left font-semibold">${renderInline(h)}</th>`,
      )
      .join('') +
    '</tr></thead>';
  const body =
    '<tbody>' +
    rows
      .map(
        (r) =>
          '<tr>' +
          r
            .map(
              (c) =>
                `<td class="border-b border-border/60 px-3 py-2 align-top">${renderInline(c)}</td>`,
            )
            .join('') +
          '</tr>',
      )
      .join('') +
    '</tbody>';
  return `<div class="my-4 overflow-x-auto"><table class="w-full border-collapse text-sm">${head}${body}</table></div>`;
}

function renderList(ordered: boolean, items: string[]): string {
  const tag = ordered ? 'ol' : 'ul';
  const cls = ordered ? 'list-decimal' : 'list-disc';
  return `<${tag} class="my-3 ${cls} space-y-1 pl-6">${items
    .map((t) => `<li>${renderInline(t)}</li>`)
    .join('')}</${tag}>`;
}

function renderParagraph(text: string): string {
  return `<p class="my-3 leading-relaxed text-muted-foreground">${renderInline(text)}</p>`;
}

function renderQuote(text: string): string {
  return `<blockquote class="my-4 border-l-2 border-border pl-4 text-muted-foreground">${renderInline(
    text,
  )}</blockquote>`;
}

// ── 行分类 ─────────────────────────────────────────────────────

const isTableRow = (line: string): boolean => /^\s*\|.*\|\s*$/.test(line);
const isTableDivider = (line: string): boolean => /^\s*\|[\s:|-]+\|\s*$/.test(line);
const isHeading = (line: string): boolean => /^(#{1,6})\s/.test(line);
const isListItem = (line: string): boolean => /^\s*([-*+]|\d+\.)\s+/.test(line);
const isCodeFence = (line: string): boolean => line.startsWith('```');
const isQuote = (line: string): boolean => line.startsWith('>');

/** 这一行是否属于「段落」的延续（用于把连续文本行合并成一段） */
function isParagraphLine(line: string): boolean {
  return (
    line.trim() !== '' &&
    !isHeading(line) &&
    !isCodeFence(line) &&
    !isQuote(line) &&
    !isListItem(line) &&
    !isTableRow(line)
  );
}

/** 表格单元格拆分 */
function splitCells(line: string): string[] {
  return line
    .slice(1, -1)
    .split('|')
    .map((c) => c.trim());
}

// ── 各块的「尝试消费」：从第 i 行开始解析，返回 HTML 与下一行位置 ──

/** 尝试消费一个代码块 */
function tryCodeBlock(lines: string[], start: number): { html: string; next: number } | null {
  const line = lines[start] ?? '';
  if (!isCodeFence(line)) return null;

  const lang = line.slice(3).trim();
  const body: string[] = [];
  let i = start + 1;
  while (i < lines.length && !isCodeFence(lines[i] ?? '')) {
    body.push(lines[i] ?? '');
    i += 1;
  }
  i += 1; // 跳过结尾的 ```
  return { html: renderCodeBlock(lang, body.join('\n')), next: i };
}

/** 尝试消费一张表格 */
function tryTable(lines: string[], start: number): { html: string; next: number } | null {
  const line = lines[start] ?? '';
  if (!isTableRow(line) || !isTableDivider(lines[start + 1] ?? '')) return null;

  const headers = splitCells(line);
  let i = start + 2;
  const rows: string[][] = [];
  while (i < lines.length && isTableRow(lines[i] ?? '')) {
    rows.push(splitCells(lines[i] ?? ''));
    i += 1;
  }
  return { html: renderTable(headers, rows), next: i };
}

/** 尝试消费一个引用块 */
function tryQuote(lines: string[], start: number): { html: string; next: number } | null {
  if (!isQuote(lines[start] ?? '')) return null;

  const body: string[] = [];
  let i = start;
  while (i < lines.length && isQuote(lines[i] ?? '')) {
    body.push((lines[i] ?? '').replace(/^>\s?/, ''));
    i += 1;
  }
  return { html: renderQuote(body.join(' ')), next: i };
}

/** 尝试消费一个列表 */
function tryList(lines: string[], start: number): { html: string; next: number } | null {
  const line = lines[start] ?? '';
  if (!isListItem(line)) return null;

  const ordered = /^\s*\d+\./.test(line);
  const items: string[] = [];
  let i = start;
  while (i < lines.length && isListItem(lines[i] ?? '')) {
    items.push((lines[i] ?? '').replace(/^\s*([-*+]|\d+\.)\s+/, ''));
    i += 1;
  }
  return { html: renderList(ordered, items), next: i };
}

/** 尝试消费一段连续文本 */
function tryParagraph(lines: string[], start: number): { html: string; next: number } | null {
  const para: string[] = [];
  let i = start;
  while (i < lines.length && isParagraphLine(lines[i] ?? '')) {
    para.push(lines[i] ?? '');
    i += 1;
  }
  if (para.length === 0) return null;
  return { html: renderParagraph(para.join(' ')), next: i };
}

/** 按顺序尝试各种块，返回第一个命中的结果 */
const BLOCK_PARSERS = [tryCodeBlock, tryTable, tryQuote, tryList, tryParagraph] as const;

// ── 主循环 ─────────────────────────────────────────────────────

/** 把一份 Markdown 渲染成 HTML 字符串（调用方负责放在已有容器里） */
export function renderMarkdown(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const html: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      html.push(renderHeading((heading[1] ?? '').length, heading[2] ?? ''));
      i += 1;
      continue;
    }

    if (line.trim() === '') {
      i += 1;
      continue;
    }

    let consumed = false;
    for (const parse of BLOCK_PARSERS) {
      const result = parse(lines, i);
      if (result) {
        html.push(result.html);
        i = result.next;
        consumed = true;
        break;
      }
    }

    // 理论上不可达（tryParagraph 会兜住所有非空行），
    // 但保留前进保证不会死循环 —— 否则一个未识别的行会卡住整个渲染
    if (!consumed) {
      html.push(renderParagraph(line));
      i += 1;
    }
  }

  return html.join('\n');
}
