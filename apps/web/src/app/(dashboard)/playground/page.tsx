'use client';

import { Badge, Button, Card, CardContent, cn, EmptyState, Spinner, useToast } from '@orbit/ui';
import { AlertCircle, BookOpen, Bot, ChevronDown, Send, Square, Trash2, User } from 'lucide-react';
import { useMemo, useState } from 'react';
import { type Citation, useChat } from '@/lib/hooks/use-chat';

/**
 * Playground 页面。
 *
 * 布局：左侧配置（知识库 / 模型别名），右侧对话。
 * 移动端配置区折叠到顶部。
 *
 * 设计取舍：
 *   - 不引入 Markdown 渲染库：回答里的 **粗体** / 列表先按纯文本显示。
 *     对「验证后端链路」这个目标而言，纯文本足够；Markdown 渲染放 M2。
 *   - 引用角标做成可展开列表而不是内联上标：内联上标需要答案里真的出现 [1] 才好点，
 *     而模型不一定严格遵循。列表形式更可靠。
 */
export default function PlaygroundPage() {
  const toast = useToast();
  const [input, setInput] = useState('');
  const [knowledgeBaseIds, setKnowledgeBaseIds] = useState<string[]>([]);
  const [route, setRoute] = useState('smart');
  const [showSettings, setShowSettings] = useState(true);

  // 用 useMemo 稳定 options 引用：useChat 的 send 依赖它，
  // 每次渲染新建对象会导致 send 反复重建（并可能触发不必要的重渲染）。
  const chatOptions = useMemo(
    () => ({
      knowledgeBaseIds,
      route,
      onNotice: (message: string) => toast.toast({ title: '提示', description: message }),
    }),
    [knowledgeBaseIds, route, toast],
  );

  const { messages, send, stop, reset, isStreaming, usage } = useChat(chatOptions);

  const handleSubmit = (event: React.FormEvent): void => {
    event.preventDefault();
    if (!input.trim() || isStreaming) return;
    void send(input);
    setInput('');
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    // Enter 发送、Shift+Enter 换行 —— 对话类产品的通用约定
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (!input.trim() || isStreaming) return;
      void send(input);
      setInput('');
    }
  };

  return (
    <div className="flex h-[calc(100vh-4rem)] flex-col gap-4 lg:flex-row">
      {/* 左：配置 */}
      <aside className="lg:w-72 lg:shrink-0">
        <Card>
          <CardContent className="space-y-4 p-4">
            <button
              type="button"
              onClick={() => setShowSettings((prev) => !prev)}
              className="flex w-full items-center justify-between text-sm font-medium lg:cursor-default"
            >
              对话设置
              <ChevronDown
                className={cn(
                  'size-4 transition-transform lg:hidden',
                  showSettings && 'rotate-180',
                )}
              />
            </button>

            <div className={cn('space-y-4', !showSettings && 'hidden lg:block')}>
              <div className="space-y-2">
                <label htmlFor="route" className="text-xs font-medium text-muted-foreground">
                  模型别名
                </label>
                <select
                  id="route"
                  value={route}
                  onChange={(event) => setRoute(event.target.value)}
                  disabled={isStreaming}
                  className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                >
                  <option value="smart">smart（质量优先）</option>
                  <option value="fast">fast（更快更省）</option>
                </select>
              </div>

              <div className="space-y-2">
                <span className="text-xs font-medium text-muted-foreground">知识库</span>
                <KnowledgeBasePicker
                  selected={knowledgeBaseIds}
                  onChange={setKnowledgeBaseIds}
                  disabled={isStreaming}
                />
                {knowledgeBaseIds.length === 0 && (
                  <p className="text-xs text-muted-foreground">
                    未选择知识库：将直接回答，不使用文档检索。
                  </p>
                )}
              </div>

              {usage && (
                <div className="rounded-md bg-muted/50 p-2 text-xs text-muted-foreground">
                  本次用量：输入 {usage.inputTokens} / 输出 {usage.outputTokens} tokens
                </div>
              )}

              <Button
                variant="outline"
                size="sm"
                className="w-full"
                onClick={reset}
                disabled={messages.length === 0}
              >
                <Trash2 className="mr-2 size-4" />
                清空对话
              </Button>
            </div>
          </CardContent>
        </Card>
      </aside>

      {/* 右：对话 */}
      <div className="flex min-h-0 flex-1 flex-col gap-4">
        <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-border bg-card">
          {messages.length === 0 ? (
            <div className="flex h-full items-center justify-center p-6">
              <EmptyState
                icon={<Bot className="size-6" />}
                title="开始一次对话"
                description="选择知识库后提问，回答会带上文档引用。"
              />
            </div>
          ) : (
            <ul className="space-y-6 p-4">
              {messages.map((message) => (
                <li key={message.id}>
                  <MessageBubble message={message} />
                </li>
              ))}
            </ul>
          )}
        </div>

        <form onSubmit={handleSubmit} className="space-y-2">
          <div className="relative">
            <textarea
              value={input}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={handleKeyDown}
              placeholder="输入问题，Enter 发送，Shift+Enter 换行"
              rows={3}
              disabled={isStreaming}
              className={cn(
                'w-full resize-none rounded-lg border border-input bg-background px-3 py-2 pr-24 text-sm',
                'placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                'disabled:opacity-60',
              )}
            />
            <div className="absolute bottom-2 right-2 flex gap-2">
              {isStreaming ? (
                <Button type="button" size="sm" variant="outline" onClick={stop}>
                  <Square className="mr-1 size-3" />
                  停止
                </Button>
              ) : (
                <Button type="submit" size="sm" disabled={!input.trim()}>
                  <Send className="mr-1 size-3" />
                  发送
                </Button>
              )}
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}

