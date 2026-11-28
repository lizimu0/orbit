/**
 * 文档正文抽取。
 *
 * 设计原则：
 *   1. **零外部依赖**：纯文本 / Markdown / HTML / CSV 自己解析。
 *      PDF/DOCX 需要专门库，留到独立 PR（见 resolveParser 的抛错信息）。
 *   2. 每个解析器返回**纯文本 + 结构化元信息**（页数、标题），
 *      元信息会被切分器写进 chunk.metadata，用于引用回链。
 *   3. 不在这里做清洗（normalizeText）；解析与清洗分开，
 *      这样「解析器输出质量」与「清洗规则」可以独立测试与迭代。
 */

export interface ParsedDocument {
  text: string;
  /** 结构化元信息：标题、页数、行数等，会进 document.metadata */
  metadata: Record<string, unknown>;
  /** 解析器标识，便于排障（"是哪个解析器出的问题"） */
  parser: string;
}

export type SupportedMimeType =
  | 'text/plain'
  | 'text/markdown'
  | 'text/html'
  | 'text/csv'
  | 'application/json';

/** 根据扩展名/mime 决定用哪个解析器 */
export function resolveParser(mimeType: string, fileName: string): ParserFn {
  const ext = /\.([a-z0-9]+)$/i.exec(fileName)?.[1]?.toLowerCase() ?? '';

  if (mimeType === 'application/pdf' || ext === 'pdf') {
    // PDF 是异步解析器（unpdf 需要 await），不能在这里返回同步 ParserFn。
    // 调用方应使用 resolveParserAsync()。这里抛错是为了防止误用。
    throw new Error('PDF 是异步解析器，请使用 resolveParserAsync() 或 parseDocumentAsync()。');
  }
  if (
    mimeType.includes('officedocument.wordprocessingml') ||
    mimeType === 'application/msword' ||
    ext === 'docx' ||
    ext === 'doc'
  ) {
    throw new UnsupportedFormatError(
      'Word 解析尚未实现。当前支持：txt / md / html / csv / json / pdf。' +
        'DOCX 需要额外依赖（如 mammoth），计划在后续版本加入。',
    );
  }

  if (mimeType === 'text/html' || ext === 'html' || ext === 'htm') return parseHtml;
  if (mimeType === 'text/markdown' || ext === 'md' || ext === 'markdown') return parseMarkdown;
  if (mimeType === 'text/csv' || ext === 'csv') return parseCsv;
  if (mimeType === 'application/json' || ext === 'json') return parseJson;
  if (mimeType.startsWith('text/') || ext === 'txt') return parsePlainText;

  throw new UnsupportedFormatError(
    `不支持的文件类型：${mimeType || '(未知)'}（文件：${fileName}）。` +
      '当前支持：txt / md / html / csv / json / pdf。',
  );
}

/** 是否为需要异步解析的格式 */
export function isAsyncFormat(mimeType: string, fileName: string): boolean {
  const ext = /\.([a-z0-9]+)$/i.exec(fileName)?.[1]?.toLowerCase() ?? '';
  return mimeType === 'application/pdf' || ext === 'pdf';
}

/**
 * 统一入口：同步解析器与异步解析器都走这里。
 *
 * 为什么不让所有解析器都改异步：
 *   同步的那几个（txt/md/html/csv/json）在测试里用起来更简单，
 *   而且它们确实不需要 await。只在边界上做一次统一，成本最低。
 *
 * 返回值多一个 pages 字段：只有 PDF 会填充（用于引用定位页码）。
 */
export async function parseDocumentAsync(
  body: Buffer,
  mimeType: string,
  fileName: string,
): Promise<ParsedDocument & { pages?: string[] }> {
  if (isAsyncFormat(mimeType, fileName)) {
    const { parsePdf } = await import('./pdf.js');
    return parsePdf(body, fileName);
  }

  const parser = resolveParser(mimeType, fileName);
  return parser(body, fileName);
}

export class UnsupportedFormatError extends Error {
  readonly code = 'UNSUPPORTED_FORMAT';
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedFormatError';
  }
}

export type ParserFn = (body: Buffer, fileName: string) => ParsedDocument;

// ---------------------------------------------------------------------------
// 纯文本
// ---------------------------------------------------------------------------

export const parsePlainText: ParserFn = (body) => {
  const text = body.toString('utf8');
  const lines = text.split('\n').length;
  return {
    text,
    metadata: { lines },
    parser: 'plain-text',
  };
};

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

/**
 * Markdown 解析：**保留原始标记**。
 *
 * 为什么不去掉 `#`、`**` 等标记：
 *   切分器的 markdown 策略依赖 `#` 来识别标题层级，剥掉标记会让它退化为普通切分。
 *   RAG 场景下，标题路径（`产品文档 > 退款 > 时效`）对检索质量帮助很大。
 */
