'use client';

import { Button, Card, CardContent, cn, EmptyState, Skeleton, Spinner, useToast } from '@orbit/ui';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  ListChecks,
  PauseCircle,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { approveRun, getRun, listRuns, type RunDetail, type RunSummary } from '@/lib/agent-api';
import { toErrorMessage } from '@/lib/api-client';

/**
 * 运行记录页。
 *
 * 两种视图：
 *   1. 列表（无 ?runId）—— 最近的运行，含状态、耗时、成本
 *   2. 详情（?runId=xxx）—— 每步的输入输出、token、成本
 *
 * 为什么用 query 参数而不是路由段：
 *   列表与详情共享「从列表点进详情再返回」的语境，
 *   query 参数让浏览器后退按钮自然工作，也不需要两个页面文件。
 *
 * 轮询策略：只在存在非终态运行时轮询，到终态自动停（避免空转打接口）。
 */
export default function RunsPage() {
  const [runId, setRunId] = useState<string | null>(null);

  // 从 URL 读取 runId（不用 useSearchParams：它在静态导出时要求 Suspense 边界）
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setRunId(params.get('runId'));
  }, []);

  return runId ? (
    <RunDetailView
      runId={runId}
      onBack={() => {
        window.history.pushState({}, '', '/runs');
        setRunId(null);
      }}
    />
  ) : (
    <RunListView onOpen={(id) => setRunId(id)} />
  );
}

// ---------------------------------------------------------------------------
// 列表
// ---------------------------------------------------------------------------

