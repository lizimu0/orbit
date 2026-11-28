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
  Skeleton,
} from '@orbit/ui';
import { AlertTriangle, BarChart3, RefreshCw, TrendingUp } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { MiniBarChart } from '@/components/charts/mini-bar-chart';
import { ErrorState } from '@/components/error-state';
import { PageHeader } from '@/components/page-header';
import { toErrorMessage } from '@/lib/api-client';
import { getUsageSummary, type UsageSummary } from '@/lib/billing-api';
import { useLatestRequest } from '@/lib/hooks/use-latest-request';

const DAY_WINDOWS = [7, 30, 90] as const;

export default function UsagePage() {
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [days, setDays] = useState<number>(30);
  /**
   * 时间范围切换存在竞态：`days` 变化会重新发请求。
   * 快速点 7 → 30 → 90 时，若 30 天的响应最慢，它会**最后到达并覆盖**
   * 90 天的结果 —— 用户看到的数字与自己选的范围不符，且没有报错。
   *
   * 用序号守卫丢弃过时响应（与三个管理端页面同一方案）。
   */
  const latestRequest = useLatestRequest();

  const load = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      const result = await latestRequest(() => getUsageSummary({ days }));
      // null = 期间又发起了更新的请求，本次结果已过时
      if (!result) return;
      setUsage(result);
    } catch (cause) {
      setError(toErrorMessage(cause, '加载用量失败'));
    }
  }, [days, latestRequest]);

  useEffect(() => {
    void load();
  }, [load]);

  const { quota } = usage ?? {
    quota: { llmTokensPerMonth: 0, runsPerMonth: 0, tokensPercent: 0, runsPercent: 0 },
  };
  const unlimited = quota.llmTokensPerMonth < 0;
  const isEmpty = usage ? usage.tokensUsed === 0 && usage.runsUsed === 0 : true;

  return (
    <div className="editorial-enter space-y-6">
      <PageHeader
        eyebrow="Usage & Metering"
        title="用量分析"
        description={
          usage
            ? `当前计费周期 ${formatDate(usage.periodStart)} – ${formatDate(usage.periodEnd)}，成本按调用时刻的价格表精确核算。`
            : '统计租户下的 Token 消耗、工作流调用次数与各模型成本构成。'
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-xl border border-border bg-surface p-1">
              {DAY_WINDOWS.map((windowDays) => (
                <button
                  key={windowDays}
                  type="button"
                  onClick={() => setDays(windowDays)}
                  className={cn(
                    'rounded-lg px-2.5 py-1 text-xs font-medium transition-all',
                    days === windowDays
                      ? 'bg-card text-foreground shadow-[0_1px_2px_rgba(25,24,21,0.06)]'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  近 {windowDays} 天
                </button>
              ))}
            </div>
            <Button variant="outline" size="sm" onClick={() => void load()}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              刷新
            </Button>
          </div>
        }
      />

      {error ? (
        <ErrorState
          variant="card"
          title="加载用量数据失败"
          message={error}
          onRetry={() => void load()}
        />
      ) : !usage ? (
        <div className="space-y-5">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-24 w-full rounded-card" />
            ))}
          </div>
          <Skeleton className="h-64 w-full rounded-card" />
        </div>
      ) : (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <MetricCard label="Token 总用量" value={formatNumber(usage.tokensUsed)} />
            <MetricCard label="Agent 运行次数" value={formatNumber(usage.runsUsed)} />
            <MetricCard label="模型总成本" value={`$${usage.costUsd.toFixed(4)}`} highlight />
            <MetricCard
              label="单次运行均值"
              value={usage.runsUsed > 0 ? `$${(usage.costUsd / usage.runsUsed).toFixed(4)}` : '—'}
            />
          </div>

          <Card>
            <CardHeader className="pb-3">
              <CardTitle>月度配额使用</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <QuotaBar
                label="LLM Tokens"
                used={usage.tokensUsed}
                limit={quota.llmTokensPerMonth}
                percent={quota.tokensPercent}
                unlimited={unlimited}
              />

              <QuotaBar
                label="工作流运行次数"
                used={usage.runsUsed}
                limit={quota.runsPerMonth}
                percent={quota.runsPercent}
                unlimited={quota.runsPerMonth < 0}
              />

              {!unlimited && quota.tokensPercent >= 80 ? (
                <div className="flex items-start gap-2.5 rounded-xl border border-[#f3dfb5] bg-[#fdf5e6] px-4 py-3 text-xs text-[#8a5010]">
                  <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                  <span>
                    Token 额度已用 {quota.tokensPercent}%。达到 100% 时请求会被拒绝（HTTP
                    402），建议前往{' '}
                    <Link href="/billing" className="font-semibold underline">
                      账单页面
                    </Link>{' '}
                    核对套餐额度。
                  </span>
                </div>
              ) : null}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="flex-row items-center justify-between pb-2">
              <CardTitle>每日成本趋势</CardTitle>
              <Badge variant="secondary" className="font-mono">
                近 {days} 天
              </Badge>
            </CardHeader>
            <CardContent>
              {isEmpty || usage.series.length === 0 ? (
                <EmptyState
                  className="py-10"
                  icon={<BarChart3 className="size-5" aria-hidden="true" />}
                  title="还没有用量数据"
                  description="发起一次对话或运行一个 Agent，每日消耗趋势会显示在这里。"
                />
              ) : (
                <MiniBarChart
                  data={usage.series.map((point) => ({
                    label: point.day,
                    value: point.costUsd,
                  }))}
                  formatValue={(value) => `$${value.toFixed(4)}`}
                />
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="flex-row items-center justify-between pb-3">
              <div className="flex items-center gap-2">
                <TrendingUp className="size-4 text-accent" aria-hidden="true" />
                <CardTitle>按模型消耗拆分</CardTitle>
              </div>
              <span className="text-xs text-muted-foreground">按成本从高到低排序</span>
            </CardHeader>
            <CardContent>
              {usage.byModel.length === 0 ? (
                <p className="py-6 text-center text-sm text-muted-foreground">暂无模型调用记录。</p>
              ) : (
                <ul className="space-y-3.5">
                  {usage.byModel.map((row) => {
                    const maxCost = Math.max(
                      ...usage.byModel.map((item) => item.costUsd),
                      0.000001,
                    );
                    const width = Math.max(3, (row.costUsd / maxCost) * 100);
                    return (
                      <li key={row.model} className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="truncate font-mono font-medium text-foreground">
                            {row.model}
                          </span>
                          <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
                            {formatNumber(row.quantity)} tokens · ${row.costUsd.toFixed(4)}
                          </span>
                        </div>
                        <div className="h-2 overflow-hidden rounded-full bg-muted">
                          <div
                            className="h-full rounded-full bg-accent/80"
                            style={{ width: `${width}%` }}
                          />
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}

function MetricCard({
  label,
  value,
  highlight = false,
}: {
  label: string;
  value: string;
  highlight?: boolean;
}) {
  return (
    <Card>
      <CardContent className="p-5">
        <p className="text-xs font-medium text-muted-foreground">{label}</p>
        <p
          className={cn(
            'mt-2 font-mono text-2xl font-semibold tracking-[-0.02em] tabular-nums',
            highlight ? 'text-accent' : 'text-foreground',
          )}
        >
          {value}
        </p>
      </CardContent>
    </Card>
  );
}

function QuotaBar({
  label,
  used,
  limit,
  percent,
  unlimited,
}: {
  label: string;
  used: number;
  limit: number;
  percent: number;
  unlimited: boolean;
}) {
  const tone = percent >= 100 ? 'bg-destructive' : percent >= 80 ? 'bg-[#d97706]' : 'bg-accent';

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between text-xs">
        <span className="font-medium text-foreground">{label}</span>
        <span className="font-mono tabular-nums text-muted-foreground">
          {formatNumber(used)}
          {unlimited ? ' / 不限' : ` / ${formatNumber(limit)}`}
          {!unlimited ? <span className="ml-1.5 text-foreground">({percent}%)</span> : null}
        </span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-muted">
        <div
          className={cn('h-full rounded-full transition-all duration-300', tone)}
          style={{ width: unlimited ? '6%' : `${Math.min(100, Math.max(percent, 2))}%` }}
        />
      </div>
    </div>
  );
}

function formatNumber(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}K`;
  return String(value);
}

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString('zh-CN');
  } catch {
    return iso;
  }
}