export const parseMarkdown: ParserFn = (body) => {
  const text = body.toString('utf8');
  const headings = [...text.matchAll(/^(#{1,6})\s+(.+)$/gm)].map((m) => ({
    level: m[1]?.length ?? 1,
    title: m[2]?.trim() ?? '',
  }));

  return {
    text,
    metadata: {
      headingCount: headings.length,
      firstHeading: headings[0]?.title ?? null,
      wordCount: text.length,
    },
    parser: 'markdown',
  };
};

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

/** 需要整块丢弃的标签（内容无意义或会污染检索） */
const DROP_TAGS = ['script', 'style', 'noscript', 'iframe', 'svg', 'template'] as const;

/**
 * 线性的「丢弃整块标签」实现（替代 `<tag>[\s\S]*?</tag>` 正则）。
 *
 * ── 为什么要换掉正则 ──
 *
 *   `<script\b[^>]*>[\s\S]*?</script>` 在**未闭合**的输入上是二次方复杂度：
 *   引擎会对每个疑似开始标记尝试匹配到末尾再回溯。
 *
 *   实测（真实 parseHtml）：
 *     60 KB 嵌套未闭合标签 → 256 ms
 *     71 KB 嵌套 style        → 209 ms
 *     而 512 KB **正常** HTML 只需 2 ms
 *
 *   也就是说恶意构造能把它放大到数十秒 —— 单线程 Worker 被一个上传文件
 *   卡死，5 条队列全部停摆。这类"合法但恶意"的输入在公开上传接口上很容易触发。
 *
 * ── 实现 ──
 *
 *   扫描一遍找 `<tag`，再从其后向前找 `</tag>`。
 *   找不到结束标记就**丢弃到末尾**（未闭合时后面的内容本来就是标签内的脚本）。
 *   全程只前进不回退，O(N)。
 */
function dropTagBlocks(html: string, tag: string): string {
  const lower = html.toLowerCase();
  const openPrefix = `<${tag}`;
  const closeMarker = `</${tag}`;
  let result = '';
  let cursor = 0;

  while (cursor < html.length) {
    const open = lower.indexOf(openPrefix, cursor);
    if (open === -1) {
      result += html.slice(cursor);
      break;
    }

    // 开始标记必须在标签名后紧跟边界（`<scriptx` 不是 script）
    const after = lower[open + openPrefix.length];
    if (after !== undefined && !/[\s>/]/.test(after)) {
      result += html.slice(cursor, open + openPrefix.length);
      cursor = open + openPrefix.length;
      continue;
    }

    // 向前找结束标记；找不到就丢弃到末尾
    const close = lower.indexOf(closeMarker, open);
    if (close === -1) {
      result += html.slice(cursor, open);
      cursor = html.length;
      break;
    }

    // 结束标记之后找 '>'（跳过 `</script >` 这类空白）
    const gt = lower.indexOf('>', close);
    if (gt === -1) {
      result += html.slice(cursor, open);
      cursor = html.length;
      break;
    }

    result += html.slice(cursor, open);
    cursor = gt + 1;
  }

  return result;
}

/**
 * HTML → 纯文本。
 *
 * 用正则而非解析器：为了零依赖。
 * 这不是通用的 HTML 解析器（不处理畸形嵌套），但对「网页正文抽取」够用——
 * 我们要的是文字内容，不是 DOM 结构。
 *
 * 关键处理：
 *   - 丢 script/style（否则 JS 代码会混进向量，严重拉低质量）
 *   - 保留标题为 Markdown `#`（让下游 markdown 切分器能识别层级）
 *   - 块级标签转成换行，保证段落边界
 *   - 解码常见实体
 */
export const parseHtml: ParserFn = (body, fileName) => {
  let html = body.toString('utf8');

  // 丢整块标签：用线性扫描器而不是回溯正则（见 dropTagBlocks 的说明）
  for (const tag of DROP_TAGS) {
    html = dropTagBlocks(html, tag);
  }

  const title = /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]?.trim() ?? null;

  /**
   * ⚠️ 标题/列表的正则也要避免回溯。
   *
   * 原来用 `<h([1-6])[^>]*>([\s\S]*?)</h\1>`：`[\s\S]*?` 在未闭合时同样会
   * 逐字符回溯。改成 `[^<]*`（不含 `<` 的连续文本）——
   * 标题内部本来就不该有标签，这样既更快也更准确。
   */
  html = html.replace(/<h([1-6])[^>]*>([^<]*)<\/h\1>/gi, (_m, level: string, inner: string) => {
    const text = inner.trim();
    return `\n\n${'#'.repeat(Number(level))} ${text}\n\n`;
  });

  // 列表项加前缀，保留结构（同样避免 [\s\S]*?）
  html = html.replace(/<li[^>]*>([^<]*)<\/li>/gi, (_m, inner: string) => `\n- ${inner.trim()}`);

  // 块级元素 → 换行
  html = html.replace(/<\/?(p|div|section|article|br|hr|tr|table|ul|ol|blockquote)[^>]*>/gi, '\n');

  const text = decodeEntities(stripTags(html))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (text.length === 0) {
    throw new Error(`HTML 解析后没有任何文本内容（文件：${fileName}）。可能是纯脚本渲染的页面。`);
  }

  return {
    text,
    metadata: {
      title,
      chars: text.length,
    },
    parser: 'html',
  };
};

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, '');
}

