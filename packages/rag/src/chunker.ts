/**
 * 文档切分。
 *
 * 为什么自己写而不用 LangChain：切分策略是 RAG 质量的第一杠杆，
 * 必须能精确控制（按 Markdown 标题、按代码块、按中英文句末标点），
 * 通用库的默认行为在中文/技术文档上经常切坏。
 *
 * 策略：
 *   - recursive：按「段落 → 句子 → 字符」逐级回退，尽量保持语义完整
 *   - markdown：优先按标题层级切，保留 heading 路径到 metadata
 *   - fixed：定长窗口（兜底，最快）
 *   - semantic：句子聚合到阈值（不调模型，靠句子边界近似语义）
 */
import { estimateTokens } from '@orbit/llm';

export type ChunkStrategy = 'recursive' | 'semantic' | 'markdown' | 'fixed';

export interface ChunkOptions {
  /** 目标 chunk 大小（按 token 计，不是字符） */
  chunkSize?: number;
  /** 相邻 chunk 的重叠 token 数 */
  chunkOverlap?: number;
  strategy?: ChunkStrategy;
}

export interface Chunk {
  ordinal: number;
  content: string;
  tokenCount: number;
  /** 来源定位：页码、标题路径等 */
  metadata: Record<string, unknown>;
}

const DEFAULT_CHUNK_SIZE = 800;
const DEFAULT_OVERLAP = 120;

/** 中英文通用的句子边界 */
const SENTENCE_BOUNDARY = /(?<=[。！？；\n])|(?<=[.!?]\s)/u;

/**
 * 按 Markdown 标题切分，保留层级路径。
 *
 * 返回三项标题信息：
 *   - `heading`：**路径**（`手册 > 第三章 > 密钥管理`），用于 metadata 与引用回链
 *   - `headingMarkdown`：**本节原始标题**（`### 密钥管理`）
 *   - `headingMarkdownChain`：**从顶层到本节的 Markdown 标题链**
 *     （`# 手册\n\n### 密钥管理`），用于 chunk 正文
 *
 * 为什么 chunk 正文要用「链」而不是只放本节标题：
 *   只有 `## 流程` 时，脱离上下文看不出它属于「退款政策」，
 *   检索命中后模型也无法判断相关性。带上父级后每块自解释。
 */
