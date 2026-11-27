'use client';

import { cn } from '@orbit/ui';
import { Check, Copy } from 'lucide-react';
import { type ReactNode, useState } from 'react';

type Block =
  | { type: 'code'; lang: string; content: string }
  | { type: 'heading'; level: 1 | 2 | 3; content: string }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; items: string[] }
  | { type: 'hr' }
  | { type: 'paragraph'; lines: string[] };

const HEADING_RE = /^(#{1,3})\s+(.+)$/;
const UL_RE = /^[-*+]\s+(.+)$/;
const OL_RE = /^\d+\.\s+(.+)$/;
const HR_RE = /^(-{3,}|\*{3,}|_{3,})$/;

function isSafeUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function renderInlineMatch(token: string, key: string): ReactNode {
  if (token.startsWith('`') && token.endsWith('`')) {
    return (
      <code
        key={key}
        className="rounded-md border border-border/70 bg-surface px-1.5 py-0.5 font-mono text-[0.84em] text-foreground"
      >
        {token.slice(1, -1)}
      </code>
    );
  }
  if (token.startsWith('**') && token.endsWith('**')) {
    return (
      <strong key={key} className="font-semibold text-foreground">
        {parseInlineTokens(token.slice(2, -2))}
      </strong>
    );
  }
  if (token.startsWith('~~') && token.endsWith('~~')) {
    return (
      <del key={key} className="text-muted-foreground line-through">
        {token.slice(2, -2)}
      </del>
    );
  }
  if (token.startsWith('*') && token.endsWith('*')) {
    return (
      <em key={key} className="italic">
        {token.slice(1, -1)}
      </em>
    );
  }
  if (token.startsWith('[')) {
    const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
    if (linkMatch?.[2] && isSafeUrl(linkMatch[2])) {
      return (
        <a
          key={key}
          href={linkMatch[2]}
          target="_blank"
          rel="noreferrer noopener"
          className="font-medium text-slate-accent underline decoration-slate-accent/35 underline-offset-3 transition-colors hover:decoration-slate-accent"
        >
          {linkMatch[1]}
        </a>
      );
    }
  }
  return token;
}

function parseInlineTokens(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(\[[^\]]+\]\([^)]+\)|`[^`]+`|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*\s][^*]*\*)/g;
  let lastIndex = 0;
  let keyCounter = 0;

  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      nodes.push(text.slice(lastIndex, start));
    }
    keyCounter += 1;
    nodes.push(renderInlineMatch(match[0], `tok-${keyCounter}`));
    lastIndex = start + match[0].length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

function isBlockStarter(trimmed: string): boolean {
  return (
    !trimmed ||
    trimmed.startsWith('```') ||
    HEADING_RE.test(trimmed) ||
    HR_RE.test(trimmed) ||
    trimmed.startsWith('>') ||
    UL_RE.test(trimmed) ||
    OL_RE.test(trimmed)
  );
}

function readCodeBlock(lines: string[], start: number): { block: Block; next: number } {
  const lang = (lines[start] ?? '').trim().slice(3).trim();
  const codeLines: string[] = [];
  let cursor = start + 1;
  while (cursor < lines.length && !(lines[cursor] ?? '').trim().startsWith('```')) {
    codeLines.push(lines[cursor] ?? '');
    cursor += 1;
  }
  return {
    block: { type: 'code', lang, content: codeLines.join('\n') },
    next: cursor < lines.length ? cursor + 1 : cursor,
  };
}

function readMatchedLines(
  lines: string[],
  start: number,
  matcher: (trimmed: string) => string | null,
): { items: string[]; next: number } {
  const items: string[] = [];
  let cursor = start;
  while (cursor < lines.length) {
    const extracted = matcher((lines[cursor] ?? '').trim());
    if (extracted === null) break;
    items.push(extracted);
    cursor += 1;
  }
  return { items, next: cursor };
}

