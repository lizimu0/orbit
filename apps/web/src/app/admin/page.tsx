'use client';

import { Button, Card, CardContent, cn, Skeleton } from '@orbit/ui';
import {
  AlertCircle,
  ArrowUpRight,
  Building2,
  DollarSign,
  RefreshCw,
  TrendingUp,
  Users,
  Zap,
} from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { MiniBarChart } from '@/components/charts/mini-bar-chart';
import { getPlatformStats, type PlatformStats } from '@/lib/admin-api';
import { toErrorMessage } from '@/lib/api-client';
import { useLatestRequest } from '@/lib/hooks/use-latest-request';

/**
 * 平台概览。
 *
 * 设计取舍：**只放老板/运维真正会看的数字**。
 * 不放"总 API 调用次数"这种看起来很唬人但没人据此决策的指标。
 *
 * 四个核心问题：
 *   1. 有多少客户？（租户数、活跃/停用）
 *   2. 赚了多少？（已收、应收）
 *   3. 花了多少？（模型成本、毛利率）
 *   4. 谁在烧钱？（Top 租户）
 */
export default function AdminOverviewPage() {
  const [stats, setStats] = useState<PlatformStats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [days, setDays] = useState(30);
  /**
   * 时间范围切换（7/30/90 天）会重发请求。
   * 快速切换时慢的旧响应可能覆盖新结果 —— 看板显示的区间与所选不符。
   * 用序号守卫丢弃过时响应。
   */
  const latestRequest = useLatestRequest();

  const load = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      const result = await latestRequest(() => getPlatformStats(days));
      if (!result) return;
      setStats(result);
    } catch (cause) {
      setError(toErrorMessage(cause, '加载平台统计失败'));
    }
  }, [days, latestRequest]);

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

  if (!stats) {
    return (
      <div className="space-y-3">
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

  const marginPositive = stats.cost.grossMarginUsd >= 0;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-lg font-semibold">平台概览</h1>
          <p className="text-sm text-muted-foreground">全平台运营数据，数据来自所有租户的汇总。</p>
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

      {/* 核心指标 */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <MetricCard
          icon={Building2}
          label="租户"
          value={String(stats.tenants.total)}
          sub={`活跃 ${stats.tenants.active} · 停用 ${stats.tenants.suspended}`}
        />
        <MetricCard
          icon={Users}
          label="用户"
          value={String(stats.users.total)}
          sub={`平台管理员 ${stats.users.platformAdmins} 人`}
        />
        <MetricCard
          icon={DollarSign}
          label="已收收入"
          value={`$${stats.revenue.paidUsd.toFixed(2)}`}
          sub={`应收未收 $${stats.revenue.outstandingUsd.toFixed(2)}`}
        />
        <MetricCard
          icon={TrendingUp}
          label="毛利"
          value={`$${stats.cost.grossMarginUsd.toFixed(2)}`}
          sub={`毛利率 ${stats.cost.grossMarginPercent}% · 成本 $${stats.cost.modelCostUsd.toFixed(2)}`}
          tone={marginPositive ? 'positive' : 'negative'}
        />
      </div>

      {/* 用量 */}
      <div className="grid gap-3 sm:grid-cols-3">
        <MetricCard
          icon={Zap}
          label="期间 Tokens"
          value={formatNumber(stats.usage.tokens)}
          sub={`${stats.tenants.newInPeriod} 个新租户`}
        />
        <MetricCard
          icon={RefreshCw}
          label="期间运行次数"
          value={formatNumber(stats.usage.runs)}
          sub={`平均每租户 ${stats.tenants.total > 0 ? Math.round(stats.usage.runs / stats.tenants.total) : 0} 次`}
        />
        <MetricCard
          icon={ArrowUpRight}
          label="单租户月均成本"
          value={`$${stats.tenants.total > 0 ? (stats.cost.modelCostUsd / stats.tenants.total).toFixed(2) : '0.00'}`}
          sub="模型成本 / 租户数"
        />
      </div>

      {/* 成本趋势 */}
      <Card>
        <CardContent className="p-4">
          <h2 className="mb-3 text-sm font-medium">每日模型成本</h2>
          {stats.series.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">暂无用量数据</p>
          ) : (
            <MiniBarChart
              data={stats.series.map((point) => ({ label: point.day, value: point.costUsd }))}
              formatValue={(value) => `$${value.toFixed(4)}`}
            />
          )}
        </CardContent>
      </Card>

      {/* Top 租户 */}
      <Card>
        <CardContent className="p-4">
          <h2 className="mb-3 text-sm font-medium">成本最高的租户</h2>
          {stats.topTenantsByCost.length === 0 ? (
            <p className="py-4 text-center text-sm text-muted-foreground">暂无数据</p>
          ) : (
            <ul className="space-y-2">
              {stats.topTenantsByCost.map((tenant) => {
                const maxCost = Math.max(...stats.topTenantsByCost.map((t) => t.costUsd), 0.000001);
                const width = Math.max(2, (tenant.costUsd / maxCost) * 100);
                return (
                  <li key={tenant.tenantId} className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <Link
                        href={`/admin/tenants/${tenant.tenantId}`}
                        className="truncate hover:text-primary hover:underline"
                      >
                        {tenant.name}
                      </Link>
                      <span className="shrink-0 font-mono text-muted-foreground">
                        ${tenant.costUsd.toFixed(4)}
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
  icon: Icon,
  label,
  value,
  sub,
  tone,
}: {
  icon: typeof Building2;
  label: string;
  value: string;
  sub?: string;
  tone?: 'positive' | 'negative';
}) {
  return (
    <div className="rounded-lg border border-border bg-card p-3">
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Icon className="size-3.5" />
        {label}
      </div>
      <p
        className={cn(
          'mt-1 font-mono text-lg',
          tone === 'positive' && 'text-emerald-600',
          tone === 'negative' && 'text-destructive',
        )}
      >
        {value}
      </p>
      {sub && <p className="mt-0.5 text-[11px] text-muted-foreground">{sub}</p>}
    </div>
  );
}

function formatNumber(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}K`;
  return String(value);
}
