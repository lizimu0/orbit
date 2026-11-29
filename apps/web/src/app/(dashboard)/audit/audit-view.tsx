'use client';

import {
  Badge,
  Button,
  Card,
  CardContent,
  cn,
  EmptyState,
  Input,
  Label,
  Select,
  Skeleton,
  Spinner,
  useToast,
} from '@orbit/ui';
import {
  AlertTriangle,
  ChevronRight,
  Download,
  Filter,
  RefreshCw,
  ScrollText,
  ShieldAlert,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { ErrorState } from '@/components/error-state';
import { PageHeader } from '@/components/page-header';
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
import { useLatestRequest } from '@/lib/hooks/use-latest-request';

export function AuditView() {
  const toast = useToast();
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [showFilters, setShowFilters] = useState(false);

  const [action, setAction] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');

  const latestRequest = useLatestRequest();

  const activeFilterCount = [action, from, to].filter(Boolean).length;

  const load = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      /**
       * 三个筛选器（动作/起止日期）变化都会重发请求。
       * 连续调整时，慢的旧响应可能覆盖新结果 ——
       * 用户看到的列表与当前筛选条件不符，且没有错误提示。
       *
       * 用序号守卫丢弃过时响应（与三个管理端页面同一方案）。
       */
      const result = await latestRequest(() =>
        listAuditLogs({
          ...(action ? { action } : {}),
          ...(from ? { from: new Date(`${from}T00:00:00`).toISOString() } : {}),
          ...(to ? { to: new Date(`${to}T23:59:59`).toISOString() } : {}),
          limit: 100,
        }),
      );
      // null = 结果已过时，丢弃
      if (!result) return;
      setEntries(result.items);
      setTotal(result.total);
    } catch (cause) {
      setError(toErrorMessage(cause, '加载审计日志失败'));
      setEntries([]);
    }
  }, [action, from, to, latestRequest]);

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
      toast.toast({ variant: 'success', title: 'CSV 导出已开始下载' });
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

  return (
    <div className="editorial-enter space-y-6">
      <PageHeader
        eyebrow="Audit Trail"
        title="审计日志"
        description="安全敏感与组织变更操作按追加模式永久记录，支持按操作与日期区间筛选及 CSV 导出。"
        badge={
          entries && !error ? (
            <Badge variant="secondary" className="font-mono tabular-nums">
              共 {total} 条
            </Badge>
          ) : null
        }
        actions={
          <>
            <Button
              variant={showFilters || activeFilterCount > 0 ? 'secondary' : 'outline'}
              size="sm"
              onClick={() => setShowFilters((prev) => !prev)}
            >
              <Filter className="size-3.5" aria-hidden="true" />
              筛选{activeFilterCount > 0 ? ` (${activeFilterCount})` : ''}
            </Button>
            <Button variant="outline" size="sm" onClick={() => void load()}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              刷新
            </Button>
            <Button size="sm" disabled={exporting} onClick={() => void handleExport()}>
              {exporting ? (
                <Spinner size="sm" />
              ) : (
                <Download className="size-3.5" aria-hidden="true" />
              )}
              导出 CSV
            </Button>
          </>
        }
      />

      {showFilters ? (
        <Card className="bg-surface/60">
          <CardContent className="grid gap-4 p-5 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor="audit-action" className="text-xs">
                操作类型
              </Label>
              <Select
                id="audit-action"
                value={action}
                onChange={(event) => setAction(event.target.value)}
              >
                <option value="">全部操作</option>
                {AUDIT_ACTIONS_FOR_FILTER.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="audit-from" className="text-xs">
                起始日期
              </Label>
              <Input
                id="audit-from"
                type="date"
                value={from}
                onChange={(event) => setFrom(event.target.value)}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="audit-to" className="text-xs">
                结束日期
              </Label>
              <Input
                id="audit-to"
                type="date"
                value={to}
                onChange={(event) => setTo(event.target.value)}
              />
            </div>

            {activeFilterCount > 0 ? (
              <div className="sm:col-span-3 flex justify-end">
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => {
                    setAction('');
                    setFrom('');
                    setTo('');
                  }}
                >
                  清除全部筛选
                </Button>
              </div>
            ) : null}
          </CardContent>
        </Card>
      ) : null}

      {error ? (
        <ErrorState
          variant="card"
          title="加载审计日志失败"
          message={error}
          onRetry={() => void load()}
        />
      ) : entries === null ? (
        <div className="space-y-2.5">
          <Skeleton className="h-16 w-full rounded-card" />
          <Skeleton className="h-16 w-full rounded-card" />
          <Skeleton className="h-16 w-full rounded-card" />
        </div>
      ) : entries.length === 0 ? (
        <Card className="border-dashed bg-surface/35 shadow-none">
          <EmptyState
            className="py-16"
            icon={<ScrollText className="size-5" aria-hidden="true" />}
            title="没有匹配的审计记录"
            description={
              activeFilterCount > 0
                ? '试试放宽操作类型或日期范围条件。'
                : '登录、密钥创建、角色变更与出账等事件发生后会出现在这里。'
            }
          />
        </Card>
      ) : (
        <div className="space-y-2">
          {entries.length < total ? (
            <p className="text-xs text-muted-foreground">
              当前展示最近 {entries.length} 条（共 {total} 条，如需全量记录请使用导出 CSV）。
            </p>
          ) : null}
          <Card className="overflow-hidden">
            <ul className="divide-y divide-border">
              {entries.map((entry) => (
                <AuditRow key={entry.id} entry={entry} />
              ))}
            </ul>
          </Card>
        </div>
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
          'flex w-full items-start gap-3.5 px-4 py-3.5 text-left transition-colors sm:px-5',
          hasDetail ? 'hover:bg-surface/60' : 'cursor-default',
        )}
      >
        <RiskIcon risk={risk} />

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-foreground">{actionLabel(entry.action)}</span>
            {risk === 'high' ? <Badge variant="destructive">高危操作</Badge> : null}
            {risk === 'medium' ? <Badge variant="warning">敏感变更</Badge> : null}
            <Badge variant="outline">
              {RESOURCE_TYPE_LABELS[entry.resourceType] ?? entry.resourceType}
            </Badge>
          </div>

          <p className="mt-1 text-xs text-muted-foreground">
            <span>{entry.actorName ?? entry.actorEmail ?? entry.actorType}</span>
            {entry.actorEmail && entry.actorName ? ` (${entry.actorEmail})` : ''}
            <span> · {formatDateTime(entry.createdAt)}</span>
            {entry.ip ? <span className="font-mono"> · {entry.ip}</span> : null}
          </p>

          {expanded && hasDetail ? (
            <div className="mt-3 space-y-2.5">
              <div className="grid gap-2.5 sm:grid-cols-2">
                {entry.before !== null ? <DetailBlock label="变更前" value={entry.before} /> : null}
                {entry.after !== null ? <DetailBlock label="变更后" value={entry.after} /> : null}
              </div>
              <div className="space-y-0.5 text-[11px] text-muted-foreground">
                <p className="font-mono">ID: {entry.id}</p>
                {entry.userAgent ? <p className="break-all">UA: {entry.userAgent}</p> : null}
              </div>
            </div>
          ) : null}
        </div>

        {hasDetail ? (
          <ChevronRight
            className={cn(
              'mt-1 size-4 shrink-0 text-muted-foreground transition-transform',
              expanded && 'rotate-90',
            )}
            aria-hidden="true"
          />
        ) : null}
      </button>
    </li>
  );
}