function parseSingleBlock(lines: string[], index: number): { block: Block | null; next: number } {
  const trimmed = (lines[index] ?? '').trim();
  if (!trimmed) return { block: null, next: index + 1 };

  if (trimmed.startsWith('```')) return readCodeBlock(lines, index);

  const headingMatch = HEADING_RE.exec(trimmed);
  if (headingMatch?.[1] && headingMatch[2]) {
    return {
      block: {
        type: 'heading',
        level: headingMatch[1].length as 1 | 2 | 3,
        content: headingMatch[2],
      },
      next: index + 1,
    };
  }

  if (HR_RE.test(trimmed)) return { block: { type: 'hr' }, next: index + 1 };

  if (trimmed.startsWith('>')) {
    const { items, next } = readMatchedLines(lines, index, (t) =>
      t.startsWith('>') ? t.replace(/^>\s?/, '') : null,
    );
    return { block: { type: 'blockquote', lines: items }, next };
  }

  if (UL_RE.test(trimmed)) {
    const { items, next } = readMatchedLines(lines, index, (t) => UL_RE.exec(t)?.[1] ?? null);
    return { block: { type: 'ul', items }, next };
  }

  if (OL_RE.test(trimmed)) {
    const { items, next } = readMatchedLines(lines, index, (t) => OL_RE.exec(t)?.[1] ?? null);
    return { block: { type: 'ol', items }, next };
  }

  const paraLines: string[] = [];
  let cursor = index;
  while (cursor < lines.length && !isBlockStarter((lines[cursor] ?? '').trim())) {
    paraLines.push(lines[cursor] ?? '');
    cursor += 1;
  }
  return paraLines.length > 0
    ? { block: { type: 'paragraph', lines: paraLines }, next: cursor }
    : { block: null, next: index + 1 };
}

function parseBlocks(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let index = 0;
  while (index < lines.length) {
    const { block, next } = parseSingleBlock(lines, index);
    if (block) blocks.push(block);
    index = next;
  }
  return blocks;
}

function CodeBlock({ lang, content }: { lang: string; content: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // 忽略剪贴板权限拒绝
    }
  };

  return (
    <div className="my-3 overflow-hidden rounded-xl border border-border bg-surface/80">
      <div className="flex items-center justify-between border-b border-border/80 bg-muted/60 px-3.5 py-1.5">
        <span className="font-mono text-[11px] text-muted-foreground">{lang || 'code'}</span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-card hover:text-foreground"
        >
          {copied ? (
            <>
              <Check className="size-3 text-[#1e6b45]" aria-hidden="true" />
              已复制
            </>
          ) : (
            <>
              <Copy className="size-3" aria-hidden="true" />
              复制
            </>
          )}
        </button>
      </div>
      <pre className="soft-scrollbar overflow-x-auto p-3.5 font-mono text-xs leading-relaxed text-foreground">
        <code>{content}</code>
      </pre>
    </div>
  );
}

/** 零依赖、XSS 安全的 Markdown 渲染器（用于流式 AI 回复） */
export function MarkdownContent({ content, className }: { content: string; className?: string }) {
  const blocks = parseBlocks(content);

  return (
    <div className={cn('space-y-3 text-sm leading-7 text-foreground', className)}>
      {blocks.map((block, index) => {
        const key = `${block.type}-${index}`;
        switch (block.type) {
          case 'code':
            return <CodeBlock key={key} lang={block.lang} content={block.content} />;
          case 'heading': {
            const headingClasses = {
              1: 'mt-4 text-lg font-semibold tracking-[-0.02em]',
              2: 'mt-3 text-base font-semibold tracking-[-0.015em]',
              3: 'mt-2.5 text-sm font-semibold',
            }[block.level];
            return (
              <p key={key} className={headingClasses}>
                {parseInlineTokens(block.content)}
              </p>
            );
          }
          case 'blockquote':
            return (
              <blockquote
                key={key}
                className="border-l-2 border-accent/60 bg-surface/60 px-3.5 py-2 text-sm text-muted-foreground"
              >
                {block.lines.map((line, lineIndex) => (
                  <p key={`${key}-${lineIndex}`}>{parseInlineTokens(line)}</p>
                ))}
              </blockquote>
            );
          case 'ul':
            return (
              <ul key={key} className="list-disc space-y-1 pl-5 marker:text-muted-foreground">
                {block.items.map((item, itemIndex) => (
                  <li key={`${key}-${itemIndex}`}>{parseInlineTokens(item)}</li>
                ))}
              </ul>
            );
          case 'ol':
            return (
              <ol key={key} className="list-decimal space-y-1 pl-5 marker:text-muted-foreground">
                {block.items.map((item, itemIndex) => (
                  <li key={`${key}-${itemIndex}`}>{parseInlineTokens(item)}</li>
                ))}
              </ol>
            );
          case 'hr':
            return <hr key={key} className="border-border" />;
          case 'paragraph':
            return (
              <p key={key} className="whitespace-pre-wrap wrap-break-word">
                {parseInlineTokens(block.lines.join('\n'))}
              </p>
            );
          default:
            return null;
        }
      })}
    </div>
  );
}
