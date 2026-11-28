'use client';

import { Button, Card, CardContent, EmptyState, Skeleton, Spinner, useToast } from '@orbit/ui';
import { AlertCircle, RefreshCw, ScrollText, ShieldAlert } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { type AdminAuditEntry, listAdminAudit } from '@/lib/admin-api';
import { toErrorMessage } from '@/lib/api-client';
import { useLatestRequest } from '@/lib/hooks/use-latest-request';

/**
 * 平台审计。
 *
 * 与租户内审计的区别：**跨所有租户**，且可以只看平台级操作。
 *
 * 平台级操作（`platform.` 前缀）包括：
 *   - 停用/恢复租户
 *   - 授予/撤销平台管理员
 *   - 修改套餐
 *
 * 这些操作绕过了 RLS，所以审计是唯一的追责依据。
 */
export default function AdminAuditPage() {
  const toast = useToast();
  const latestRequest = useLatestRequest();
  const [data, setData] = useState<{ items: AdminAuditEntry[]; total: number } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [platformOnly, setPlatformOnly] = useState(true);

  /**
   * 游标属于哪一组筛选条件。
   *
   * 切换「只看平台操作」时若有 loadMore 在飞，它返回后会把旧条件的结果
   * append 到新列表、并用旧 nextCursor 覆盖新游标。
   */
  const filterKey = JSON.stringify([platformOnly]);
  const filterKeyRef = useRef(filterKey);
  filterKeyRef.current = filterKey;

  const load = useCallback(async (): Promise<void> => {
    setError(null);
    // 切换筛选会连发多次 load：序号保证只有最新那次能写 state
    try {
      const result = await latestRequest(() => listAdminAudit({ platformOnly, limit: 100 }));
      if (!result) return;
      setData(result);
      setCursor(result.nextCursor);
    } catch (cause) {
      setError(toErrorMessage(cause, '加载审计日志失败'));
      setData(null);
    }
  }, [platformOnly, latestRequest]);

  useEffect(() => {
    void load();
  }, [load]);

  /** 追加下一页（游标分页，不重载已有数据） */
  const loadMore = async (): Promise<void> => {
    if (!cursor || loadingMore) return;
    // 记住发起时的筛选条件：返回时若已变化，说明这次结果属于旧条件，丢弃
    const startedWith = filterKey;
    setLoadingMore(true);
    try {
      const next = await listAdminAudit({ platformOnly, limit: 100, cursor });
      if (filterKeyRef.current !== startedWith) return;
      setData((prev) =>
        prev ? { items: [...prev.items, ...next.items], total: next.total } : next,
      );
      setCursor(next.nextCursor);
    } catch (cause) {
      if (filterKeyRef.current !== startedWith) return;
      toast.toast({ title: '加载失败', description: toErrorMessage(cause), variant: 'error' });
    } finally {
      setLoadingMore(false);
    }
  };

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

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-lg font-semibold">平台审计</h1>
          <p className="text-sm text-muted-foreground">
            跨租户的审计记录。平台级操作绕过 RLS，审计是唯一的追责依据。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <label className="flex cursor-pointer items-center gap-1.5 text-xs">
            <input
              type="checkbox"
              checked={platformOnly}
              onChange={(event) => setPlatformOnly(event.target.checked)}
              className="size-3.5"
            />
            只看平台操作
          </label>
          <Button variant="outline" size="sm" onClick={() => void load()}>
            <RefreshCw className="mr-2 size-4" />
            刷新
          </Button>
        </div>
      </div>

      {!data ? (
        <div className="space-y-2">
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : data.items.length === 0 ? (
        <Card>
          <CardContent className="p-8">
            <EmptyState
              icon={<ScrollText className="size-6" />}
              title={platformOnly ? '暂无平台级操作记录' : '暂无审计记录'}
              description={
                platformOnly
                  ? '停用租户、授予管理员、修改套餐等操作会记录在这里。'
                  : '租户内的登录、密钥变更等操作也会汇总到这里。'
              }
            />
          </CardContent>
        </Card>
      ) : (
        <>
          <p className="text-xs text-muted-foreground">
            共 {data.total} 条
            {data.items.length < data.total && `，显示最近 ${data.items.length} 条`}
          </p>
          <ul className="divide-y divide-border rounded-lg border border-border bg-card">
            {data.items.map((entry) => {
              const isPlatformAction = entry.action.startsWith('platform.');
              return (
                <li key={entry.id} className="flex items-start gap-3 px-4 py-3">
                  {isPlatformAction ? (
                    <ShieldAlert className="mt-0.5 size-4 shrink-0 text-destructive" />
                  ) : (
                    <ScrollText className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs">{entry.action}</span>
                      {isPlatformAction && (
                        <span className="rounded bg-destructive/10 px-1.5 py-0.5 text-[10px] text-destructive">
                          平台操作
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {entry.tenantName ?? entry.tenantId}
                      {' · '}
                      {entry.actorEmail ?? entry.actorType}
                      {' · '}
                      {formatDateTime(entry.createdAt)}
                      {entry.ip && ` · ${entry.ip}`}
                    </p>
                    <p className="mt-0.5 font-mono text-[10px] text-muted-foreground">
                      {entry.resourceType}
                      {entry.resourceId && ` / ${entry.resourceId}`}
                    </p>
                  </div>
                </li>
              );
            })}
          </ul>

          {/* 分页：管理端审计可能上万条，只显示前 100 会让排查漏掉更早的记录 */}
          {cursor && (
            <div className="flex justify-center pt-3">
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
        </>
      )}
    </div>
  );
}

function formatDateTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return iso;
  }
}
