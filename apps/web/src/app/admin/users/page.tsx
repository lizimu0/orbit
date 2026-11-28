'use client';

import {
  Button,
  Card,
  CardContent,
  EmptyState,
  Input,
  Skeleton,
  Spinner,
  useToast,
} from '@orbit/ui';
import { AlertCircle, RefreshCw, Search, Shield, ShieldOff, User } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { type AdminUserSummary, listUsers, setPlatformAdmin } from '@/lib/admin-api';
import { toErrorMessage } from '@/lib/api-client';
import { useLatestRequest } from '@/lib/hooks/use-latest-request';

/**
 * 用户管理。
 *
 * 核心功能是**授予/撤销平台管理员**。这是全平台最高权限，
 * 所以：
 *   - 不能改自己（防误操作锁死）
 *   - 授予前二次确认
 *   - 后端全部记审计
 */
export default function AdminUsersPage() {
  const toast = useToast();
  const latestRequest = useLatestRequest();
  const [data, setData] = useState<{ items: AdminUserSummary[]; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [adminsOnly, setAdminsOnly] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<AdminUserSummary | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null);

  /**
   * 游标属于哪一组筛选条件。
   *
   * 切换筛选时若有 loadMore 在飞，它返回后会把旧条件的结果 append 到新列表、
   * 并用旧 nextCursor 覆盖新游标 —— 列表混着两种条件的数据，翻页也错位。
   */
  const filterKey = JSON.stringify([q.trim(), adminsOnly]);
  const filterKeyRef = useRef(filterKey);
  filterKeyRef.current = filterKey;

  const load = useCallback(async (): Promise<void> => {
    setError(null);
    // 逐字输入会连发多次 load：用序号保证只有最新那次能写 state
    try {
      const result = await latestRequest(() =>
        listUsers({
          ...(q.trim() ? { q: q.trim() } : {}),
          ...(adminsOnly ? { platformAdminsOnly: true } : {}),
          limit: 100,
        }),
      );
      // null = 期间有更新的请求，丢弃本次结果
      if (!result) return;
      setData({ items: result.items, total: result.total });
      setCursor(result.nextCursor);
    } catch (cause) {
      setError(toErrorMessage(cause, '加载用户列表失败'));
      setData(null);
    }
  }, [q, adminsOnly, latestRequest]);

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
      const next = await listUsers({
        ...(q.trim() ? { q: q.trim() } : {}),
        ...(adminsOnly ? { platformAdminsOnly: true } : {}),
        limit: 100,
        cursor,
      });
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

  const handleToggle = async (user: AdminUserSummary): Promise<void> => {
    setBusyId(user.id);
    try {
      await setPlatformAdmin(user.id, !user.isPlatformAdmin);
      await load();
      toast.toast({
        title: user.isPlatformAdmin
          ? `已撤销 ${user.email} 的管理员权限`
          : `已授予 ${user.email} 管理员权限`,
      });
    } catch (cause) {
      toast.toast({ title: '操作失败', description: toErrorMessage(cause), variant: 'error' });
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
        <h1 className="text-lg font-semibold">用户</h1>
        <p className="text-sm text-muted-foreground">
          全平台用户。平台管理员可以访问本管理端并跨租户操作。
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={q}
            onChange={(event) => setQ(event.target.value)}
            placeholder="搜索邮箱或姓名"
            className="w-56 pl-7"
          />
        </div>
        <label className="flex cursor-pointer items-center gap-1.5 text-xs">
          <input
            type="checkbox"
            checked={adminsOnly}
            onChange={(event) => setAdminsOnly(event.target.checked)}
            className="size-3.5"
          />
          只看管理员
        </label>
        <Button variant="outline" size="sm" onClick={() => void load()}>
          <RefreshCw className="mr-2 size-4" />
          刷新
        </Button>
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
              icon={<User className="size-6" />}
              title="没有匹配的用户"
              description="试试放宽筛选条件。"
            />
          </CardContent>
        </Card>
      ) : (
        <ul className="space-y-2">
          {data.items.map((user) => (
            <li key={user.id}>
              <Card>
                <CardContent className="flex flex-wrap items-center gap-3 p-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">
                        {user.name ?? user.email}
                      </span>
                      {user.isPlatformAdmin && (
                        <span className="inline-flex items-center gap-0.5 rounded bg-destructive/10 px-1.5 py-0.5 text-[10px] text-destructive">
                          <Shield className="size-3" />
                          平台管理员
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {user.name ? `${user.email} · ` : ''}
                      {user.tenantCount} 个租户
                      {' · '}
                      {user.lastLoginAt ? `最近登录 ${formatDate(user.lastLoginAt)}` : '从未登录'}
                    </p>
                  </div>

                  <Button
                    size="sm"
                    variant={user.isPlatformAdmin ? 'outline' : 'default'}
                    disabled={busyId === user.id}
                    onClick={() =>
                      user.isPlatformAdmin ? setConfirming(user) : void handleToggle(user)
                    }
                  >
                    {busyId === user.id ? (
                      <Spinner className="mr-1 size-3" />
                    ) : user.isPlatformAdmin ? (
                      <ShieldOff className="mr-1 size-3" />
                    ) : (
                      <Shield className="mr-1 size-3" />
                    )}
                    {user.isPlatformAdmin ? '撤销管理员' : '设为管理员'}
                  </Button>
                </CardContent>
              </Card>
            </li>
          ))}
        </ul>
      )}

      {/* 分页：用户多时只显示前 100 条会让管理员找不到目标账号 */}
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

      {/* 撤销确认 */}
      {confirming && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <Card className="w-full max-w-sm">
            <CardContent className="space-y-3 p-5">
              <h2 className="text-sm font-semibold">确认撤销管理员权限？</h2>
              <p className="text-xs text-muted-foreground">
                {confirming.email} 将立即失去平台管理端的访问权限。
                如果这是唯一的管理员，你将无法再进入管理端。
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
                  确认撤销
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString('zh-CN');
  } catch {
    return iso;
  }
}
