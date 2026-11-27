'use client';

import { Button, Card, CardContent, cn, Skeleton, useToast } from '@orbit/ui';
import { AlertCircle, ArrowLeft, Building2, FileText, RefreshCw, Users } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import {
  type AdminTenantDetail,
  getTenant,
  PLAN_LABELS,
  setTenantStatus,
  TENANT_STATUS_LABELS,
} from '@/lib/admin-api';
import { toErrorMessage } from '@/lib/api-client';

/**
 * 租户详情。
 *
 * 排障时需要的全部信息集中在一页：
 *   谁在里面（成员）、他们建了什么（项目）、
 *   用了多少（趋势）、欠多少钱（账单）。
 *
 * 不用 Tab 分栏 —— 运维需要"一屏扫完"，翻 Tab 会遗漏信息。
 */
export default function AdminTenantDetailPage() {
  const params = useParams<{ tenantId: string }>();
  const toast = useToast();
  const [tenant, setTenant] = useState<AdminTenantDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      setTenant(await getTenant(params.tenantId));
    } catch (cause) {
      setError(toErrorMessage(cause, '加载租户详情失败'));
    }
  }, [params.tenantId]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleToggle = async (): Promise<void> => {
    if (!tenant) return;
    setBusy(true);
    try {
      const next = tenant.status === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE';
      await setTenantStatus(tenant.id, next, next === 'SUSPENDED' ? '平台管理员操作' : undefined);
      await load();
      toast.toast({ title: next === 'SUSPENDED' ? '已停用' : '已恢复' });
    } catch (cause) {
      toast.toast({ title: '操作失败', description: toErrorMessage(cause), variant: 'error' });
    } finally {
      setBusy(false);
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

  if (!tenant) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }

  const totalTokens = tenant.usageSeries.reduce((sum, p) => sum + p.tokens, 0);
  const totalCost = tenant.usageSeries.reduce((sum, p) => sum + p.costUsd, 0);

  return (
    <div className="space-y-4">
      <Link
        href="/admin/tenants"
        className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-3" />
        返回租户列表
      </Link>

      {/* 头部 */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-lg font-semibold">{tenant.name}</h1>
            <span
              className={cn(
                'rounded px-1.5 py-0.5 text-[10px]',
                tenant.status === 'ACTIVE'
                  ? 'bg-emerald-500/10 text-emerald-600'
                  : 'bg-destructive/10 text-destructive',
              )}
            >
              {TENANT_STATUS_LABELS[tenant.status]}
            </span>
            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
              {PLAN_LABELS[tenant.planTier]}
            </span>
          </div>
          <p className="mt-0.5 font-mono text-xs text-muted-foreground">
            {tenant.slug} · {tenant.id}
          </p>
          <p className="text-xs text-muted-foreground">
            创建于 {formatDate(tenant.createdAt)}
            {tenant.suspendedAt && ` · ${formatDate(tenant.suspendedAt)} 停用`}
          </p>
        </div>
        <Button
          size="sm"
          variant={tenant.status === 'ACTIVE' ? 'outline' : 'default'}
          disabled={busy}
          onClick={() => void handleToggle()}
        >
          {busy ? <RefreshCw className="mr-2 size-4 animate-spin" /> : null}
          {tenant.status === 'ACTIVE' ? '停用租户' : '恢复租户'}
        </Button>
      </div>

      {/* 指标 */}
      <div className="grid gap-3 sm:grid-cols-4">
        <Tile label="成员" value={String(tenant.members.length)} />
        <Tile label="项目" value={String(tenant.projects.length)} />
        <Tile label="近 30 天 tokens" value={formatNumber(totalTokens)} />
        <Tile label="近 30 天成本" value={`$${totalCost.toFixed(2)}`} />
      </div>

      {/* 订阅 */}
      {tenant.subscription && (
        <Card>
          <CardContent className="p-4">
            <h2 className="mb-2 text-sm font-medium">订阅</h2>
            <dl className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
              <Field label="状态" value={tenant.subscription.status} />
              <Field
                label="套餐"
                value={
                  PLAN_LABELS[tenant.subscription.planTier as keyof typeof PLAN_LABELS] ??
                  tenant.subscription.planTier
                }
              />
              <Field label="席位" value={String(tenant.subscription.seats)} />
              <Field
                label="当前周期"
                value={`${formatDate(tenant.subscription.currentPeriodStart)} – ${formatDate(tenant.subscription.currentPeriodEnd)}`}
              />
            </dl>
          </CardContent>
        </Card>
      )}

      {/* 成员 */}
      <Card>
        <CardContent className="p-4">
          <h2 className="mb-2 flex items-center gap-1.5 text-sm font-medium">
            <Users className="size-4 text-muted-foreground" />
            成员（{tenant.members.length}）
          </h2>
          <ul className="divide-y divide-border">
            {tenant.members.map((member) => (
              <li
                key={member.userId}
                className="flex items-center justify-between gap-2 py-1.5 text-xs"
              >
                <div className="min-w-0">
                  <span className="truncate font-medium">{member.name ?? member.email}</span>
                  {member.name && (
                    <span className="ml-1 text-muted-foreground">{member.email}</span>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2 text-muted-foreground">
                  <span>{member.role}</span>
                  <span>
                    {member.lastLoginAt ? `最近登录 ${formatDate(member.lastLoginAt)}` : '从未登录'}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>

      {/* 项目 */}
      <Card>
        <CardContent className="p-4">
          <h2 className="mb-2 flex items-center gap-1.5 text-sm font-medium">
            <Building2 className="size-4 text-muted-foreground" />
            项目（{tenant.projects.length}）
          </h2>
          {tenant.projects.length === 0 ? (
            <p className="py-2 text-xs text-muted-foreground">该租户还没有项目</p>
          ) : (
            <ul className="divide-y divide-border">
              {tenant.projects.map((project) => (
                <li key={project.id} className="flex items-center justify-between py-1.5 text-xs">
                  <span>{project.name}</span>
                  <span className="text-muted-foreground">
                    {project.status} · {formatDate(project.createdAt)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      {/* 账单 */}
      <Card>
        <CardContent className="p-4">
          <h2 className="mb-2 flex items-center gap-1.5 text-sm font-medium">
            <FileText className="size-4 text-muted-foreground" />
            账单（{tenant.invoices.length}）
          </h2>
          {tenant.invoices.length === 0 ? (
            <p className="py-2 text-xs text-muted-foreground">暂无账单</p>
          ) : (
            <ul className="divide-y divide-border">
              {tenant.invoices.map((invoice) => (
                <li
                  key={invoice.id}
                  className="flex items-center justify-between gap-2 py-1.5 text-xs"
                >
                  <span className="font-mono">{invoice.number}</span>
                  <span className="text-muted-foreground">{invoice.status}</span>
                  <span className="font-mono">${invoice.totalUsd.toFixed(2)}</span>
                  <span className="text-muted-foreground">{formatDate(invoice.periodStart)}</span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function Tile({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-border bg-card p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 font-mono text-base">{value}</p>
    </div>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="font-medium">{value}</dd>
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

function formatNumber(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}K`;
  return String(value);
}