function splitMarkdown(text: string): Array<{
  heading: string;
  headingMarkdown: string;
  headingMarkdownChain: string;
  level: number;
  body: string;
}> {
  const lines = text.split('\n');
  const sections: Array<{
    heading: string;
    headingMarkdown: string;
    headingMarkdownChain: string;
    level: number;
    body: string;
  }> = [];
  /** 每一层的 { 标题, 原始 Markdown 行 } */
  const stack: Array<{ title: string; markdown: string }> = [];
  let current: {
    heading: string;
    headingMarkdown: string;
    headingMarkdownChain: string;
    level: number;
    lines: string[];
  } = { heading: '', headingMarkdown: '', headingMarkdownChain: '', level: 0, lines: [] };

  const flush = (): void => {
    if (current.lines.length > 0 || current.heading) {
      sections.push({
        heading: current.heading,
        headingMarkdown: current.headingMarkdown,
        headingMarkdownChain: current.headingMarkdownChain,
        level: current.level,
        body: current.lines.join('\n').trim(),
      });
    }
  };

  for (const line of lines) {
    const match = /^(#{1,6})\s+(.*)$/.exec(line);
    if (match) {
      flush();
      const level = match[1]?.length ?? 1;
      const title = match[2]?.trim() ?? '';
      const markdown = `${'#'.repeat(level)} ${title}`;

      stack.length = level - 1;
      stack[level - 1] = { title, markdown };

      const chain = stack.filter(Boolean);
      current = {
        heading: chain.map((h) => h.title).join(' > '),
        headingMarkdown: markdown,
        headingMarkdownChain: chain.map((h) => h.markdown).join('\n\n'),
        level,
        lines: [],
      };
    } else {
      current.lines.push(line);
    }
  }
  flush();
  return sections.filter((s) => s.body.length > 0 || s.heading.length > 0);
}

/** 把一段长文本按句子切成不超过 maxTokens 的块 */
function splitBySentences(text: string, maxTokens: number): string[] {
  const sentences = text.split(SENTENCE_BOUNDARY).filter((s) => s.trim().length > 0);
  const result: string[] = [];
  let buffer = '';

  for (const sentence of sentences) {
    if (estimateTokens(buffer + sentence) > maxTokens && buffer.length > 0) {
      result.push(buffer.trim());
      buffer = sentence;
    } else {
      buffer += sentence;
    }
  }
  if (buffer.trim().length > 0) result.push(buffer.trim());

  // 极端情况：单句超长（比如一大段无标点的代码），按字符硬切
  return result.flatMap((chunk) => {
    if (estimateTokens(chunk) <= maxTokens * 1.5) return [chunk];
    const charLimit = Math.floor(maxTokens * 2.5);
    const pieces: string[] = [];
    for (let i = 0; i < chunk.length; i += charLimit) {
      pieces.push(chunk.slice(i, i + charLimit));
    }
    return pieces;
  });
}

/** 生成重叠尾部：取最后 overlapTokens 个 token 对应的文本近似 */
function tailOverlap(text: string, overlapTokens: number): string {
  if (overlapTokens <= 0) return '';
  const approxChars = overlapTokens * 2; // 中英混合的粗略换算
  if (text.length <= approxChars) return text;
  const tail = text.slice(-approxChars);
  // 尽量从句子边界开始，避免半个词
  const boundaryIndex = tail.search(/[。！？；.!?]/u);
  return boundaryIndex >= 0 && boundaryIndex < tail.length - 1
    ? tail.slice(boundaryIndex + 1)
    : tail;
}

interface RawChunk {
  content: string;
  metadata: Record<string, unknown>;
}

/** markdown 策略：按标题切分，标题路径拼进正文（metadata 不参与全文检索） */
function chunkMarkdownSections(text: string, chunkSize: number): RawChunk[] {
  const raw: RawChunk[] = [];
  const sections = splitMarkdown(text);
  if (sections.length === 0) {
    raw.push({ content: text.trim(), metadata: {} });
    return raw;
  }

  for (const section of sections) {
    const pieces = splitBySentences(section.body, chunkSize);

    /**
     * ⚠️ 只有标题、没有正文的 section 也必须产出 chunk。
     *
     * 早期只在 `pieces` 上循环 —— 空 body 得到空数组，整节被丢弃。
     * 后果：一份**只有标题的 Markdown 大纲**（如目录页）会切出 0 个 chunk，
     * 而入库流程要求 chunks.length > 0，于是上传直接失败：
     *   「切分后没有得到任何片段」。
     *
     * 用户看到的是"上传失败"，很难联想到"因为我的文档只有标题"。
     * 现在退化为「标题即内容」，至少能索引、能搜到。
     */
    if (pieces.length === 0) {
      const fallback = section.headingMarkdownChain || section.heading;
      if (fallback.trim().length > 0) {
        raw.push({
          content: fallback,
          metadata: {
            heading: section.heading,
            ...(section.headingMarkdown ? { headingMarkdown: section.headingMarkdown } : {}),
            ...(section.level ? { headingLevel: section.level } : {}),
            headingOnly: true,
          },
        });
      }
      continue;
    }

    for (const piece of pieces) {
      if (piece.trim().length === 0) continue;
      raw.push({
        /**
         * chunk 正文 = 标题路径（Markdown 形式）+ 该节正文。
         *
         * ── 为什么带**完整路径**而不是只带自己的标题 ──
         *
         * 只有 `## 流程` 时，脱离上下文看不出这是「退款政策」的流程，
         * 检索命中后模型也无法知道所属文档/章节 —— 实测这类块
         * 在跨文档检索里很容易被误判为通用内容。
         *
         * 带上父级（`# 退款政策` → `## 流程`）后每块自解释，
         * 代价只是每块多十几个 token。
         *
         * ── 为什么不只放 metadata ──
         *
         * metadata 不进全文检索（ILIKE / tsvector 只看 content），
         * 标题若只在 metadata 里，按标题关键词搜索时会漏掉。
         */
        content: section.headingMarkdownChain
          ? `${section.headingMarkdownChain}\n\n${piece}`
          : piece,
        metadata: {
          heading: section.heading,
          ...(section.headingMarkdown ? { headingMarkdown: section.headingMarkdown } : {}),
          ...(section.level ? { headingLevel: section.level } : {}),
        },
      });
    }
  }
  return raw;
}

/** fixed 策略：按字符窗口切，带 offset 元数据 */
function chunkFixed(text: string, chunkSize: number, overlap: number): RawChunk[] {
  const raw: RawChunk[] = [];
  const charLimit = Math.floor(chunkSize * 2.5);
  const step = Math.max(charLimit - Math.floor(overlap * 2.5), 1);
  for (let i = 0; i < text.length; i += step) {
    const slice = text.slice(i, i + charLimit).trim();
    if (slice.length > 0) raw.push({ content: slice, metadata: { offset: i } });
  }
  return raw;
}

/**
 * 主入口：把文档正文切成 chunk 列表。
 */
export function chunkDocument(text: string, options: ChunkOptions = {}): Chunk[] {
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const overlap = Math.min(options.chunkOverlap ?? DEFAULT_OVERLAP, Math.floor(chunkSize / 2));
  const strategy = options.strategy ?? 'recursive';

  if (!text.trim()) return [];

  let raw: RawChunk[];
  if (strategy === 'markdown') {
    raw = chunkMarkdownSections(text, chunkSize);
  } else if (strategy === 'fixed') {
    raw = chunkFixed(text, chunkSize, overlap);
  } else {
    // recursive 与 semantic 共用句子级聚合，差异在 semantic 更偏好句末边界
    raw = splitBySentences(text, chunkSize).map((piece) => ({
      content: piece,
      metadata: {},
    }));
  }

  // 加重叠：把上一块尾部拼到当前块开头（仅对非 markdown 策略）
  const chunks: Chunk[] = [];
  let ordinal = 0;
  let previousTail = '';

  for (const item of raw) {
    const withOverlap =
      strategy === 'markdown' || previousTail.length === 0
        ? item.content
        : `${previousTail}\n${item.content}`.trim();

    chunks.push({
      ordinal,
      content: withOverlap,
      tokenCount: estimateTokens(withOverlap),
      metadata: item.metadata,
    });
    ordinal += 1;
    previousTail = tailOverlap(item.content, overlap);
  }

  return chunks;
}

/**
 * 文本预处理：清掉 PDF 抽取常见的脏字符、合并硬换行。
 *
 * 不做这个，向量里会混进大量噪声，召回质量明显下降。
 *
 * ⚠️ 关键约束：**不能破坏 Markdown 结构**。
 * PDF/纯文本抽取的硬换行需要合并（一行被截断成两行），但 Markdown 的标题、
 * 列表项、表格行、代码块依赖换行来界定语义。如果无差别合并所有单个换行，
 * `## 标题\n正文` 会变成 `## 标题 正文`，`splitMarkdown()` 就再也识别不出标题，
 * markdown 切分策略会静默退化。
 *
 * 所以这里按行判断：只有「两侧都是普通正文」时才合并。
 */

const RE_HEADING = /^\s{0,3}#{1,6}\s/;
const RE_LIST_ITEM = /^\s{0,3}(?:[-*+]|\d{1,3}[.)])\s/;
const RE_FENCE = /^\s{0,3}(?:```|~~~)/;
const RE_TABLE_ROW = /^\s*\|/;
const RE_BLOCKQUOTE = /^\s*>/;
const RE_HR = /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;

/** 该行承载结构语义，前后换行必须保留 */
function isStructural(line: string): boolean {
  return (
    RE_HEADING.test(line) ||
    RE_LIST_ITEM.test(line) ||
    RE_FENCE.test(line) ||
    RE_TABLE_ROW.test(line) ||
    RE_BLOCKQUOTE.test(line) ||
    RE_HR.test(line)
  );
}

const RE_CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/** 判断两行是否应当合并（上一行是硬换行断开的断句） */
function shouldJoin(previous: string, next: string, insideCodeFence: boolean): boolean {
  if (insideCodeFence) return false;
  if (previous.trim().length === 0 || next.trim().length === 0) return false;
  if (isStructural(previous) || isStructural(next)) return false;
  return true;
}

/** 合并两行正文：中文之间不补空格，英文补空格，连字符断词直接拼接 */
function joinLines(previous: string, next: string): string {
  const lastChar = previous.slice(-1);
  const firstChar = next.slice(0, 1);

  // 英文断词：`inter-\nnational` → `international`
  if (lastChar === '-' && /[a-z]/i.test(firstChar)) {
    return previous.slice(0, -1) + next.trimStart();
  }
  // 中文之间不补空格
  if (RE_CJK.test(lastChar) || RE_CJK.test(firstChar)) {
    return previous + next.trimStart();
  }
  return `${previous.trimEnd()} ${next.trimStart()}`;
}

export function normalizeText(raw: string): string {
  const cleaned = raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u00ad\u200b-\u200d\ufeff]/g, '') // 软连字符 / 零宽字符
    .replace(/[ \t]{2,}/g, ' ');

  const lines = cleaned.split('\n');
  const out: string[] = [];
  let insideCodeFence = false;

  for (const line of lines) {
    if (RE_FENCE.test(line)) insideCodeFence = !insideCodeFence;

    const previous = out[out.length - 1];
    if (previous === undefined || !shouldJoin(previous, line, insideCodeFence)) {
      out.push(line);
      continue;
    }
    out[out.length - 1] = joinLines(previous, line);
  }

  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
