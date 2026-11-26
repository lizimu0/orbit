'use client';

import {
  Button,
  Card,
  CardContent,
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
  Skeleton,
  Spinner,
  useToast,
} from '@orbit/ui';
import { AlertCircle, Bot, CheckCircle2, Clock, Play, Plus, RefreshCw } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import {
  AGENT_TEMPLATES,
  type AgentSummary,
  createAgent,
  listAgents,
  resolveFirstProjectId,
  startRun,
} from '@/lib/agent-api';
import { toErrorMessage } from '@/lib/api-client';

/**
 * Agent 列表页。
 *
 * 设计决策：
 *   1. **模板优先**：从零填图定义门槛太高，90% 场景是「检索→判断→回答」。
 *      模板让用户 3 秒内跑通第一个 Agent。
 *   2. **运行后跳转到详情**：运行的每一步都要能看，列表页展示不下。
 *   3. 状态用图标 + 颜色双重编码（不只靠颜色，色盲用户也能分辨）。
 */
export default function AgentsPage() {
  const router = useRouter();
  const toast = useToast();

  const [agents, setAgents] = useState<AgentSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [startingId, setStartingId] = useState<string | null>(null);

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

  const handleRun = async (agent: AgentSummary): Promise<void> => {
    if (!agent.activeVersionId) {
      toast.toast({
        title: '无法运行',
        description: '该 Agent 还没有已发布的版本。',
        variant: 'error',
      });
      return;
    }

    setStartingId(agent.id);
    try {
      const result = await startRun({
        agentId: agent.id,
        input: { query: '你好，请介绍一下你能做什么' },
      });
      toast.toast({
        title: result.deduplicated ? '已存在相同运行' : '运行已启动',
        description: `runId: ${result.runId.slice(0, 12)}…`,
      });
      router.push(`/runs?runId=${encodeURIComponent(result.runId)}`);
    } catch (cause) {
      toast.toast({
        title: '启动失败',
        description: toErrorMessage(cause),
        variant: 'error',
      });
    } finally {
      setStartingId(null);
    }
  };

  if (error && agents?.length === 0) {
    return (
      <Card>
        <CardContent className="flex flex-col items-center gap-3 p-8 text-center">
          <AlertCircle className="size-8 text-destructive" />
          <p className="text-sm text-muted-foreground">{error}</p>
          <Button variant="outline" size="sm" onClick={() => void load()}>
            <RefreshCw className="mr-2 size-4" />
            重试
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-lg font-semibold">Agent</h1>
          <p className="text-sm text-muted-foreground">
            用图编排定义流程，发布为不可变版本后由运行时执行。
          </p>
        </div>
        <Button size="sm" onClick={() => setShowCreate(true)}>
          <Plus className="mr-2 size-4" />
          新建 Agent
        </Button>
      </div>

      {agents === null ? (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <Skeleton className="h-36 w-full" />
          <Skeleton className="h-36 w-full" />
        </div>
      ) : agents.length === 0 ? (
        <Card>
          <CardContent className="p-8">
            <EmptyState
              icon={<Bot className="size-6" />}
              title="还没有 Agent"
              description="从模板创建一个，几秒就能跑通第一个流程。"
            />
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {agents.map((agent) => (
            <Card key={agent.id} className="flex flex-col">
              <CardContent className="flex flex-1 flex-col gap-3 p-4">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h3 className="truncate font-medium">{agent.name}</h3>
                    {agent.description && (
                      <p className="line-clamp-2 text-xs text-muted-foreground">
                        {agent.description}
                      </p>
                    )}
                  </div>
                  <StatusBadge status={agent.status} />
                </div>

                <div className="mt-auto flex items-center justify-between">
                  <span className="text-xs text-muted-foreground">
                    {agent.activeVersion !== null ? `v${agent.activeVersion}` : '未发布'}
                  </span>
                  <Button
                    size="sm"
                    disabled={startingId === agent.id || !agent.activeVersionId}
                    onClick={() => void handleRun(agent)}
                  >
                    {startingId === agent.id ? (
                      <Spinner className="mr-1 size-3" />
                    ) : (
                      <Play className="mr-1 size-3" />
                    )}
                    运行
                  </Button>
                </div>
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
          toast.toast({ title: `Agent「${name}」已创建` });
        }}
      />
    </div>
  );
}

function StatusBadge({ status }: { status: AgentSummary['status'] }) {
  const config = {
    DRAFT: { label: '草稿', className: 'bg-muted text-muted-foreground', icon: Clock },
    ACTIVE: {
      label: '已发布',
      className: 'bg-emerald-500/10 text-emerald-600',
      icon: CheckCircle2,
    },
    ARCHIVED: { label: '已归档', className: 'bg-muted text-muted-foreground', icon: AlertCircle },
  }[status];

  const Icon = config.icon;
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1 rounded px-2 py-0.5 text-xs',
        config.className,
      )}
    >
      <Icon className="size-3" />
      {config.label}
    </span>
  );
}

/** 创建对话框：选择模板 + 名称，自动带出当前项目 */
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
  const [template, setTemplate] = useState<'rag' | 'direct'>('rag');
  const [knowledgeBaseId, setKnowledgeBaseId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (!name.trim() || submitting) return;

    if (template === 'rag' && !knowledgeBaseId.trim()) {
      setError('RAG 模板需要填写知识库 ID（可在「知识库」页面查看）');
      return;
    }

    setSubmitting(true);
    setError(null);

    try {
      const projectId = await resolveFirstProjectId();
      if (!projectId) {
        setError('当前租户还没有项目。请先在「项目」页面创建一个。');
        return;
      }

      await createAgent({
        projectId,
        name: name.trim(),
        graph:
          template === 'rag'
            ? AGENT_TEMPLATES.rag(knowledgeBaseId.trim())
            : AGENT_TEMPLATES.direct(),
      });

      await onCreated(name.trim());
      setName('');
      setKnowledgeBaseId('');
      onOpenChange(false);
    } catch (cause) {
      setError(toErrorMessage(cause, '创建失败'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form onSubmit={(event) => void handleSubmit(event)}>
          <DialogHeader>
            <DialogTitle>新建 Agent</DialogTitle>
            <DialogDescription>
              从模板开始，创建即发布 v1 版本。之后可在运行详情里看到每一步的输入输出与成本。
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="agent-name">名称</Label>
              <Input
                id="agent-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="如：文档问答助手"
                autoFocus
              />
            </div>

            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">模板</legend>
              <div className="space-y-2">
                <TemplateOption
                  value="rag"
                  selected={template}
                  onSelect={setTemplate}
                  title="文档问答（RAG）"
                  description="先检索知识库，命中则基于资料回答，未命中则直接回答。"
                />
                <TemplateOption
                  value="direct"
                  selected={template}
                  onSelect={setTemplate}
                  title="直接对话"
                  description="单节点：把输入直接交给模型。适合验证链路是否通畅。"
                />
              </div>
            </fieldset>

            {template === 'rag' && (
              <div className="space-y-2">
                <Label htmlFor="kb-id">知识库 ID</Label>
                <Input
                  id="kb-id"
                  value={knowledgeBaseId}
                  onChange={(event) => setKnowledgeBaseId(event.target.value)}
                  placeholder="在「知识库」页面复制"
                />
              </div>
            )}

            {error && (
              <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                <AlertCircle className="mt-0.5 size-3 shrink-0" />
                <span>{error}</span>
              </div>
            )}
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button type="submit" disabled={!name.trim() || submitting}>
              {submitting && <Spinner className="mr-2 size-4" />}
              创建并发布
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
        'w-full rounded-md border px-3 py-2 text-left transition-colors',
        active ? 'border-primary bg-primary/5' : 'border-border hover:bg-muted',
      )}
    >
      <span className="block text-sm font-medium">{title}</span>
      <span className="block text-xs text-muted-foreground">{description}</span>
    </button>
  );
}
