import type { ChunkStrategy } from './chunker.js';

/**
 * 切分策略的选择逻辑。
 *
 * 为什么放在 rag 包而不是 worker：
 *   它是「给定文本与配置，决定用哪种切分方式」的纯函数，
 *   属于切分逻辑的一部分，与文档入库的流程无关。
 *   放在这里才能被单测直接覆盖（worker 里的函数难以单测）。
 */

export type ChunkStrategyName = ChunkStrategy;

/** 把任意配置值规整为合法策略（未知值回落 recursive） */
function normalizeStrategy(value: string): ChunkStrategyName {
  switch (value) {
    case 'markdown':
    case 'semantic':
    case 'fixed':
    case 'recursive':
      return value;
    default:
      // 未知策略回落 recursive，而不是抛错：策略是配置项，不该让已上传的文件失败
      return 'recursive';
  }
}

/**
 * 文本是否具备可用的 Markdown 结构。
 *
 * 判据：**至少两行标题**。
 *
 * 为什么不是「一行也够」：只有一个标题的文档通常只是标题 + 一段正文，
 * 按标题切等于不切，反而丢掉了 recursive 的重叠上下文。
 *
 * 为什么要做这个判断：
 *   `chunkStrategy` 的默认值是 `recursive`，它对纯文本合适，但对
 *   **结构化文档（手册 / 政策 / API 文档）会横跨多个章节切成大块**，
 *   实测 1718 字符的手册只切 2 块，一块包含 5 个章节，
 *   导致不同问题总是命中同一块，检索精度上不去。
 *
 *   但也不能盲目全改 markdown：纯文本（无标题）走 markdown 会退化成
 *   一整块，反而比 recursive 差。所以按内容判断。
 */
export function looksLikeMarkdown(text: string): boolean {
  const headingLines = text.split('\n').filter((line) => /^#{1,6}\s+\S/.test(line));
  return headingLines.length >= 2;
}

/**
 * 选择实际使用的切分策略。
 *
 * 优先级：
 *   1. 知识库显式配置了非默认策略 → 用它（尊重用户选择）
 *   2. 配置是默认的 `recursive`，但文本确实是 Markdown 结构 → 用 `markdown`
 *   3. 否则 → 配置值
 *
 * ⚠️ 第 2 条是「智能默认」，不是「覆盖用户设置」。
 *   判断只看 `recursive` 这一个值 —— 因为它是默认值，
 *   用户选它往往只是没改过，而不是真的权衡后决定用硬切。
 *   显式选 `fixed` / `semantic` / `markdown` 的一律照办。
 */
export function resolveChunkStrategy(configured: string, text: string): ChunkStrategyName {
  const declared = normalizeStrategy(configured);
  if (declared !== 'recursive') return declared;
  return looksLikeMarkdown(text) ? 'markdown' : declared;
}
