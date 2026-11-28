'use client';

import {
  Button,
  Card,
  CardContent,
  cn,
  EmptyState,
  Input,
  Skeleton,
  Spinner,
  useToast,
} from '@orbit/ui';
import { AlertCircle, Building2, Pause, Play, RefreshCw, Search } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type AdminTenantSummary,
  listTenants,
  PLAN_LABELS,
  type PlanTier,
  setTenantStatus,
  TENANT_STATUS_LABELS,
  type TenantStatus,
} from '@/lib/admin-api';
import { toErrorMessage } from '@/lib/api-client';
import { useLatestRequest } from '@/lib/hooks/use-latest-request';

/**
 * 租户列表。
 *
 * ── 为什么停用/恢复放在列表页而不是详情页 ──
 *
 * 运维处理滥用时是「扫列表 → 发现异常 → 立即停用」的流程。
 * 每次都要点进详情才能操作，多两次跳转。
 * 但停用是危险操作，所以加了二次确认。
 */
export default function AdminTenantsPage() {
  const toast = useToast();
  const latestRequest = useLatestRequest();
  const [data, setData] = useState<{
    items: AdminTenantSummary[];
    total: number;
    summary: { total: number; active: number; suspended: number };
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<TenantStatus | ''>('');
  const [planTier, setPlanTier] = useState<PlanTier | ''>('');
  const [q, setQ] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<AdminTenantSummary | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null);

  /**
   * 游标属于哪一组筛选条件。
   *
   * ⚠️ 必须记住，否则切换筛选后会混入旧数据。
   *
   * 场景：用户在「全部状态」下点「加载更多」，请求还在飞，
   * 此时改成「已停用」——`load()` 会重新拉第一页并把 cursor 换成新的，
   * 但那个在飞的 loadMore 返回后：
   *   1. 把**旧筛选**的结果 append 到新列表
   *   2. 用旧结果的 nextCursor 覆盖新 cursor
   * 结果列表里混着两种筛选条件的数据，翻页也错位。
   *
   * 现在：loadMore 返回时校验筛选条件是否仍一致，不一致就丢弃这次结果。
   */
  const filterKey = JSON.stringify([status, planTier, q.trim()]);
  const filterKeyRef = useRef(filterKey);
  filterKeyRef.current = filterKey;

  const load = useCallback(async (): Promise<void> => {
    setError(null);
    // 搜索/筛选变化会连发多次 load：序号保证只有最新那次能写 state
    try {
      const result = await latestRequest(() =>
        listTenants({
          ...(status ? { status } : {}),
          ...(planTier ? { planTier } : {}),
          ...(q.trim() ? { q: q.trim() } : {}),
          limit: 100,
        }),
      );
      if (!result) return;
      setData({
        items: result.items,
        total: result.total,
        summary: result.summary,
      });
      setCursor(result.nextCursor);
    } catch (cause) {
      setError(toErrorMessage(cause, '加载租户列表失败'));
      setData(null);
      setCursor(null);
    }
  }, [status, planTier, q, latestRequest]);

  /** 追加下一页（游标分页）。租户多了以后，前 100 条之外的就找不到了。 */
  const loadMore = async (): Promise<void> => {
    if (!cursor || loadingMore) return;
    const startedWith = filterKey;
    setLoadingMore(true);
    try {
      const next = await listTenants({
        ...(status ? { status } : {}),
        ...(planTier ? { planTier } : {}),
        ...(q.trim() ? { q: q.trim() } : {}),
        limit: 100,
        cursor,
      });

      // 请求在飞的过程中筛选条件变了：这次结果属于旧条件，丢弃
      if (filterKeyRef.current !== startedWith) return;

      setData((prev) =>
        prev
          ? {
              items: [...prev.items, ...next.items],
              total: next.total,
              summary: next.summary,
            }
          : { items: next.items, total: next.total, summary: next.summary },
      );
      setCursor(next.nextCursor);
    } catch (cause) {
      if (filterKeyRef.current !== startedWith) return;
      toast.toast({ title: '加载失败', description: toErrorMessage(cause), variant: 'error' });
    } finally {
      setLoadingMore(false);
    }
  };

  useEffect(() => {
    void load();
  }, [load]);

  const handleToggle = async (tenant: AdminTenantSummary): Promise<void> => {
    setBusyId(tenant.id);
    try {
      const next = tenant.status === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE';
      await setTenantStatus(tenant.id, next, next === 'SUSPENDED' ? '平台管理员操作' : undefined);
      await load();
      toast.toast({
        title: next === 'SUSPENDED' ? `已停用「${tenant.name}」` : `已恢复「${tenant.name}」`,
      });
    } catch (cause) {
      toast.toast({
        title: '操作失败',
        description: toErrorMessage(cause),
        variant: 'error',
      });
    } finally {
      setBusyId(null);
      setConfirming(null);
    }
  };

  if (error && !data) {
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
      <div>
        <h1 className="text-lg font-semibold">租户</h1>
        <p className="text-sm text-muted-foreground">
          全平台租户。停用后该租户所有请求会被拒绝（数据保留，可恢复）。
        </p>
      </div>

      {/* 全局摘要（不受筛选影响） */}
      {data && (
        <div className="grid gap-3 sm:grid-cols-3">
          <SummaryTile label="总租户" value={data.summary.total} />
          <SummaryTile label="活跃" value={data.summary.active} tone="positive" />
          <SummaryTile label="已停用" value={data.summary.suspended} tone="negative" />
        </div>
      )}

      {/* 筛选 */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={q}
            onChange={(event) => setQ(event.target.value)}
            placeholder="搜索名称或 slug"
            className="w-56 pl-7"
          />
        </div>
        <select
          value={status}
          onChange={(event) => setStatus(event.target.value as TenantStatus | '')}
          className="rounded-md border border-input bg-background px-2 py-1.5 text-sm"
        >
          <option value="">全部状态</option>
          <option value="ACTIVE">正常</option>
          <option value="SUSPENDED">已停用</option>
        </select>
        <select
          value={planTier}
          onChange={(event) => setPlanTier(event.target.value as PlanTier | '')}
          className="rounded-md border border-input bg-background px-2 py-1.5 text-sm"
        >
          <option value="">全部套餐</option>
          {(Object.keys(PLAN_LABELS) as PlanTier[]).map((tier) => (
            <option key={tier} value={tier}>
              {PLAN_LABELS[tier]}
            </option>
          ))}
        </select>
        <Button variant="outline" size="sm" onClick={() => void load()}>
          <RefreshCw className="mr-2 size-4" />
          刷新
        </Button>
      </div>

      {!data ? (
        <div className="space-y-2">
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-20 w-full" />
        </div>
      ) : data.items.length === 0 ? (
        <Card>
          <CardContent className="p-8">
            <EmptyState
              icon={<Building2 className="size-6" />}
              title="没有匹配的租户"
              description="试试放宽筛选条件。"
            />
          </CardContent>
        </Card>
      ) : (
        <ul className="space-y-2">
          {data.items.map((tenant) => (
            <li key={tenant.id}>
              <Card>
                <CardContent className="flex flex-wrap items-center gap-3 p-3">
                  <Link href={`/admin/tenants/${tenant.id}`} className="min-w-0 flex-1 group">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium group-hover:text-primary">
                        {tenant.name}
                      </span>
                      <StatusBadge status={tenant.status} />
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        {PLAN_LABELS[tenant.planTier]}
                      </span>
                    </div>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {tenant.slug}
                      {' · '}
                      {tenant.memberCount} 成员
                      {' · '}
                      {tenant.projectCount} 项目
                      {' · '}
                      本月 {formatNumber(tenant.monthTokens)} tokens / $
                      {tenant.monthCostUsd.toFixed(2)}
                    </p>
                  </Link>

                  <Button
                    size="sm"
                    variant={tenant.status === 'ACTIVE' ? 'outline' : 'default'}
                    disabled={busyId === tenant.id}
                    onClick={() =>
                      tenant.status === 'ACTIVE' ? setConfirming(tenant) : void handleToggle(tenant)
                    }
                  >
                    {busyId === tenant.id ? (
                      <Spinner className="mr-1 size-3" />
                    ) : tenant.status === 'ACTIVE' ? (
                      <Pause className="mr-1 size-3" />
                    ) : (
                      <Play className="mr-1 size-3" />
                    )}
                    {tenant.status === 'ACTIVE' ? '停用' : '恢复'}
                  </Button>
                </CardContent>
              </Card>
            </li>
          ))}
        </ul>
      )}

      {/* 分页：租户超过 100 个时，后面的不能被静默隐藏 */}
      {cursor && (
        <div className="flex justify-center pt-2">
          <Button
            variant="outline"
            size="sm"
            disabled={loadingMore}
            onClick={() => void loadMore()}
          >
            {loadingMore ? <Spinner className="mr-2 size-4" /> : null}
            加载更多
          </Button>
        </div>
      )}

      {/* 停用确认 */}
      {confirming && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <Card className="w-full max-w-sm">
            <CardContent className="space-y-3 p-5">
              <h2 className="text-sm font-semibold">确认停用「{confirming.name}」？</h2>
              <p className="text-xs text-muted-foreground">
                停用后该租户的所有成员将无法访问，API Key 也会被拒绝。 数据会保留，随时可以恢复。
              </p>
              <p className="text-xs text-muted-foreground">
                当前影响：{confirming.memberCount} 个成员 / {confirming.projectCount} 个项目
              </p>
              <div className="flex justify-end gap-2">
                <Button variant="outline" size="sm" onClick={() => setConfirming(null)}>
                  取消
                </Button>
                <Button
                  size="sm"
                  disabled={busyId === confirming.id}
                  onClick={() => void handleToggle(confirming)}
                >
                  {busyId === confirming.id && <Spinner className="mr-1 size-3" />}
                  确认停用
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}

function SummaryTile({
  label,
  value,
  tone,
}: {
  label: string;
  value: number;
  tone?: 'positive' | 'negative';
}) {
  return (
    <div className="rounded-lg border border-border bg-card p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p
        className={cn(
          'mt-1 font-mono text-lg',
          tone === 'positive' && 'text-emerald-600',
          tone === 'negative' && 'text-destructive',
        )}
      >
        {value}
      </p>
    </div>
  );
}

function StatusBadge({ status }: { status: TenantStatus }) {
  return (
    <span
      className={cn(
        'shrink-0 rounded px-1.5 py-0.5 text-[10px]',
        status === 'ACTIVE'
          ? 'bg-emerald-500/10 text-emerald-600'
          : status === 'SUSPENDED'
            ? 'bg-destructive/10 text-destructive'
            : 'bg-muted text-muted-foreground',
      )}
    >
      {TENANT_STATUS_LABELS[status]}
    </span>
  );
}

function formatNumber(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}K`;
  return String(value);
}
