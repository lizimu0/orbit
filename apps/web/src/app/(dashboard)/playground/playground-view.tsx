'use client';

import { Badge, Button, Card, CardContent, cn, Input, Spinner, useToast } from '@orbit/ui';
import {
  AlertCircle,
  BookOpen,
  Check,
  ChevronDown,
  Copy,
  Database,
  Plus,
  Send,
  Sparkles,
  Square,
  Trash2,
  User,
  Zap,
} from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MarkdownContent } from '@/components/markdown-content';
import { PageHeader } from '@/components/page-header';
import { type ChatMessage, type Citation, useChat } from '@/lib/hooks/use-chat';
import { type KnowledgeBaseDto, listKnowledgeBases } from '@/lib/knowledge-api';

const SUGGESTED_PROMPTS = [
  '总结已选知识库里的核心规则与注意事项',
  '把这份产品文档的关键流程整理成带步骤的清单',
  '帮我起草一封面向企业客户的平台接入说明邮件',
] as const;

const ROUTES = [
  {
    id: 'smart',
    label: 'Smart 质量优先',
    description: '复杂分析、精准引用与长文归纳',
    icon: Sparkles,
  },
  {
    id: 'fast',
    label: 'Fast 快速经济',
    description: '低延迟问答与轻量检索任务',
    icon: Zap,
  },
] as const;

