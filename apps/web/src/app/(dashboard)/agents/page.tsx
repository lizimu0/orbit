'use client';

import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  cn,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Input,
  Label,
  Select,
  Skeleton,
  Spinner,
  Textarea,
  useToast,
} from '@orbit/ui';
import { Bot, Play, Plus } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { AgentGraphPreview } from '@/components/agent-graph-preview';
import { ErrorState } from '@/components/error-state';
import { PageHeader } from '@/components/page-header';
import {
  AGENT_TEMPLATES,
  type AgentSummary,
  createAgent,
  listAgents,
  resolveFirstProjectId,
  startRun,
} from '@/lib/agent-api';
import { toErrorMessage } from '@/lib/api-client';
import { formatDate } from '@/lib/format';
import { type KnowledgeBaseDto, listKnowledgeBases } from '@/lib/knowledge-api';

export default function AgentsPage() {
  const router = useRouter();
  const toast = useToast();

  const [agents, setAgents] = useState<AgentSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [runTarget, setRunTarget] = useState<AgentSummary | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      setAgents(await listAgents());
    } catch (cause) {
      setError(toErrorMessage(cause, '加载 Agent 失败'));
      setAgents([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="editorial-enter space-y-6">
      <PageHeader
        eyebrow="Agent Runtime"
        title="Agent 编排"
        description="基于声明式有向图构建多步骤智能体，发布不可变版本并在运行时全链路追踪。"
        badge={
          agents && !error ? (
            <Badge variant="secondary" className="font-mono tabular-nums">
              {agents.length} 个 Agent
            </Badge>
          ) : null
        }
        actions={
          <Button size="sm" onClick={() => setShowCreate(true)}>
            <Plus className="size-4" aria-hidden="true" />
            新建 Agent
          </Button>
        }
      />

      {error && agents?.length === 0 ? (
        <ErrorState
          variant="card"
          title="加载 Agent 失败"
          message={error}
          onRetry={() => void load()}
        />
      ) : agents === null ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {[0, 1, 2].map((index) => (
            <Card key={index} className="p-6">
              <div className="flex items-center justify-between">
                <Skeleton className="size-10 rounded-xl" />
                <Skeleton className="h-5 w-14 rounded-full" />
              </div>
              <Skeleton className="mt-5 h-5 w-32" />
              <Skeleton className="mt-2 h-3.5 w-full" />
              <Skeleton className="mt-6 h-8 w-full" />
            </Card>
          ))}
        </div>
      ) : agents.length === 0 ? (
        <Card className="border-dashed bg-surface/35 shadow-none">
          <EmptyState
            className="py-16"
            icon={<Bot className="size-5" aria-hidden="true" />}
            title="还没有创建 Agent"
            description="选择一个内置工作流模板，3 秒即可发布并运行你的第一个智能体。"
            action={
              <Button size="sm" onClick={() => setShowCreate(true)}>
                <Plus className="size-4" aria-hidden="true" />
                从模板创建
              </Button>
            }
          />
        </Card>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {agents.map((agent) => (
            <Card
              key={agent.id}
              className="group flex flex-col transition-all duration-150 hover:border-border-strong hover:shadow-[0_8px_24px_-14px_rgba(25,24,21,0.12)]"
            >
              <CardHeader className="pb-4">
                <div className="flex items-start justify-between gap-2">
                  <span className="grid size-10 place-items-center rounded-xl border border-border bg-surface text-foreground transition-colors group-hover:text-accent">
                    <Bot className="size-[18px]" strokeWidth={1.7} aria-hidden="true" />
                  </span>
                  <AgentStatusBadge status={agent.status} />
                </div>

                <div className="pt-4">
                  <CardTitle className="truncate">{agent.name}</CardTitle>
                  <CardDescription className="mt-1.5 min-h-10 line-clamp-2 text-xs">
                    {agent.description ?? '基于工作流图模板创建'}
                  </CardDescription>
                </div>
              </CardHeader>

              <CardContent className="mt-auto flex items-center justify-between border-t border-border/70 py-3.5">
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Badge variant="outline" className="font-mono">
                    {agent.activeVersion !== null ? `v${agent.activeVersion}` : '未发布'}
                  </Badge>
                  <span>{formatDate(agent.createdAt)}</span>
                </div>
                <Button
                  size="sm"
                  disabled={!agent.activeVersionId}
                  onClick={() => setRunTarget(agent)}
                >
                  <Play className="size-3.5" aria-hidden="true" />
                  运行
                </Button>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      <CreateAgentDialog
        open={showCreate}
        onOpenChange={setShowCreate}
        onCreated={async (name) => {
          await load();
          toast.toast({ variant: 'success', title: `Agent「${name}」已创建并发布` });
        }}
      />

      <RunAgentDialog
        agent={runTarget}
        onOpenChange={(open) => !open && setRunTarget(null)}
        onStarted={(runId, deduplicated) => {
          toast.toast({
            variant: 'success',
            title: deduplicated ? '命中相同幂等运行' : 'Agent 运行已启动',
            description: `runId: ${runId.slice(0, 12)}…`,
          });
          router.push(
            `/runs?runId=${encodeURIComponent(runId)}` as Parameters<typeof router.push>[0],
          );
        }}
      />
    </div>
  );
}

function AgentStatusBadge({ status }: { status: AgentSummary['status'] }) {
  switch (status) {
    case 'ACTIVE':
      return <Badge variant="success">已发布</Badge>;
    case 'ARCHIVED':
      return <Badge variant="secondary">已归档</Badge>;
    default:
      return <Badge variant="warning">草稿</Badge>;
  }
}

function RunAgentDialog({
  agent,
  onOpenChange,
  onStarted,
}: {
  agent: AgentSummary | null;
  onOpenChange: (open: boolean) => void;
  onStarted: (runId: string, deduplicated: boolean) => void;
}) {
  const toast = useToast();
  const [query, setQuery] = useState('你好，请介绍一下你能做什么，并给出示例步骤。');
  const [submitting, setSubmitting] = useState(false);

  const handleRun = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (!agent || !query.trim() || submitting) return;
    setSubmitting(true);
    try {
      const result = await startRun({
        agentId: agent.id,
        input: { query: query.trim() },
      });
      onOpenChange(false);
      onStarted(result.runId, result.deduplicated);
    } catch (cause) {
      toast.toast({
        title: '启动失败',
        description: toErrorMessage(cause),
        variant: 'error',
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={agent !== null} onOpenChange={onOpenChange}>
      <DialogContent>
        <form onSubmit={(event) => void handleRun(event)}>
          <DialogHeader>
            <DialogTitle>运行 Agent · {agent?.name}</DialogTitle>
            <DialogDescription>
              输入本次工作流的初始请求参数（input.query），启动后将进入运行详情实时追踪每一步执行。
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="run-query">输入内容</Label>
              <Textarea
                id="run-query"
                rows={4}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="输入希望 Agent 处理的任务或问题…"
                autoFocus
              />
            </div>
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button type="submit" variant="accent" disabled={!query.trim() || submitting}>
              {submitting ? (
                <Spinner size="sm" />
              ) : (
                <Play className="size-3.5" aria-hidden="true" />
              )}
              {submitting ? '正在启动…' : '立即运行'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function CreateAgentDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (name: string) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [template, setTemplate] = useState<'rag' | 'direct'>('rag');
  const [knowledgeBaseId, setKnowledgeBaseId] = useState('');
  const [bases, setBases] = useState<KnowledgeBaseDto[]>([]);
  const [manualKb, setManualKb] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    void listKnowledgeBases()
      .then((items) => {
        setBases(items);
        if (items.length > 0) {
          setKnowledgeBaseId((prev) => prev || (items[0]?.id ?? ''));
          setManualKb(false);
        } else {
          setManualKb(true);
        }
      })
      .catch(() => {
        setBases([]);
        setManualKb(true);
      });
  }, [open]);

  const previewGraph =
    template === 'rag'
      ? AGENT_TEMPLATES.rag(knowledgeBaseId.trim() || 'kb_selected')
      : AGENT_TEMPLATES.direct();

  const handleSubmit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (!name.trim() || submitting) return;

    if (template === 'rag' && !knowledgeBaseId.trim()) {
      setError('RAG 模板需要选择或填写一个知识库 ID');
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const projectId = await resolveFirstProjectId();
      if (!projectId) {
        setError('当前工作区还没有活跃项目，请先在「项目」页面创建一个。');
        return;
      }

      await createAgent({
        projectId,
        name: name.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        graph:
          template === 'rag'
            ? AGENT_TEMPLATES.rag(knowledgeBaseId.trim())
            : AGENT_TEMPLATES.direct(),
      });

      await onCreated(name.trim());
      setName('');
      setDescription('');
      onOpenChange(false);
    } catch (cause) {
      setError(toErrorMessage(cause, '创建失败'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <form onSubmit={(event) => void handleSubmit(event)}>
          <DialogHeader>
            <DialogTitle>新建并发布 Agent</DialogTitle>
            <DialogDescription>
              选择工作流模板创建即发布 v1 不可变版本。下方可实时预览执行图结构。
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            {error ? <ErrorState title="创建失败" message={error} /> : null}

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="agent-name">名称</Label>
                <Input
                  id="agent-name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="如：客服问答助手"
                  autoFocus
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="agent-desc">简介（选填）</Label>
                <Input
                  id="agent-desc"
                  value={description}
                  onChange={(event) => setDescription(event.target.value)}
                  placeholder="用途说明"
                />
              </div>
            </div>

            <fieldset className="space-y-2">
              <legend className="text-sm font-medium text-foreground">编排模板</legend>
              <div className="grid gap-2.5 sm:grid-cols-2">
                <TemplateOption
                  value="rag"
                  selected={template}
                  onSelect={setTemplate}
                  title="知识库问答（RAG）"
                  description="检索 → 条件判断 → 依据资料回答或回退"
                />
                <TemplateOption
                  value="direct"
                  selected={template}
                  onSelect={setTemplate}
                  title="直接模型对话"
                  description="单节点直连大模型，适合快速校验链路"
                />
              </div>
            </fieldset>

            {template === 'rag' ? (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <Label htmlFor="kb-select">关联知识库</Label>
                  {bases.length > 0 ? (
                    <button
                      type="button"
                      onClick={() => setManualKb((prev) => !prev)}
                      className="text-[11px] text-muted-foreground hover:text-foreground"
                    >
                      {manualKb ? '从列表选择' : '手动填写 ID'}
                    </button>
                  ) : null}
                </div>

                {!manualKb && bases.length > 0 ? (
                  <Select
                    id="kb-select"
                    value={knowledgeBaseId}
                    onChange={(event) => setKnowledgeBaseId(event.target.value)}
                  >
                    {bases.map((base) => (
                      <option key={base.id} value={base.id}>
                        {base.name}（{base.documentCount ?? 0} 文档）
                      </option>
                    ))}
                  </Select>
                ) : (
                  <Input
                    id="kb-select"
                    value={knowledgeBaseId}
                    onChange={(event) => setKnowledgeBaseId(event.target.value)}
                    placeholder="在「知识库」页面复制知识库 ID"
                  />
                )}
              </div>
            ) : null}

            <AgentGraphPreview graph={previewGraph} />
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button type="submit" disabled={!name.trim() || submitting}>
              {submitting ? <Spinner size="sm" /> : null}
              创建并发布 v1
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function TemplateOption<T extends string>({
  value,
  selected,
  onSelect,
  title,
  description,
}: {
  value: T;
  selected: T;
  onSelect: (value: T) => void;
  title: string;
  description: string;
}) {
  const active = selected === value;
  return (
    <button
      type="button"
      onClick={() => onSelect(value)}
      className={cn(
        'rounded-xl border p-3 text-left transition-all',
        active
          ? 'border-accent/60 bg-brand-50/70 shadow-[0_1px_2px_rgba(201,100,66,0.08)]'
          : 'border-border bg-card hover:border-border-strong hover:bg-surface/60',
      )}
    >
      <span className="block text-sm font-medium text-foreground">{title}</span>
      <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">
        {description}
      </span>
    </button>
  );
}
