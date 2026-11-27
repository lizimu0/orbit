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
import {
  AlertCircle,
  AlertTriangle,
  ChevronRight,
  Download,
  Filter,
  RefreshCw,
  ScrollText,
  ShieldAlert,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { toErrorMessage } from '@/lib/api-client';
import {
  AUDIT_ACTIONS_FOR_FILTER,
  type AuditEntry,
  actionLabel,
  actionRisk,
  exportAuditLogs,
  listAuditLogs,
  RESOURCE_TYPE_LABELS,
} from '@/lib/audit-api';

/**
 * 审计日志页面。
 *
 * ── 设计要点 ──
 *
 * 1. **高危操作视觉突出**
 *    合规人员打开这个页面的首要目的是「有没有异常」。把「吊销密钥」
 *    「修改角色」「移除成员」做成显眼的标记，比一视同仁的列表有用得多。
 *
 * 2. **详情折叠**
 *    列表要能一屏看到多条。before/after 这类细节放在展开里。
 *
 * 3. **导出是主要出口**
 *    审计的实际消费方是合规团队与 Excel，所以导出按钮放在显眼位置，
 *    并且**导出遵循当前筛选条件**（用户筛出「最近 7 天的失败登录」后
 *    点导出，期望的正是这个子集）。
 */
export default function AuditPage() {
  const toast = useToast();
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [showFilters, setShowFilters] = useState(false);

  // 筛选条件
  const [action, setAction] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');

  const load = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      const result = await listAuditLogs({
        ...(action ? { action } : {}),
        // 日期选择器给的是 YYYY-MM-DD，需要转成 ISO datetime
        ...(from ? { from: new Date(`${from}T00:00:00`).toISOString() } : {}),
        ...(to ? { to: new Date(`${to}T23:59:59`).toISOString() } : {}),
        limit: 100,
      });
      setEntries(result.items);
      setTotal(result.total);
    } catch (cause) {
      setError(toErrorMessage(cause, '加载审计日志失败'));
      setEntries([]);
    }
  }, [action, from, to]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleExport = async (): Promise<void> => {
    setExporting(true);
    try {
      await exportAuditLogs({
        ...(action ? { action } : {}),
        ...(from ? { from: new Date(`${from}T00:00:00`).toISOString() } : {}),
        ...(to ? { to: new Date(`${to}T23:59:59`).toISOString() } : {}),
      });
      toast.toast({ title: '导出已开始下载' });
    } catch (cause) {
      toast.toast({
        title: '导出失败',
        description: cause instanceof Error ? cause.message : String(cause),
        variant: 'error',
      });
    } finally {
      setExporting(false);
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
          <h1 className="text-lg font-semibold">审计日志</h1>
          <p className="text-sm text-muted-foreground">
            安全相关操作的完整记录。日志为追加写入，不可修改或删除。
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={() => setShowFilters((prev) => !prev)}>
            <Filter className="mr-2 size-4" />
            筛选
          </Button>
          <Button variant="outline" size="sm" onClick={() => void load()}>
            <RefreshCw className="mr-2 size-4" />
            刷新
          </Button>
          <Button size="sm" disabled={exporting} onClick={() => void handleExport()}>
            {exporting ? <Spinner className="mr-2 size-4" /> : <Download className="mr-2 size-4" />}
            导出 CSV
          </Button>
        </div>
      </div>

      {/* 筛选面板 */}
      {showFilters && (
        <Card>
          <CardContent className="grid gap-3 p-4 sm:grid-cols-3">
            <div className="space-y-1">
              <label htmlFor="audit-action" className="text-xs text-muted-foreground">
                操作类型
              </label>
              <select
                id="audit-action"
                value={action}
                onChange={(event) => setAction(event.target.value)}
                className="w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm"
              >
                <option value="">全部</option>
                {AUDIT_ACTIONS_FOR_FILTER.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <label htmlFor="audit-from" className="text-xs text-muted-foreground">
                起始日期
              </label>
              <Input
                id="audit-from"
                type="date"
                value={from}
                onChange={(event) => setFrom(event.target.value)}
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="audit-to" className="text-xs text-muted-foreground">
                结束日期
              </label>
              <Input
                id="audit-to"
                type="date"
                value={to}
                onChange={(event) => setTo(event.target.value)}
              />
            </div>

            {(action || from || to) && (
              <div className="sm:col-span-3">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setAction('');
                    setFrom('');
                    setTo('');
                  }}
                >
                  清除筛选
                </Button>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* 统计 */}
      <p className="text-xs text-muted-foreground">
        共 {total} 条记录
        {entries !== null && entries.length < total && `，显示最近 ${entries.length} 条`}
      </p>

      {/* 列表 */}
      {entries === null ? (
        <div className="space-y-2">
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : entries.length === 0 ? (
        <Card>
          <CardContent className="p-8">
            <EmptyState
              icon={<ScrollText className="size-6" />}
              title="没有匹配的审计记录"
              description={
                action || from || to
                  ? '试试放宽筛选条件。'
                  : '执行登录、创建密钥、修改成员等操作后，记录会出现在这里。'
              }
            />
          </CardContent>
        </Card>
      ) : (
        <ul className="divide-y divide-border rounded-lg border border-border bg-card">
          {entries.map((entry) => (
            <AuditRow key={entry.id} entry={entry} />
          ))}
        </ul>
      )}
    </div>
  );
}

function AuditRow({ entry }: { entry: AuditEntry }) {
  const [expanded, setExpanded] = useState(false);
  const risk = actionRisk(entry.action);
  const hasDetail = entry.before !== null || entry.after !== null;

  return (
    <li>
      <button
        type="button"
        onClick={() => hasDetail && setExpanded((prev) => !prev)}
        className={cn(
          'flex w-full items-start gap-3 px-4 py-3 text-left transition-colors',
          hasDetail && 'hover:bg-muted/50',
          !hasDetail && 'cursor-default',
        )}
      >
        <RiskIcon risk={risk} />

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">{actionLabel(entry.action)}</span>
            {risk === 'high' && (
              <span className="rounded bg-destructive/10 px-1.5 py-0.5 text-[10px] text-destructive">
                高危
              </span>
            )}
            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
              {RESOURCE_TYPE_LABELS[entry.resourceType] ?? entry.resourceType}
            </span>
          </div>

          <p className="mt-0.5 text-xs text-muted-foreground">
            {entry.actorName ?? entry.actorEmail ?? entry.actorType}
            {entry.actorEmail && entry.actorName && ` (${entry.actorEmail})`}
            {' · '}
            {formatDateTime(entry.createdAt)}
            {entry.ip && ` · ${entry.ip}`}
          </p>

          {expanded && hasDetail && (
            <div className="mt-2 space-y-1.5">
              {entry.before !== null && <DetailBlock label="变更前" value={entry.before} />}
              {entry.after !== null && <DetailBlock label="变更后" value={entry.after} />}
              {entry.userAgent && (
                <p className="break-all text-[10px] text-muted-foreground">UA: {entry.userAgent}</p>
              )}
              <p className="font-mono text-[10px] text-muted-foreground">ID: {entry.id}</p>
            </div>
          )}
        </div>

        {hasDetail && (
          <ChevronRight
            className={cn(
              'mt-1 size-4 shrink-0 text-muted-foreground transition-transform',
              expanded && 'rotate-90',
            )}
          />
        )}
      </button>
    </li>
  );
}

function DetailBlock({ label, value }: { label: string; value: unknown }) {
  return (
    <div>
      <p className="text-[10px] font-medium text-muted-foreground">{label}</p>
      <pre className="mt-0.5 max-h-32 overflow-auto rounded bg-muted/50 p-2 text-[10px] leading-relaxed">
        {safeStringify(value)}
      </pre>
    </div>
  );
}

function RiskIcon({ risk }: { risk: 'low' | 'medium' | 'high' }) {
  if (risk === 'high') {
    return <ShieldAlert className="mt-0.5 size-4 shrink-0 text-destructive" />;
  }
  if (risk === 'medium') {
    return <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600" />;
  }
  return <ScrollText className="mt-0.5 size-4 shrink-0 text-muted-foreground" />;
}

function formatDateTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return iso;
  }
}

/** 安全序列化：审计的 before/after 是 JSONB，可能是任意结构 */
function safeStringify(value: unknown): string {
  try {
    const json = JSON.stringify(value, null, 2);
    if (json === undefined) return String(value);
    return json.length > 2000 ? `${json.slice(0, 2000)}\n…（已截断）` : json;
  } catch {
    return String(value);
  }
}
