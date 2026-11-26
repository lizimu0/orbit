import type { ParsedDocument } from './parsers.js';

/**
 * PDF 文本抽取。
 *
 * 为什么单独一个文件而不是塞进 parsers.ts：
 *   1. 它是**唯一异步的解析器**（unpdf 需要 await WASM 初始化）；
 *      混进同步解析器集合会让类型与调用方都变复杂；
 *   2. 它引外部依赖（unpdf/pdjs），而 parsers.ts 刻意保持零依赖——
 *      前端/边缘环境将来可能要 import 那批纯函数，不该被 pdfjs 拖累。
 *
 * 实测结论（用含中文的真实 PDF 验证）：
 *   - 中文与全角标点（，：→）都能正确提取
 *   - mergePages:false 可按页返回，正好用来做引用定位
 *   - 零传递依赖（unpdf 自带 pdfjs 构建产物），约 3MB
 *
 * 已知限制：
 *   - **扫描件（图片型 PDF）提取不出文本** → 明确报错并提示需要 OCR，
 *     而不是静默返回空文档（那会让用户以为上传成功、检索永远为空）
 *   - 加密 PDF 无法打开 → 报可读错误
 */

export interface PdfParseResult extends ParsedDocument {
  /** 每页文本，供切分时标注页码 */
  pages: string[];
}

export class PdfEncryptedError extends Error {
  readonly code = 'PDF_ENCRYPTED';
  constructor() {
    super(
      'PDF 已加密，无法提取文本。请先解除密码保护后再上传，' +
        '或改用其他格式（如导出的 Markdown / Word）。',
    );
    this.name = 'PdfEncryptedError';
  }
}

export class PdfNoTextError extends Error {
  readonly code = 'PDF_NO_TEXT';
  constructor(fileName: string, pageCount: number) {
    super(
      `PDF「${fileName}」没有可提取的文本（共 ${pageCount} 页）。` +
        '这通常是扫描件或图片型 PDF，需要 OCR 才能识别文字——当前版本不支持。' +
        '建议改用原始文档格式（Word / Markdown），或用工具先做 OCR 生成可复制的 PDF。',
    );
    this.name = 'PdfNoTextError';
  }
}

/**
 * 从 PDF 字节抽取文本。
 *
 * @throws PdfEncryptedError 加密 PDF
 * @throws PdfNoTextError    图片型 PDF（无可提取文本）
 */
export async function parsePdf(body: Buffer, fileName: string): Promise<PdfParseResult> {
  // 动态 import：unpdf 体积较大（含 pdfjs 与 WASM），
  // 只在真正处理 PDF 时才加载，不影响 API 进程启动与冷启动时间。
  const { extractText, getDocumentProxy } = await import('unpdf');

  let pdf: Awaited<ReturnType<typeof getDocumentProxy>>;
  try {
    // 复制一份：unpdf 会持有并可能转移底层 buffer，避免影响调用方
    pdf = await getDocumentProxy(new Uint8Array(body));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/password|encrypt/i.test(message)) throw new PdfEncryptedError();
    throw new Error(`PDF 打开失败：${message}`);
  }

  let result: Awaited<ReturnType<typeof extractText>>;
  try {
    result = await extractText(pdf, { mergePages: false });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/password|encrypt/i.test(message)) throw new PdfEncryptedError();
    throw new Error(`PDF 文本提取失败：${message}`);
  }

  const rawPages = Array.isArray(result.text) ? result.text : [result.text];
  const pages = rawPages.map((page) => normalizePdfPage(page ?? ''));

  const combined = pages.join('\n\n').trim();
  if (combined.length === 0) {
    throw new PdfNoTextError(fileName, result.totalPages ?? pages.length);
  }

  // 第一页的第一行通常是大标题，用来做 metadata 展示。
  // 注意：PDF 提取的换行语义不可靠——同一页内的多行可能被合并成一行
  // （英文按空格拼接），所以这里再按句号/冒号截断，避免把整段塞进标题。
  const rawFirstLine =
    combined
      .split('\n')
      .find((line) => line.trim().length > 0)
      ?.trim() ?? null;
  const firstLine = rawFirstLine
    ? (() => {
        const cut = rawFirstLine.search(/[。．.:：!?！？]/);
        const candidate = cut > 0 ? rawFirstLine.slice(0, cut).trim() : rawFirstLine;
        // 再兜一层长度上限：标题不该是一整段
        return candidate.length > 60 ? `${candidate.slice(0, 60)}…` : candidate;
      })()
    : null;

  return {
    text: combined,
    pages,
    metadata: {
      pageCount: result.totalPages ?? pages.length,
      firstLine,
      // 有文本的页数：扫描件里可能部分是文本页、部分是图片页
      textPageCount: pages.filter((page) => page.trim().length > 0).length,
    },
    parser: 'pdf',
  };
}

/**
 * 单页文本归一化。
 *
 * PDF 提取的常见噪声：
 *   - 每行末尾多余空格
 *   - 连字符断词（`refund-` 换行 `policy`）需要拼接
 *   - 页眉页脚产生的孤立短行
 *
 * 这里只做「安全的」处理：合并连字符断词、压缩空白。
 * 不做去页眉页脚——那需要更复杂的启发式，容易误删正文。
 */
function normalizePdfPage(raw: string): string {
  return (
    raw
      .replace(/\r\n?/g, '\n')
      // 中文之间不补空格，英文补一个空格
      .replace(/([^\n])\n([^\n])/g, (_match, a: string, b: string) => {
        if (/[\u4e00-\u9fff]/.test(a) && /[\u4e00-\u9fff]/.test(b)) return `${a}${b}`;
        if (/-$/.test(a)) return `${a.slice(0, -1)}${b}`;
        return `${a} ${b}`;
      })
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  );
}

/**
 * 把「每页文本」映射到 chunk 的页码。
 *
 * 切分器只拿到整篇文本，无法知道某个 chunk 在第几页。
 * 这里用「累计字符数与页边界的对应关系」反推：
 *   chunk 在全文中的起始偏移 → 落在哪一页。
 *
 * 为什么不用「每页单独切分」：
 *   跨页的段落会被硬切断，破坏语义完整性。
 *   先合并再切分、事后回填页码，是更好的取舍。
 */
export function pageForOffset(pages: string[], offset: number): number | null {
  if (pages.length === 0) return null;

  let cursor = 0;
  for (let index = 0; index < pages.length; index += 1) {
    const pageLength = (pages[index] ?? '').length;
    // join('\n\n') 的分隔符也要计入
    const pageEnd = cursor + pageLength;
    if (offset <= pageEnd) return index + 1;
    cursor = pageEnd + 2; // '\n\n'
  }
  return pages.length;
}
