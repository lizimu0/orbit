'use client';

import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  cn,
  EmptyState,
  Input,
  Skeleton,
  Spinner,
  useToast,
} from '@orbit/ui';
import {
  ArrowLeft,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  ListChecks,
  PauseCircle,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ErrorState } from '@/components/error-state';
import { PageHeader } from '@/components/page-header';
import { approveRun, getRun, listRuns, type RunDetail, type RunSummary } from '@/lib/agent-api';
import { toErrorMessage } from '@/lib/api-client';

type StatusFilter = 'ALL' | RunDetail['status'];

const STATUS_FILTERS: ReadonlyArray<{ value: StatusFilter; label: string }> = [
  { value: 'ALL', label: '全部' },
  { value: 'RUNNING', label: '执行中' },
  { value: 'AWAITING_APPROVAL', label: '待审批' },
  { value: 'SUCCEEDED', label: '已完成' },
  { value: 'FAILED', label: '失败' },
];

export function RunsView() {
  const [runId, setRunId] = useState<string | null>(null);

  useEffect(() => {
    const syncFromUrl = () => {
      const params = new URLSearchParams(window.location.search);
      setRunId(params.get('runId'));
    };
    syncFromUrl();
    window.addEventListener('popstate', syncFromUrl);
    return () => window.removeEventListener('popstate', syncFromUrl);
  }, []);

  const openRun = (id: string) => {
    window.history.pushState({}, '', `/runs?runId=${encodeURIComponent(id)}`);
    setRunId(id);
  };

  const backToList = () => {
    window.history.pushState({}, '', '/runs');
    setRunId(null);
  };

  return runId ? (
    <RunDetailView runId={runId} onBack={backToList} />
  ) : (
    <RunListView onOpen={openRun} />
  );
}

