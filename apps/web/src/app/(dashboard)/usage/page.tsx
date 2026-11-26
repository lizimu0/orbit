'use client';

import { Button, Card, CardContent, cn, EmptyState, Skeleton } from '@orbit/ui';
import { AlertCircle, BarChart3, RefreshCw, TrendingUp } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { MiniBarChart } from '@/components/charts/mini-bar-chart';
import { toErrorMessage } from '@/lib/api-client';
import { getUsageSummary, type UsageSummary } from '@/lib/billing-api';

/**
 * 用量页面。
 *
 * 设计决策：
 *   1. **不引入图表库**：recharts/chart.js 会给 bundle 加 100KB+，
 *      而我们只需要「按天的柱状趋势」这一种图。手写 SVG 完全够用，
 *      且样式与设计系统一致。
 *   2. **配额用进度条而非数字**：80% 这类比例用视觉表达更直观，
 *      越接近上限越警示（颜色随百分比变化）。
 *   3. **按模型拆分**是排障重点：「哪个模型在烧钱」比总量更有行动价值。
 */
export default function UsagePage() {
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [days, setDays] = useState(30);

  const load = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      setUsage(await getUsageSummary({ days }));
    } catch (cause) {
      setError(toErrorMessage(cause, '加载用量失败'));
    }
  }, [days]);

  useEffect(() => {
    void load();
  }, [load]);

  if (error) {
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

  if (!usage) {
    return (
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  const { quota } = usage;
  const unlimited = quota.llmTokensPerMonth < 0;
  const isEmpty = usage.tokensUsed === 0 && usage.runsUsed === 0;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-lg font-semibold">用量</h1>
          <p className="text-sm text-muted-foreground">
            本计费周期 {formatDate(usage.periodStart)} – {formatDate(usage.periodEnd)}。
            成本按调用时刻的价格表核算。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <select
            value={days}
            onChange={(event) => setDays(Number(event.target.value))}
            className="rounded-md border border-input bg-background px-2 py-1.5 text-sm"
          >
            <option value={7}>近 7 天</option>
            <option value={30}>近 30 天</option>
            <option value={90}>近 90 天</option>
          </select>
          <Button variant="outline" size="sm" onClick={() => void load()}>
            <RefreshCw className="mr-2 size-4" />
            刷新
          </Button>
        </div>
      </div>

      {/* 指标卡 */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <MetricCard label="Token 用量" value={formatNumber(usage.tokensUsed)} />
        <MetricCard label="运行次数" value={formatNumber(usage.runsUsed)} />
        <MetricCard label="模型成本" value={`$${usage.costUsd.toFixed(4)}`} highlight />
        <MetricCard
          label="平均每次成本"
          value={usage.runsUsed > 0 ? `$${(usage.costUsd / usage.runsUsed).toFixed(4)}` : '—'}
        />
      </div>

      {/* 配额进度 */}
      <Card>
        <CardContent className="space-y-4 p-4">
          <h2 className="text-sm font-medium">配额使用</h2>

          <QuotaBar
            label="LLM Tokens"
            used={usage.tokensUsed}
            limit={quota.llmTokensPerMonth}
            percent={quota.tokensPercent}
            unlimited={unlimited}
          />

          <QuotaBar
            label="运行次数"
            used={usage.runsUsed}
            limit={quota.runsPerMonth}
            percent={quota.runsPercent}
            unlimited={quota.runsPerMonth < 0}
          />

          {!unlimited && quota.tokensPercent >= 80 && (
            <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700">
              <AlertCircle className="mt-0.5 size-3 shrink-0" />
              <span>
                Token 额度已用 {quota.tokensPercent}%。接近上限时请求会被拒绝（402），
                建议在「账单」页面升级套餐。
              </span>
            </div>
          )}
        </CardContent>
      </Card>

      {/* 趋势图 */}
      <Card>
        <CardContent className="p-4">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-medium">每日成本趋势</h2>
            <span className="text-xs text-muted-foreground">近 {days} 天</span>
          </div>

          {isEmpty || usage.series.length === 0 ? (
            <div className="py-8">
              <EmptyState
                icon={<BarChart3 className="size-6" />}
                title="还没有用量数据"
                description="发起一次对话或运行一个 Agent，数据就会出现在这里。"
              />
            </div>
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

      {/* 按模型拆分 */}
      <Card>
        <CardContent className="p-4">
          <div className="mb-3 flex items-center gap-2">
            <TrendingUp className="size-4 text-muted-foreground" />
            <h2 className="text-sm font-medium">按模型拆分</h2>
            <span className="text-xs text-muted-foreground">成本从高到低</span>
          </div>

          {usage.byModel.length === 0 ? (
            <p className="py-4 text-center text-sm text-muted-foreground">暂无模型调用记录。</p>
          ) : (
            <ul className="space-y-2">
              {usage.byModel.map((row) => {
                const maxCost = Math.max(...usage.byModel.map((item) => item.costUsd), 0.000001);
                const width = Math.max(2, (row.costUsd / maxCost) * 100);
                return (
                  <li key={row.model} className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="truncate font-mono">{row.model}</span>
                      <span className="shrink-0 text-muted-foreground">
                        {formatNumber(row.quantity)} tokens · ${row.costUsd.toFixed(4)}
                      </span>
                    </div>
                    <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                      <div
                        className="h-full rounded-full bg-primary/70"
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
    </div>
  );
}

function MetricCard({
  label,
  value,
  highlight,
}: {
  label: string;
  value: string;
  highlight?: boolean;
}) {
  return (
    <div className="rounded-lg border border-border bg-card p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className={cn('mt-1 font-mono text-lg', highlight && 'text-primary')}>{value}</p>
    </div>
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
  // 颜色随百分比变化：正常 / 接近上限 / 已超
  const tone = percent >= 100 ? 'bg-destructive' : percent >= 80 ? 'bg-amber-500' : 'bg-primary';

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-xs">
        <span className="text-muted-foreground">{label}</span>
        <span className="font-mono">
          {formatNumber(used)}
          {unlimited ? ' / 不限' : ` / ${formatNumber(limit)}`}
          {!unlimited && <span className="ml-1 text-muted-foreground">({percent}%)</span>}
        </span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-muted">
        <div
          className={cn('h-full rounded-full transition-all', tone)}
          style={{ width: unlimited ? '0%' : `${Math.min(100, percent)}%` }}
        />
      </div>
    </div>
  );
}

/** 大数字用 K/M 缩写：10000000 比 10,000,000 更难读 */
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
