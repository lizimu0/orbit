'use client';

import { Button, Card, CardContent, Input, Skeleton, Spinner, useToast } from '@orbit/ui';
import { AlertCircle, Check, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { type AdminPlan, listPlans, PLAN_LABELS, updatePlan } from '@/lib/admin-api';
import { toErrorMessage } from '@/lib/api-client';

/**
 * 套餐与价格配置。
 *
 * 只允许改「展示名 / 价格 / 限额 / 是否公开」——
 * tier 本身（FREE/PRO/TEAM/ENTERPRISE）是枚举，改了会破坏所有引用。
 *
 * 限额以 JSON 编辑。虽然不如表单友好，但：
 *   - 限额字段结构因套餐而异（企业版可能有自定义项）
 *   - 强行表单化会限制扩展性
 *   - 显示当前值 + 校验 JSON 合法性即可
 */
export default function AdminPlansPage() {
  const toast = useToast();
  const [plans, setPlans] = useState<AdminPlan[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ name: string; monthlyUsd: string; limits: string }>({
    name: '',
    monthlyUsd: '',
    limits: '{}',
  });
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      setPlans(await listPlans());
    } catch (cause) {
      setError(toErrorMessage(cause, '加载套餐失败'));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const startEdit = (plan: AdminPlan): void => {
    setEditing(plan.tier);
    setDraft({
      name: plan.name,
      monthlyUsd: plan.monthlyUsd === null ? '' : String(plan.monthlyUsd),
      limits: JSON.stringify(plan.limits, null, 2),
    });
  };

  const save = async (tier: AdminPlan['tier']): Promise<void> => {
    let limits: Record<string, unknown>;
    try {
      limits = JSON.parse(draft.limits) as Record<string, unknown>;
    } catch {
      toast.toast({ title: '限额不是合法 JSON', variant: 'error' });
      return;
    }

    setBusy(true);
    try {
      await updatePlan(tier, {
        name: draft.name,
        monthlyUsd: draft.monthlyUsd === '' ? null : Number(draft.monthlyUsd),
        limits,
      });
      await load();
      setEditing(null);
      toast.toast({ title: '套餐已更新' });
    } catch (cause) {
      toast.toast({ title: '保存失败', description: toErrorMessage(cause), variant: 'error' });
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

  if (!plans) {
    return (
      <div className="space-y-2">
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-32 w-full" />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-lg font-semibold">套餐</h1>
          <p className="text-sm text-muted-foreground">
            修改套餐的展示名、月费与限额。变更会影响新订阅与配额校验。
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void load()}>
          <RefreshCw className="mr-2 size-4" />
          刷新
        </Button>
      </div>

      <ul className="space-y-3">
        {plans.map((plan) => {
          const isEditing = editing === plan.tier;

          return (
            <li key={plan.tier}>
              <Card>
                <CardContent className="p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-medium">{PLAN_LABELS[plan.tier]}</span>
                        <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                          {plan.tier}
                        </span>
                        {!plan.isPublic && (
                          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                            不公开
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {plan.monthlyUsd === null ? '企业合同价' : `$${plan.monthlyUsd}/月`}
                        {' · '}
                        {plan.tenantCount} 个租户在用
                      </p>
                    </div>

                    {!isEditing && (
                      <Button variant="outline" size="sm" onClick={() => startEdit(plan)}>
                        编辑
                      </Button>
                    )}
                  </div>

                  {isEditing ? (
                    <div className="mt-3 space-y-2">
                      <div className="grid gap-2 sm:grid-cols-2">
                        <label htmlFor="plan-name" className="space-y-1 text-xs">
                          <span className="text-muted-foreground">展示名</span>
                          <Input
                            id="plan-name"
                            value={draft.name}
                            onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                          />
                        </label>
                        <label htmlFor="plan-price" className="space-y-1 text-xs">
                          <span className="text-muted-foreground">
                            月费（USD，留空=企业合同价）
                          </span>
                          <Input
                            id="plan-price"
                            value={draft.monthlyUsd}
                            onChange={(event) =>
                              setDraft({ ...draft, monthlyUsd: event.target.value })
                            }
                            placeholder="49"
                          />
                        </label>
                      </div>
                      <label htmlFor="plan-limits" className="block space-y-1 text-xs">
                        <span className="text-muted-foreground">限额（JSON）</span>
                        <textarea
                          id="plan-limits"
                          value={draft.limits}
                          onChange={(event) => setDraft({ ...draft, limits: event.target.value })}
                          rows={6}
                          className="w-full rounded-md border border-input bg-background px-2 py-1.5 font-mono text-[11px]"
                        />
                      </label>
                      <div className="flex justify-end gap-2">
                        <Button variant="outline" size="sm" onClick={() => setEditing(null)}>
                          取消
                        </Button>
                        <Button size="sm" disabled={busy} onClick={() => void save(plan.tier)}>
                          {busy ? (
                            <Spinner className="mr-1 size-3" />
                          ) : (
                            <Check className="mr-1 size-3" />
                          )}
                          保存
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <pre className="mt-2 overflow-auto rounded bg-muted/50 p-2 text-[10px] leading-relaxed">
                      {JSON.stringify(plan.limits, null, 2)}
                    </pre>
                  )}
                </CardContent>
              </Card>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