function DetailBlock({ label, value }: { label: string; value: unknown }) {
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-surface/65">
      <div className="border-b border-border/80 bg-muted/50 px-3 py-1.5 text-[11px] font-medium text-muted-foreground">
        {label}
      </div>
      <pre className="soft-scrollbar max-h-40 overflow-auto p-3 font-mono text-[11px] leading-relaxed text-foreground">
        {safeStringify(value)}
      </pre>
    </div>
  );
}

function RiskIcon({ risk }: { risk: 'low' | 'medium' | 'high' }) {
  if (risk === 'high') {
    return (
      <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg bg-destructive-soft text-destructive">
        <ShieldAlert className="size-4" aria-hidden="true" />
      </span>
    );
  }
  if (risk === 'medium') {
    return (
      <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg bg-warning-soft text-warning">
        <AlertTriangle className="size-4" aria-hidden="true" />
      </span>
    );
  }
  return (
    <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg bg-surface text-muted-foreground">
      <ScrollText className="size-4" aria-hidden="true" />
    </span>
  );
}

function formatDateTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return iso;
  }
}

function safeStringify(value: unknown): string {
  try {
    const json = JSON.stringify(value, null, 2);
    if (json === undefined) return String(value);
    return json.length > 2000 ? `${json.slice(0, 2000)}\n…（已截断）` : json;
  } catch {
    return String(value);
  }
}