function MessageBubble({ message }: { message: import('@/lib/hooks/use-chat').ChatMessage }) {
  const isUser = message.role === 'user';

  return (
    <div className={cn('flex gap-3', isUser && 'flex-row-reverse')}>
      <div
        className={cn(
          'flex size-8 shrink-0 items-center justify-center rounded-full',
          isUser ? 'bg-primary text-primary-foreground' : 'bg-muted',
        )}
      >
        {isUser ? <User className="size-4" /> : <Bot className="size-4" />}
      </div>

      <div className={cn('min-w-0 flex-1 space-y-2', isUser && 'flex flex-col items-end')}>
        <div
          className={cn(
            'inline-block max-w-full whitespace-pre-wrap wrap-break-word rounded-lg px-3 py-2 text-sm',
            isUser ? 'bg-primary text-primary-foreground' : 'bg-muted',
          )}
        >
          {message.content || (message.streaming ? <Spinner className="size-4" /> : '')}
        </div>

        {message.streaming && <span className="text-xs text-muted-foreground">正在生成…</span>}

        {message.error && (
          <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            <AlertCircle className="mt-0.5 size-3 shrink-0" />
            <span>{message.error}</span>
          </div>
        )}

        {message.citations.length > 0 && <CitationList citations={message.citations} />}
      </div>
    </div>
  );
}

function CitationList({ citations }: { citations: Citation[] }) {
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? citations : citations.slice(0, 2);

  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1 text-xs text-muted-foreground">
        <BookOpen className="size-3" />
        <span>引用 {citations.length} 处</span>
      </div>
      <ul className="space-y-1">
        {visible.map((citation, index) => (
          <li
            key={citation.chunkId}
            className="rounded border border-border bg-background px-2 py-1 text-xs"
          >
            <div className="flex items-center gap-2">
              <Badge variant="secondary" className="shrink-0 text-[10px]">
                {index + 1}
              </Badge>
              <span className="truncate font-medium">
                {citation.documentName}
                {citation.page !== null && (
                  <span className="ml-1 text-muted-foreground">第 {citation.page} 页</span>
                )}
              </span>
            </div>
            <p className="mt-1 line-clamp-2 text-muted-foreground">{citation.snippet}</p>
          </li>
        ))}
      </ul>
      {citations.length > 2 && (
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="text-xs text-primary hover:underline"
        >
          {expanded ? '收起' : `展开全部 ${citations.length} 处`}
        </button>
      )}
    </div>
  );
}

/**
 * 知识库选择器。
 *
 * 当前用输入框手动填 ID：知识库列表接口已经有了（GET /v1/knowledge-bases 还没做），
 * TODO(M1-5): 接知识库列表接口后换成多选列表。
 */
function KnowledgeBasePicker({
  selected,
  onChange,
  disabled,
}: {
  selected: string[];
  onChange: (ids: string[]) => void;
  disabled: boolean;
}) {
  const [draft, setDraft] = useState('');

  const add = (): void => {
    const value = draft.trim();
    if (!value || selected.includes(value)) {
      setDraft('');
      return;
    }
    onChange([...selected, value]);
    setDraft('');
  };

  return (
    <div className="space-y-2">
      <div className="flex gap-1">
        <input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              add();
            }
          }}
          placeholder="知识库 ID"
          disabled={disabled}
          className="min-w-0 flex-1 rounded-md border border-input bg-background px-2 py-1 text-xs"
        />
        <Button type="button" size="sm" variant="outline" onClick={add} disabled={disabled}>
          添加
        </Button>
      </div>
      {selected.length > 0 && (
        <ul className="flex flex-wrap gap-1">
          {selected.map((id) => (
            <li key={id}>
              <button
                type="button"
                onClick={() => onChange(selected.filter((item) => item !== id))}
                disabled={disabled}
                className="rounded bg-muted px-2 py-0.5 text-xs hover:bg-destructive/20"
                title="点击移除"
              >
                {id.slice(0, 8)}… ✕
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