function RunListView({ onOpen }: { onOpen: (runId: string) => void }) {
  const [runs, setRuns] = useState<RunSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      const result = await listRuns({ limit: 30 });
      setRuns(result.items);
    } catch (cause) {
      setError(toErrorMessage(cause, '加载运行记录失败'));
      setRuns([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // 有非终态运行时轮询
  useEffect(() => {
    const pending = runs?.some((run) => run.status === 'QUEUED' || run.status === 'RUNNING');
    if (!pending) return;

    const timer = setInterval(() => {
      void load().catch(() => undefined);
    }, 3_000);
    return () => clearInterval(timer);
  }, [runs, load]);

  if (error && runs?.length === 0) {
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
          <h1 className="text-lg font-semibold">运行记录</h1>
          <p className="text-sm text-muted-foreground">
            每次执行的步骤耗时、token 消耗与成本。点击查看详情。
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void load()}>
          <RefreshCw className="mr-2 size-4" />
          刷新
        </Button>
      </div>

      {runs === null ? (
        <div className="space-y-2">
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </div>
      ) : runs.length === 0 ? (
        <Card>
          <CardContent className="p-8">
            <EmptyState
              icon={<ListChecks className="size-6" />}
              title="还没有运行记录"
              description="在「Agent」页面运行一次，记录就会出现在这里。"
            />
          </CardContent>
        </Card>
      ) : (
        <ul className="divide-y divide-border rounded-lg border border-border bg-card">
          {runs.map((run) => (
            <li key={run.id}>
              <button
                type="button"
                onClick={() => onOpen(run.id)}
                className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/50"
              >
                <StatusIcon status={run.status} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm font-medium">
                      {run.agentName ?? '（无 Agent）'}
                    </span>
                    {run.status === 'AWAITING_APPROVAL' && (
                      <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-600">
                        待审批
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {formatTime(run.createdAt)}
                    {run.latencyMs !== null && ` · ${formatDuration(run.latencyMs)}`}
                    {` · ${run.inputTokens + run.outputTokens} tokens`}
                    {run.costUsd > 0 && ` · $${run.costUsd.toFixed(6)}`}
                  </p>
                  {run.errorMessage && (
                    <p className="mt-0.5 truncate text-xs text-destructive">{run.errorMessage}</p>
                  )}
                </div>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {run.id.slice(0, 8)}…
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 详情
// ---------------------------------------------------------------------------

function RunDetailView({ runId, onBack }: { runId: string; onBack: () => void }) {
  const toast = useToast();
  const [run, setRun] = useState<RunDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deciding, setDeciding] = useState(false);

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

  // 非终态时轮询
  useEffect(() => {
    const pending = run !== null && (run.status === 'QUEUED' || run.status === 'RUNNING');
    if (!pending) return;

    const timer = setInterval(() => {
      void load().catch(() => undefined);
    }, 2_000);
    return () => clearInterval(timer);
  }, [run, load]);

  const handleDecision = async (decision: 'approve' | 'reject'): Promise<void> => {
    setDeciding(true);
    try {
      await approveRun({ runId, decision });
      toast.toast({
        title: decision === 'approve' ? '已通过，运行将继续' : '已拒绝，运行已终止',
      });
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
      <Card>
        <CardContent className="flex flex-col items-center gap-3 p-8 text-center">
          <AlertCircle className="size-8 text-destructive" />
          <p className="text-sm text-muted-foreground">{error}</p>
          <Button variant="outline" size="sm" onClick={onBack}>
            返回列表
          </Button>
        </CardContent>
      </Card>
    );
  }

  if (!run) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }

  const isPending = run.status === 'QUEUED' || run.status === 'RUNNING';

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-3">
          <Button variant="ghost" size="sm" onClick={onBack}>
            ← 返回
          </Button>
          <div>
            <div className="flex items-center gap-2">
              <StatusIcon status={run.status} />
              <h1 className="text-lg font-semibold">{statusLabel(run.status)}</h1>
              {isPending && <Spinner className="size-3" />}
            </div>
            <p className="text-xs text-muted-foreground">
              {run.id} · 开始于 {formatTime(run.createdAt)}
            </p>
          </div>
        </div>

        {run.status === 'AWAITING_APPROVAL' && (
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={deciding}
              onClick={() => void handleDecision('reject')}
            >
              拒绝
            </Button>
            <Button size="sm" disabled={deciding} onClick={() => void handleDecision('approve')}>
              {deciding && <Spinner className="mr-2 size-3" />}
              通过并继续
            </Button>
          </div>
        )}
      </div>

      {/* 概览指标 */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <MetricCard label="输入 tokens" value={String(run.inputTokens)} />
        <MetricCard label="输出 tokens" value={String(run.outputTokens)} />
        <MetricCard label="成本" value={`$${run.costUsd.toFixed(6)}`} />
        <MetricCard
          label="耗时"
          value={run.latencyMs !== null ? formatDuration(run.latencyMs) : '—'}
        />
      </div>

      {run.errorMessage && (
        <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          <AlertCircle className="mt-0.5 size-4 shrink-0" />
          <div>
            {run.errorCode && <p className="font-mono text-xs">{run.errorCode}</p>}
            <p>{run.errorMessage}</p>
          </div>
        </div>
      )}

      {/* 步骤时间线 */}
      <Card>
        <CardContent className="p-4">
          <h2 className="mb-3 text-sm font-medium">执行步骤（{run.steps?.length ?? 0}）</h2>

          {run.steps && run.steps.length > 0 ? (
            <ol className="space-y-3">
              {run.steps.map((step, index) => (
                <li key={`${step.nodeId}-${index}`} className="relative pl-6">
                  {/* 时间线竖线与节点 */}
                  <span className="absolute left-0 top-1.5 size-3 rounded-full border-2 border-border bg-background" />
                  {index < (run.steps?.length ?? 0) - 1 && (
                    <span className="absolute left-[5px] top-5 h-full w-0.5 bg-border" />
                  )}

                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm">{step.nodeId}</span>
                    <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                      {step.kind}
                    </span>
                    <StepStatus status={step.status} />
                    {step.latencyMs !== null && (
                      <span className="text-xs text-muted-foreground">
                        {formatDuration(step.latencyMs)}
                      </span>
                    )}
                    {(step.inputTokens > 0 || step.outputTokens > 0) && (
                      <span className="text-xs text-muted-foreground">
                        {step.inputTokens + step.outputTokens} tokens
                      </span>
                    )}
                    {step.costUsd > 0 && (
                      <span className="text-xs text-muted-foreground">
                        ${step.costUsd.toFixed(6)}
                      </span>
                    )}
                  </div>

                  {step.errorMessage && (
                    <p className="mt-1 text-xs text-destructive">{step.errorMessage}</p>
                  )}

                  {step.output !== null && step.output !== undefined && (
                    <details className="mt-1">
                      <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">
                        查看输出
                      </summary>
                      <pre className="mt-1 max-h-48 overflow-auto rounded bg-muted/50 p-2 text-[11px] leading-relaxed">
                        {safeStringify(step.output)}
                      </pre>
                    </details>
                  )}
                </li>
              ))}
            </ol>
          ) : (
            <p className="text-sm text-muted-foreground">暂无步骤记录。</p>
          )}
        </CardContent>
      </Card>

      {run.output !== null && run.output !== undefined && (
        <Card>
          <CardContent className="p-4">
            <h2 className="mb-2 text-sm font-medium">最终输出</h2>
            <pre className="max-h-72 overflow-auto rounded bg-muted/50 p-2 text-[11px] leading-relaxed">
              {safeStringify(run.output)}
            </pre>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 辅助
// ---------------------------------------------------------------------------

function MetricCard({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-border bg-card p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 font-mono text-sm">{value}</p>
    </div>
  );
}

function StatusIcon({ status }: { status: string }) {
  const config = {
    QUEUED: { icon: Clock, className: 'text-muted-foreground' },
    RUNNING: { icon: Spinner, className: 'text-primary' },
    SUCCEEDED: { icon: CheckCircle2, className: 'text-emerald-600' },
    FAILED: { icon: XCircle, className: 'text-destructive' },
    CANCELLED: { icon: XCircle, className: 'text-muted-foreground' },
    AWAITING_APPROVAL: { icon: PauseCircle, className: 'text-amber-600' },
  }[status] ?? { icon: Clock, className: 'text-muted-foreground' };

  const Icon = config.icon;
  return <Icon className={cn('size-4 shrink-0', config.className)} />;
}

function StepStatus({ status }: { status: string }) {
  const className =
    status === 'SUCCEEDED'
      ? 'bg-emerald-500/10 text-emerald-600'
      : status === 'FAILED'
        ? 'bg-destructive/10 text-destructive'
        : 'bg-muted text-muted-foreground';

  return (
    <span className={cn('rounded px-1.5 py-0.5 text-[10px]', className)}>
      {status === 'SUCCEEDED' ? '成功' : status === 'FAILED' ? '失败' : status}
    </span>
  );
}

function statusLabel(status: RunDetail['status']): string {
  switch (status) {
    case 'QUEUED':
      return '排队中';
    case 'RUNNING':
      return '执行中';
    case 'SUCCEEDED':
      return '已完成';
    case 'FAILED':
      return '失败';
    case 'CANCELLED':
      return '已取消';
    case 'AWAITING_APPROVAL':
      return '等待审批';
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

/** 安全序列化：循环引用/超大对象不该让页面崩溃 */
function safeStringify(value: unknown): string {
  try {
    const json = JSON.stringify(value, null, 2);
    if (json === undefined) return String(value);
    return json.length > 4000 ? `${json.slice(0, 4000)}\n…（已截断）` : json;
  } catch {
    return String(value);
  }
}