/** 常见 HTML 实体解码（够用即可，不引第三方） */
function decodeEntities(text: string): string {
  const map: Record<string, string> = {
    '&nbsp;': ' ',
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&quot;': '"',
    '&#39;': "'",
    '&apos;': "'",
    '&mdash;': '—',
    '&ndash;': '–',
    '&hellip;': '…',
  };
  return text
    .replace(/&[a-z]+;|&#\d+;/gi, (entity) => {
      const named = map[entity.toLowerCase()];
      if (named) return named;
      const code = /^&#(\d+);$/.exec(entity)?.[1];
      return code ? String.fromCodePoint(Number(code)) : entity;
    })
    .replace(/&nbsp;/g, ' ');
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

/**
 * CSV → 文本。
 *
 * 为什么转成「每行一个 `列名: 值` 的段落」而不是保留逗号分隔：
 *   向量化时保留原始 CSV 会让模型难以理解「这一列是什么含义」。
 *   转成键值对后，检索「某产品的退款天数」能命中 `退款天数: 7` 这样的片段。
 *
 * 首行视为表头。不做类型推断——那是数据管道的事，不是 RAG 的事。
 */
export const parseCsv: ParserFn = (body, fileName) => {
  const raw = body.toString('utf8').trim();
  if (!raw) throw new Error(`CSV 文件为空：${fileName}`);

  const rows = parseCsvRows(raw);
  if (rows.length === 0) throw new Error(`CSV 解析后没有数据行：${fileName}`);

  const header = rows[0] ?? [];
  const dataRows = rows.slice(1);

  // 只有表头没有数据行：这是**真实的用户错误**（常见于导出工具只导出了标题）。
  // 必须报错而不是产出空文档——空文档会入库成 0 个 chunk，
  // 用户以为上传成功，实际检索永远为空。
  if (dataRows.length === 0) {
    throw new Error(
      `CSV 只有表头、没有数据行：${fileName}。请检查导出是否完整（表头：${header.join(', ')}）。`,
    );
  }

  const blocks = dataRows.map((row, index) => {
    const pairs = row.map((value, col) => {
      const name = header[col]?.trim() || `列${col + 1}`;
      return `${name}: ${value.trim()}`;
    });
    return `第 ${index + 1} 行\n${pairs.join('\n')}`;
  });

  // 所有数据行都为空（比如 `a,b\n,`）也要拒绝：没有可检索的内容
  const nonEmpty = blocks.filter((block) => block.replace(/^第 \d+ 行\n/, '').trim().length > 0);
  if (nonEmpty.length === 0) {
    throw new Error(`CSV 数据行全部为空：${fileName}。没有可索引的内容。`);
  }

  return {
    text: blocks.join('\n\n'),
    metadata: {
      columns: header.length,
      rows: dataRows.length,
      header,
    },
    parser: 'csv',
  };
};

/**
 * 简易 CSV 解析：支持引号包裹与转义引号（`""`）。
 * 不支持多字符分隔符与自定义 quote——需要时再扩展。
 */
function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];

    if (inQuotes) {
      if (char === '"' && next === '"') {
        field += '"';
        i += 1;
      } else if (char === '"') {
        inQuotes = false;
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"') {
      inQuotes = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (char !== '\r') {
      field += char;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}

// ---------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------

/**
 * JSON → 文本。
 *
 * 把对象展开成 `路径: 值` 的扁平列表。
 * 直接 `JSON.stringify` 会得到一堆括号与引号，向量化后几乎不可检索。
 */
export const parseJson: ParserFn = (body, fileName) => {
  let data: unknown;
  try {
    data = JSON.parse(body.toString('utf8'));
  } catch (error) {
    throw new Error(
      `JSON 格式非法：${fileName}（${error instanceof Error ? error.message : error}）`,
    );
  }

  const lines: string[] = [];
  flatten('', data, lines, 0);

  return {
    text: lines.join('\n'),
    metadata: { keys: lines.length },
    parser: 'json',
  };
};

const MAX_JSON_DEPTH = 20;
const MAX_JSON_LINES = 20_000;

function flatten(prefix: string, value: unknown, out: string[], depth: number): void {
  if (out.length >= MAX_JSON_LINES) return;
  if (depth > MAX_JSON_DEPTH) {
    out.push(`${prefix}: (嵌套过深，已截断)`);
    return;
  }

  if (value === null || value === undefined) {
    out.push(`${prefix}: null`);
  } else if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      flatten(`${prefix}[${index}]`, item, out, depth + 1);
    }
  } else if (typeof value === 'object') {
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      flatten(prefix ? `${prefix}.${key}` : key, inner, out, depth + 1);
    }
  } else {
    out.push(`${prefix}: ${String(value)}`);
  }
}