function RunListView({ onOpen }: { onOpen: (runId: string) => void }) {
  const [runs, setRuns] = useState<RunSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<StatusFilter>('ALL');

  const load = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      const result = await listRuns({ limit: 40 });
      setRuns(result.items);
    } catch (cause) {
      setError(toErrorMessage(cause, '加载运行记录失败'));
      setRuns([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const pending = runs?.some((run) => run.status === 'QUEUED' || run.status === 'RUNNING');
    if (!pending) return;

    const timer = setInterval(() => {
      void load().catch(() => undefined);
    }, 3_000);
    return () => clearInterval(timer);
  }, [runs, load]);

  const filteredRuns = useMemo(() => {
    if (!runs) return [];
    if (filter === 'ALL') return runs;
    return runs.filter((run) => run.status === filter);
  }, [runs, filter]);

  return (
    <div className="editorial-enter space-y-6">
      <PageHeader
        eyebrow="Execution Runs"
        title="运行记录"
        description="追踪每次 Agent 执行的节点轨迹、输入输出、耗时与 Token 成本。"
        badge={
          runs && !error ? (
            <Badge variant="secondary" className="font-mono tabular-nums">
              {runs.length} 条记录
            </Badge>
          ) : null
        }
        actions={
          <Button variant="outline" size="sm" onClick={() => void load()}>
            <RefreshCw className="size-3.5" aria-hidden="true" />
            刷新
          </Button>
        }
      />

      {error && runs?.length === 0 ? (
        <ErrorState
          variant="card"
          title="加载运行记录失败"
          message={error}
          onRetry={() => void load()}
        />
      ) : (
        <>
          {runs && runs.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {STATUS_FILTERS.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  onClick={() => setFilter(item.value)}
                  className={cn(
                    'rounded-full border px-3 py-1 text-xs font-medium transition-colors',
                    filter === item.value
                      ? 'border-ink bg-ink text-primary-foreground'
                      : 'border-border bg-card text-muted-foreground hover:border-border-strong hover:text-foreground',
                  )}
                >
                  {item.label}
                </button>
              ))}
            </div>
          ) : null}

          {runs === null ? (
            <div className="space-y-2.5">
              <Skeleton className="h-16 w-full rounded-card" />
              <Skeleton className="h-16 w-full rounded-card" />
              <Skeleton className="h-16 w-full rounded-card" />
            </div>
          ) : filteredRuns.length === 0 ? (
            <Card className="border-dashed bg-surface/35 shadow-none">
              <EmptyState
                className="py-16"
                icon={<ListChecks className="size-5" aria-hidden="true" />}
                title={runs.length === 0 ? '还没有运行记录' : '没有符合当前状态的运行'}
                description={
                  runs.length === 0
                    ? '在「Agent」页面触发一次执行，详细轨迹会实时同步到这里。'
                    : '切换到其他状态或刷新重试。'
                }
              />
            </Card>
          ) : (
            <Card className="overflow-hidden">
              <ul className="divide-y divide-border">
                {filteredRuns.map((run) => (
                  <li key={run.id}>
                    <button
                      type="button"
                      onClick={() => onOpen(run.id)}
                      className="flex w-full items-center gap-3.5 px-4 py-3.5 text-left transition-colors hover:bg-surface/65 sm:px-5"
                    >
                      <StatusIcon status={run.status} />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-sm font-medium text-foreground">
                            {run.agentName ?? '未命名 Agent'}
                          </span>
                          <RunStatusBadge status={run.status} />
                        </div>
                        <p className="mt-1 truncate font-mono text-[11px] tabular-nums text-muted-foreground">
                          {formatTime(run.createdAt)}
                          {run.latencyMs !== null ? ` · ${formatDuration(run.latencyMs)}` : ''}
                          {` · ${run.inputTokens + run.outputTokens} tokens`}
                          {run.costUsd > 0 ? ` · $${run.costUsd.toFixed(6)}` : ''}
                        </p>
                        {run.errorMessage ? (
                          <p className="mt-1 truncate text-xs text-destructive">
                            {run.errorMessage}
                          </p>
                        ) : null}
                      </div>
                      <span className="hidden shrink-0 rounded-md border border-border bg-surface px-2 py-0.5 font-mono text-[11px] text-muted-foreground sm:inline">
                        {run.id.slice(0, 10)}…
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </>
      )}
    </div>
  );
}

function RunDetailView({ runId, onBack }: { runId: string; onBack: () => void }) {
  const toast = useToast();
  const [run, setRun] = useState<RunDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deciding, setDeciding] = useState(false);
  const [comment, setComment] = useState('');

  const load = useCallback(async (): Promise<RunDetail | null> => {
    setError(null);
    try {
      const detail = await getRun(runId);
      setRun(detail);
      return detail;
    } catch (cause) {
      setError(toErrorMessage(cause, '加载运行详情失败'));
      return null;
    }
  }, [runId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const pending = run !== null && (run.status === 'QUEUED' || run.status === 'RUNNING');
    if (!pending) return;

    const timer = setInterval(() => {
      void load().catch(() => undefined);
    }, 2_000);
    return () => clearInterval(timer);
  }, [run, load]);

  const handleDecision = async (decision: 'approve' | 'reject'): Promise<void> => {
    /**
     * 审批按钮只在 run 已加载且处于 AWAITING_APPROVAL 时渲染，
     * 所以这里理论上是死代码。但**必须显式拒绝**而不是发一个序号错的请求：
     * 序号一旦算错（比如拿 undefined + 1 = NaN），
     * 服务端要么 400、要么在最坏情况下误判为合法审批。
     */
    if (!run) return;

    setDeciding(true);
    try {
      await approveRun({
        runId,
        decision,
        /**
         * 必须带序号（第十二轮 P1-3）：`approvalSeq` 是已通过的次数，
         * 本次审批的是第 `approvalSeq + 1` 个节点。
         *
         * 不带的话服务端无法区分"本节点的正常审批"与"上一节点的迟到重试"，
         * 重试会错误放行下一个审批节点。
         */
        expectedApprovalSeq: run.approvalSeq + 1,
        ...(comment.trim() ? { comment: comment.trim() } : {}),
      });
      toast.toast({
        variant: 'success',
        title: decision === 'approve' ? '已批准，运行将继续执行' : '已拒绝，运行已终止',
      });
      setComment('');
      await load();
    } catch (cause) {
      toast.toast({
        title: '操作失败',
        description: toErrorMessage(cause),
        variant: 'error',
      });
    } finally {
      setDeciding(false);
    }
  };

  if (error) {
    return (
      <div className="editorial-enter space-y-4">
        <Button variant="ghost" size="sm" onClick={onBack}>
          <ArrowLeft className="size-4" aria-hidden="true" />
          返回运行列表
        </Button>
        <ErrorState
          variant="card"
          title="加载运行详情失败"
          message={error}
          onRetry={() => void load()}
        />
      </div>
    );
  }

  if (!run) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-8 w-36" />
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-20 w-full rounded-card" />
          ))}
        </div>
        <Skeleton className="h-64 w-full rounded-card" />
      </div>
    );
  }

  const isPending = run.status === 'QUEUED' || run.status === 'RUNNING';

  return (
    <div className="editorial-enter space-y-6">
      <div className="space-y-3 border-b border-border/80 pb-5">
        <Button variant="ghost" size="xs" onClick={onBack} className="-ml-2 text-muted-foreground">
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          返回运行列表
        </Button>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <StatusIcon status={run.status} />
              <h1 className="text-2xl font-semibold tracking-[-0.02em] text-foreground">
                {statusLabel(run.status)}
              </h1>
              <RunStatusBadge status={run.status} />
              {isPending ? <Spinner size="sm" /> : null}
            </div>
            <p className="font-mono text-xs text-muted-foreground">
              {run.id} · 创建于 {formatTime(run.createdAt)}
            </p>
          </div>
        </div>
      </div>

      {/* 待审批操作横幅 */}
      {run.status === 'AWAITING_APPROVAL' ? (
        <Card className="border-warning-border bg-warning-soft/80 shadow-none">
          <CardContent className="space-y-3 p-5">
            <div className="flex items-start gap-2.5 text-warning">
              <PauseCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <div>
                <p className="text-sm font-semibold">工作流正在等待人工审批</p>
                <p className="mt-0.5 text-xs leading-relaxed opacity-90">
                  该运行命中了审批节点，请核对已执行步骤与输出后决定放行或终止。
                </p>
              </div>
            </div>

            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <Input
                value={comment}
                onChange={(event) => setComment(event.target.value)}
                placeholder="审批备注（选填）"
                disabled={deciding}
                className="h-9 bg-card text-xs sm:flex-1"
              />
              <div className="flex shrink-0 gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={deciding}
                  onClick={() => void handleDecision('reject')}
                >
                  拒绝并终止
                </Button>
                <Button
                  size="sm"
                  variant="accent"
                  disabled={deciding}
                  onClick={() => void handleDecision('approve')}
                >
                  {deciding ? <Spinner size="sm" /> : null}
                  通过并继续
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>
      ) : null}

      {/* 四格指标 */}
      <div className="grid grid-cols-2 gap-3.5 sm:grid-cols-4">
        <MetricCard label="输入 Tokens" value={String(run.inputTokens)} />
        <MetricCard label="输出 Tokens" value={String(run.outputTokens)} />
        <MetricCard label="本次成本" value={`$${run.costUsd.toFixed(6)}`} />
        <MetricCard
          label="执行耗时"
          value={run.latencyMs !== null ? formatDuration(run.latencyMs) : '—'}
        />
      </div>

      {run.errorMessage ? (
        <ErrorState
          title={run.errorCode ? `执行异常 (${run.errorCode})` : '执行异常'}
          message={run.errorMessage}
        />
      ) : null}

      {/* 步骤时间线 */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle>执行步骤时间线（{run.steps?.length ?? 0}）</CardTitle>
        </CardHeader>
        <CardContent>
          {run.steps && run.steps.length > 0 ? (
            <ol className="space-y-4">
              {run.steps.map((step, index) => (
                <li key={`${step.nodeId}-${index}`} className="relative pl-6">
                  <span className="absolute left-0 top-1.5 size-3 rounded-full border-2 border-accent bg-card" />
                  {index < (run.steps?.length ?? 0) - 1 ? (
                    <span className="absolute left-[5px] top-5 h-[calc(100%+0.5rem)] w-px bg-border" />
                  ) : null}

                  <div className="rounded-xl border border-border bg-surface/45 p-3.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-sm font-medium text-foreground">
                        {step.nodeId}
                      </span>
                      <Badge variant="outline" className="font-mono">
                        {step.kind}
                      </Badge>
                      <StepStatus status={step.status} />
                      <span className="ml-auto flex flex-wrap gap-3 font-mono text-[11px] tabular-nums text-muted-foreground">
                        {step.latencyMs !== null ? (
                          <span>{formatDuration(step.latencyMs)}</span>
                        ) : null}
                        {step.inputTokens > 0 || step.outputTokens > 0 ? (
                          <span>{step.inputTokens + step.outputTokens} tokens</span>
                        ) : null}
                        {step.costUsd > 0 ? <span>${step.costUsd.toFixed(6)}</span> : null}
                      </span>
                    </div>

                    {step.errorMessage ? (
                      <p className="mt-2 text-xs text-destructive">{step.errorMessage}</p>
                    ) : null}

                    {step.output !== null && step.output !== undefined ? (
                      <details className="mt-2.5">
                        <summary className="cursor-pointer text-xs font-medium text-muted-foreground hover:text-foreground">
                          查看节点输出
                        </summary>
                        <JsonBlock value={step.output} />
                      </details>
                    ) : null}
                  </div>
                </li>
              ))}
            </ol>
          ) : (
            <p className="py-4 text-sm text-muted-foreground">暂无步骤记录。</p>
          )}
        </CardContent>
      </Card>

      {run.output !== null && run.output !== undefined ? (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle>最终输出</CardTitle>
          </CardHeader>
          <CardContent>
            <JsonBlock value={run.output} maxHeightClass="max-h-80" />
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}

function JsonBlock({
  value,
  maxHeightClass = 'max-h-52',
}: {
  value: unknown;
  maxHeightClass?: string;
}) {
  const [copied, setCopied] = useState(false);
  const formatted = safeStringify(value);

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(formatted);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // 忽略剪贴板权限受限
    }
  };

  return (
    <div className="relative mt-2 overflow-hidden rounded-xl border border-border bg-card">
      <button
        type="button"
        onClick={() => void copy()}
        className="absolute right-2.5 top-2 inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
      >
        {copied ? (
          <>
            <Check className="size-3 text-success" aria-hidden="true" />
            已复制
          </>
        ) : (
          <>
            <Copy className="size-3" aria-hidden="true" />
            复制
          </>
        )}
      </button>
      <pre
        className={cn(
          'soft-scrollbar overflow-auto p-3.5 pr-20 font-mono text-[11px] leading-relaxed text-foreground',
          maxHeightClass,
        )}
      >
        {formatted}
      </pre>
    </div>
  );
}

function MetricCard({ label, value }: { label: string; value: string }) {
  return (
    <Card>
      <CardContent className="p-4">
        <p className="text-xs text-muted-foreground">{label}</p>
        <p className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-foreground">
          {value}
        </p>
      </CardContent>
    </Card>
  );
}

function RunStatusBadge({ status }: { status: RunDetail['status'] }) {
  switch (status) {
    case 'SUCCEEDED':
      return <Badge variant="success">已完成</Badge>;
    case 'RUNNING':
      return <Badge variant="info">执行中</Badge>;
    case 'AWAITING_APPROVAL':
      return <Badge variant="warning">待审批</Badge>;
    case 'FAILED':
      return <Badge variant="destructive">失败</Badge>;
    case 'CANCELLED':
      return <Badge variant="secondary">已取消</Badge>;
    default:
      return <Badge variant="secondary">排队中</Badge>;
  }
}

function StatusIcon({ status }: { status: string }) {
  const config = {
    QUEUED: { icon: Clock, className: 'text-muted-foreground' },
    RUNNING: { icon: Spinner, className: 'text-slate-accent' },
    SUCCEEDED: { icon: CheckCircle2, className: 'text-success' },
    FAILED: { icon: XCircle, className: 'text-destructive' },
    CANCELLED: { icon: XCircle, className: 'text-muted-foreground' },
    AWAITING_APPROVAL: { icon: PauseCircle, className: 'text-warning' },
  }[status] ?? { icon: Clock, className: 'text-muted-foreground' };

  const Icon = config.icon;
  return <Icon className={cn('size-4 shrink-0', config.className)} />;
}

function StepStatus({ status }: { status: string }) {
  if (status === 'SUCCEEDED') return <Badge variant="success">成功</Badge>;
  if (status === 'FAILED') return <Badge variant="destructive">失败</Badge>;
  return <Badge variant="secondary">{status}</Badge>;
}

function statusLabel(status: RunDetail['status']): string {
  switch (status) {
    case 'QUEUED':
      return '排队中';
    case 'RUNNING':
      return '执行中';
    case 'SUCCEEDED':
      return '运行已完成';
    case 'FAILED':
      return '运行失败';
    case 'CANCELLED':
      return '已取消';
    case 'AWAITING_APPROVAL':
      return '等待人工审批';
    default:
      return status;
  }
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return iso;
  }
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
}

function safeStringify(value: unknown): string {
  try {
    const json = JSON.stringify(value, null, 2);
    if (json === undefined) return String(value);
    return json.length > 4000 ? `${json.slice(0, 4000)}\n…（已截断）` : json;
  } catch {
    return String(value);
  }
}