export function PlaygroundView() {
  const toast = useToast();
  const [input, setInput] = useState('');
  const [knowledgeBaseIds, setKnowledgeBaseIds] = useState<string[]>([]);
  const [route, setRoute] = useState('smart');
  const [showSettings, setShowSettings] = useState(true);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  const chatOptions = useMemo(
    () => ({
      knowledgeBaseIds,
      route,
      onNotice: (message: string) => toast.toast({ title: '检索降级提示', description: message }),
    }),
    [knowledgeBaseIds, route, toast],
  );

  const { messages, send, stop, reset, isStreaming, usage } = useChat(chatOptions);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages]);

  const submitText = (text: string): void => {
    if (!text.trim() || isStreaming) return;
    void send(text);
    setInput('');
  };

  const handleSubmit = (event: React.FormEvent): void => {
    event.preventDefault();
    submitText(input);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      submitText(input);
    }
  };

  return (
    <div className="editorial-enter flex flex-col gap-5">
      <PageHeader
        eyebrow="Playground"
        title="对话调试台"
        description="挂载企业知识库进行流式 RAG 问答，实时检验模型路由、引用溯源与 Token 消耗。"
        actions={
          <Button
            variant="outline"
            size="sm"
            onClick={reset}
            disabled={messages.length === 0 || isStreaming}
          >
            <Trash2 className="size-3.5" aria-hidden="true" />
            清空对话
          </Button>
        }
      />

      <div className="flex min-h-[540px] flex-col gap-5 lg:h-[calc(100dvh-13.5rem)] lg:flex-row">
        {/* 左栏：模型与知识库设置 */}
        <aside className="lg:w-[290px] lg:shrink-0">
          <Card className="h-full overflow-y-auto border-border bg-card">
            <CardContent className="space-y-5 p-4 sm:p-5">
              <button
                type="button"
                onClick={() => setShowSettings((prev) => !prev)}
                className="flex w-full items-center justify-between text-sm font-semibold text-foreground lg:cursor-default"
              >
                <span>对话配置</span>
                <ChevronDown
                  className={cn(
                    'size-4 text-muted-foreground transition-transform lg:hidden',
                    showSettings && 'rotate-180',
                  )}
                />
              </button>

              <div className={cn('space-y-5', !showSettings && 'hidden lg:block')}>
                {/* 模型路由双卡 */}
                <div className="space-y-2">
                  <p className="text-xs font-medium text-muted-foreground">模型路由</p>
                  <div className="space-y-2">
                    {ROUTES.map((item) => {
                      const active = route === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          disabled={isStreaming}
                          onClick={() => setRoute(item.id)}
                          className={cn(
                            'flex w-full items-start gap-2.5 rounded-xl border p-3 text-left transition-all',
                            active
                              ? 'border-accent/60 bg-brand-50/70 shadow-[0_1px_2px_rgba(201,100,66,0.08)]'
                              : 'border-border bg-background/60 hover:border-border-strong hover:bg-surface/60',
                            isStreaming && 'cursor-not-allowed opacity-60',
                          )}
                        >
                          <span
                            className={cn(
                              'mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg border',
                              active
                                ? 'border-brand-200 bg-card text-accent'
                                : 'border-border bg-card text-muted-foreground',
                            )}
                          >
                            <item.icon className="size-3.5" aria-hidden="true" />
                          </span>
                          <span className="min-w-0">
                            <span className="block text-xs font-semibold text-foreground">
                              {item.label}
                            </span>
                            <span className="mt-0.5 block text-[11px] leading-relaxed text-muted-foreground">
                              {item.description}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* 知识库多选 */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-muted-foreground">挂载知识库</span>
                    {knowledgeBaseIds.length > 0 ? (
                      <Badge variant="default">已选 {knowledgeBaseIds.length}</Badge>
                    ) : null}
                  </div>
                  <KnowledgeBasePicker
                    selected={knowledgeBaseIds}
                    onChange={setKnowledgeBaseIds}
                    disabled={isStreaming}
                  />
                </div>

                {/* 本次用量 */}
                {usage ? (
                  <div className="rounded-xl border border-border bg-surface/75 p-3">
                    <p className="font-mono text-[10px] uppercase tracking-[0.12em] text-muted-foreground">
                      Last Turn Usage
                    </p>
                    <div className="mt-2 grid grid-cols-2 gap-2 text-xs">
                      <div>
                        <span className="block text-[11px] text-muted-foreground">输入</span>
                        <span className="font-mono font-medium tabular-nums">
                          {usage.inputTokens}
                        </span>
                      </div>
                      <div>
                        <span className="block text-[11px] text-muted-foreground">输出</span>
                        <span className="font-mono font-medium tabular-nums">
                          {usage.outputTokens}
                        </span>
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>
            </CardContent>
          </Card>
        </aside>

        {/* 右栏：消息流与输入区 */}
        <div className="flex min-h-0 flex-1 flex-col gap-3">
          <div className="soft-scrollbar min-h-[380px] flex-1 overflow-y-auto rounded-card border border-border bg-card shadow-[0_1px_2px_rgba(25,24,21,0.03)] lg:min-h-0">
            {messages.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center px-6 py-12 text-center">
                <span className="grid size-12 place-items-center rounded-2xl border border-brand-200 bg-brand-50 text-accent">
                  <Sparkles className="size-5" aria-hidden="true" />
                </span>
                <h2 className="mt-4 font-serif text-2xl font-medium tracking-[-0.02em] text-foreground">
                  今天想了解哪部分知识？
                </h2>
                <p className="mt-2 max-w-md text-sm leading-relaxed text-muted-foreground">
                  {knowledgeBaseIds.length > 0
                    ? `已挂载 ${knowledgeBaseIds.length} 个知识库，提问后会自动检索并附带文档页码引用。`
                    : '未挂载知识库时将直接与模型对话；从左侧勾选知识库即可启用文档检索。'}
                </p>

                <div className="mt-6 flex max-w-xl flex-wrap justify-center gap-2">
                  {SUGGESTED_PROMPTS.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => setInput(prompt)}
                      className="rounded-xl border border-border bg-surface/65 px-3.5 py-2 text-left text-xs text-foreground transition-colors hover:border-border-strong hover:bg-surface"
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="mx-auto max-w-3xl space-y-6 px-4 py-6 sm:px-6">
                {messages.map((message) => (
                  <MessageRow key={message.id} message={message} />
                ))}
                <div ref={messagesEndRef} />
              </div>
            )}
          </div>

          {/* 底部悬浮作曲框 */}
          <form onSubmit={handleSubmit}>
            <div className="rounded-2xl border border-border bg-card p-3 shadow-[0_6px_24px_-12px_rgba(25,24,21,0.12)] transition-all focus-within:border-accent/60 focus-within:ring-3 focus-within:ring-accent/15">
              <textarea
                value={input}
                onChange={(event) => setInput(event.target.value)}
                onKeyDown={handleKeyDown}
                placeholder="输入问题开始对话（Enter 发送，Shift + Enter 换行）"
                rows={2}
                disabled={isStreaming}
                className="soft-scrollbar max-h-40 w-full resize-none border-0 bg-transparent px-1 py-1 text-sm leading-relaxed text-foreground placeholder:text-muted-foreground/70 focus:outline-none disabled:opacity-60"
              />
              <div className="mt-2 flex items-center justify-between gap-2 border-t border-border/70 pt-2.5">
                <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                  <span className="rounded-md bg-surface px-2 py-0.5 font-mono text-foreground">
                    {route}
                  </span>
                  <span>
                    {knowledgeBaseIds.length > 0
                      ? `检索 ${knowledgeBaseIds.length} 个知识库`
                      : '纯模型对话'}
                  </span>
                </div>

                {isStreaming ? (
                  <Button type="button" size="sm" variant="outline" onClick={stop}>
                    <Square className="size-3 fill-current" aria-hidden="true" />
                    停止生成
                  </Button>
                ) : (
                  <Button type="submit" size="sm" variant="accent" disabled={!input.trim()}>
                    <Send className="size-3.5" aria-hidden="true" />
                    发送
                  </Button>
                )}
              </div>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}

function MessageRow({ message }: { message: ChatMessage }) {
  const isUser = message.role === 'user';
  const [copied, setCopied] = useState(false);

  const handleCopy = async (): Promise<void> => {
    if (!message.content) return;
    try {
      await navigator.clipboard.writeText(message.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // 忽略剪贴板权限错误
    }
  };

  if (isUser) {
    return (
      <div className="flex justify-end gap-3">
        <div className="max-w-[85%] rounded-2xl bg-surface px-4 py-3 text-sm leading-relaxed text-foreground whitespace-pre-wrap wrap-break-word">
          {message.content}
        </div>
        <span className="grid size-8 shrink-0 place-items-center rounded-full border border-border bg-card text-muted-foreground">
          <User className="size-4" aria-hidden="true" />
        </span>
      </div>
    );
  }

  return (
    <div className="flex items-start gap-3">
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-ink text-primary-foreground">
        <Sparkles className="size-4 text-accent" aria-hidden="true" />
      </span>

      <div className="min-w-0 flex-1 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-muted-foreground">Orbit</span>
          {message.content && !message.streaming ? (
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-surface hover:text-foreground"
            >
              {copied ? (
                <>
                  <Check className="size-3 text-success" aria-hidden="true" />
                  已复制
                </>
              ) : (
                <>
                  <Copy className="size-3" aria-hidden="true" />
                  复制回复
                </>
              )}
            </button>
          ) : null}
        </div>

        {message.content ? (
          <MarkdownContent content={message.content} />
        ) : message.streaming ? (
          <div className="flex items-center gap-2 py-1 text-xs text-muted-foreground">
            <Spinner size="sm" />
            <span>正在检索与思考…</span>
          </div>
        ) : null}

        {message.streaming && message.content ? (
          <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <span className="size-1.5 animate-pulse rounded-full bg-accent" />
            <span>正在生成…</span>
          </div>
        ) : null}

        {message.error ? (
          <div className="flex items-start gap-2 rounded-xl border border-destructive-border bg-destructive-soft px-3.5 py-2.5 text-xs text-[#9c2f24]">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span>{message.error}</span>
          </div>
        ) : null}

        {message.citations.length > 0 ? <CitationList citations={message.citations} /> : null}
      </div>
    </div>
  );
}

function CitationList({ citations }: { citations: Citation[] }) {
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? citations : citations.slice(0, 2);

  return (
    <div className="space-y-2 pt-1">
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5 font-medium">
          <BookOpen className="size-3.5 text-accent" aria-hidden="true" />
          参考引用（{citations.length} 处）
        </span>
        {citations.length > 2 ? (
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="text-xs font-medium text-accent hover:underline"
          >
            {expanded ? '收起部分' : `展开全部 ${citations.length} 处`}
          </button>
        ) : null}
      </div>

      <div className="grid gap-2 sm:grid-cols-2">
        {visible.map((citation, index) => (
          <div
            key={citation.chunkId}
            className="rounded-xl border border-border bg-surface/65 p-3 text-xs"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="grid size-4 shrink-0 place-items-center rounded bg-brand-100 font-mono text-[10px] font-semibold text-brand-800">
                  {index + 1}
                </span>
                <span className="truncate font-medium text-foreground">
                  {citation.documentName}
                </span>
              </div>
              {citation.page !== null ? (
                <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                  p.{citation.page}
                </span>
              ) : null}
            </div>
            <p className="mt-1.5 line-clamp-2 leading-relaxed text-muted-foreground">
              {citation.snippet}
            </p>
          </div>
        ))}
      </div>
    </div>
  );
}

function KnowledgeBasePicker({
  selected,
  onChange,
  disabled,
}: {
  selected: string[];
  onChange: (ids: string[]) => void;
  disabled: boolean;
}) {
  const [bases, setBases] = useState<KnowledgeBaseDto[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [showManual, setShowManual] = useState(false);
  const [draft, setDraft] = useState('');

  const fetchBases = useCallback(async () => {
    try {
      const list = await listKnowledgeBases();
      setBases(list);
      setLoadFailed(false);
    } catch {
      setBases([]);
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    void fetchBases();
  }, [fetchBases]);

  const toggle = (id: string): void => {
    if (disabled) return;
    onChange(selected.includes(id) ? selected.filter((item) => item !== id) : [...selected, id]);
  };

  const addManual = (): void => {
    const value = draft.trim();
    if (!value || selected.includes(value)) {
      setDraft('');
      return;
    }
    onChange([...selected, value]);
    setDraft('');
  };

  return (
    <div className="space-y-2.5">
      {bases === null ? (
        <div className="space-y-1.5">
          <div className="h-11 animate-pulse rounded-xl bg-muted/70" />
          <div className="h-11 animate-pulse rounded-xl bg-muted/70" />
        </div>
      ) : bases.length > 0 ? (
        <ul className="space-y-1.5">
          {bases.map((base) => {
            const checked = selected.includes(base.id);
            return (
              <li key={base.id}>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => toggle(base.id)}
                  className={cn(
                    'flex w-full items-center gap-2.5 rounded-xl border p-2.5 text-left transition-all',
                    checked
                      ? 'border-accent/60 bg-brand-50/70'
                      : 'border-border bg-background/60 hover:border-border-strong hover:bg-surface/60',
                    disabled && 'cursor-not-allowed opacity-60',
                  )}
                >
                  <span
                    className={cn(
                      'grid size-4 shrink-0 place-items-center rounded border text-white transition-colors',
                      checked ? 'border-accent bg-accent' : 'border-input bg-card',
                    )}
                  >
                    {checked ? <Check className="size-3" aria-hidden="true" /> : null}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-medium text-foreground">
                      {base.name}
                    </span>
                    <span className="block text-[11px] text-muted-foreground">
                      {base.documentCount ?? 0} 文档 · {base.chunkCount ?? 0} 片段
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="rounded-xl border border-dashed border-border bg-surface/50 p-3 text-xs text-muted-foreground">
          {loadFailed ? (
            <p>未能读取知识库列表（未连后端），可展开下方手动输入 ID。</p>
          ) : (
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5">
                <Database className="size-3.5" aria-hidden="true" />
                暂无知识库
              </span>
              <Link href="/knowledge" className="font-medium text-accent hover:underline">
                去创建
              </Link>
            </div>
          )}
        </div>
      )}

      {/* 折叠的手动 ID 入口（兼容特定 ID 调试与无后端状态） */}
      <div>
        <button
          type="button"
          onClick={() => setShowManual((prev) => !prev)}
          className="text-[11px] text-muted-foreground hover:text-foreground"
        >
          {showManual ? '收起手动输入 ID' : '或手动输入知识库 ID'}
        </button>

        {showManual ? (
          <div className="mt-2 flex gap-1.5">
            <Input
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  addManual();
                }
              }}
              placeholder="输入知识库 ID"
              disabled={disabled}
              className="h-8 text-xs"
            />
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={addManual}
              disabled={disabled}
              className="h-8 shrink-0"
            >
              <Plus className="size-3" aria-hidden="true" />
              添加
            </Button>
          </div>
        ) : null}

        {selected.length > 0 && bases && bases.length === 0 ? (
          <ul className="mt-2 flex flex-wrap gap-1.5">
            {selected.map((id) => (
              <li key={id}>
                <button
                  type="button"
                  onClick={() => toggle(id)}
                  disabled={disabled}
                  className="inline-flex items-center gap-1 rounded-full border border-brand-200 bg-brand-50 px-2.5 py-0.5 font-mono text-[11px] text-brand-800 hover:bg-brand-100"
                >
                  {id.slice(0, 10)}… ✕
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );
}
