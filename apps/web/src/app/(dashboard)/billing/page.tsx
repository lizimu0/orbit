'use client';

import {
  Badge,
  Button,
  Card,
  CardContent,
  cn,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Skeleton,
  Spinner,
  useToast,
} from '@orbit/ui';
import { ChevronDown, FileText, Receipt, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { ErrorState } from '@/components/error-state';
import { PageHeader } from '@/components/page-header';
import { toErrorMessage } from '@/lib/api-client';
import {
  generateInvoice,
  type Invoice,
  type InvoiceLineItem,
  listInvoices,
} from '@/lib/billing-api';

export default function BillingPage() {
  const toast = useToast();
  const [invoices, setInvoices] = useState<Invoice[] | null>(null);
  const [outstanding, setOutstanding] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [showGenerate, setShowGenerate] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      const result = await listInvoices({ limit: 24 });
      setInvoices(result.items);
      setOutstanding(result.outstandingUsd);
    } catch (cause) {
      setError(toErrorMessage(cause, '加载账单失败'));
      setInvoices([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="editorial-enter space-y-6">
      <PageHeader
        eyebrow="Billing & Invoices"
        title="账单管理"
        description="按自然月汇总结算。账单一旦正式生成不可变更，手工出账支持先预演核对。"
        actions={
          <>
            <Button variant="outline" size="sm" onClick={() => void load()}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              刷新
            </Button>
            <Button size="sm" onClick={() => setShowGenerate(true)}>
              <Receipt className="size-3.5" aria-hidden="true" />
              生成账单
            </Button>
          </>
        }
      />

      {error && invoices?.length === 0 ? (
        <ErrorState
          variant="card"
          title="加载账单失败"
          message={error}
          onRetry={() => void load()}
        />
      ) : (
        <>
          <Card className="bg-surface/65">
            <CardContent className="flex flex-wrap items-center justify-between gap-4 p-5 sm:p-6">
              <div>
                <p className="text-xs font-medium text-muted-foreground">当前待支付总额</p>
                <p
                  className={cn(
                    'mt-1.5 font-mono text-3xl font-semibold tracking-[-0.02em] tabular-nums',
                    outstanding > 0 ? 'text-accent' : 'text-foreground',
                  )}
                >
                  ${outstanding.toFixed(2)}
                </p>
              </div>
              {outstanding > 0 ? (
                <Badge variant="warning">存在待结算账单</Badge>
              ) : (
                <Badge variant="success">账目已结清</Badge>
              )}
            </CardContent>
          </Card>

          {invoices === null ? (
            <div className="space-y-3">
              <Skeleton className="h-24 w-full rounded-card" />
              <Skeleton className="h-24 w-full rounded-card" />
            </div>
          ) : invoices.length === 0 ? (
            <Card className="border-dashed bg-surface/35 shadow-none">
              <EmptyState
                className="py-16"
                icon={<FileText className="size-5" aria-hidden="true" />}
                title="还没有历史账单"
                description="系统每月 1 日自动结算上月用量；也可点击「生成账单」先预演并立即出账。"
              />
            </Card>
          ) : (
            <ul className="space-y-3">
              {invoices.map((invoice) => (
                <InvoiceCard key={invoice.id} invoice={invoice} />
              ))}
            </ul>
          )}
        </>
      )}

      <GenerateDialog
        open={showGenerate}
        onOpenChange={setShowGenerate}
        onDone={async () => {
          await load();
          toast.toast({ variant: 'success', title: '账单已生成' });
        }}
      />
    </div>
  );
}

function InvoiceCard({ invoice }: { invoice: Invoice }) {
  const [expanded, setExpanded] = useState(false);

  return (
    <Card>
      <CardContent className="p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-sm font-semibold text-foreground">
                {invoice.number}
              </span>
              <InvoiceStatusBadge status={invoice.status} />
            </div>
            <p className="text-xs text-muted-foreground">
              {formatPeriod(invoice.periodStart, invoice.periodEnd)}
              {invoice.dueAt ? ` · 到期 ${formatDate(invoice.dueAt)}` : ''}
            </p>
          </div>

          <div className="flex items-center gap-4">
            <p className="font-mono text-xl font-semibold tabular-nums text-foreground">
              ${invoice.totalUsd.toFixed(2)}
            </p>
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => setExpanded((prev) => !prev)}
            >
              <span>{expanded ? '收起明细' : `明细 (${invoice.lineItems.length})`}</span>
              <ChevronDown
                className={cn('size-3.5 transition-transform', expanded && 'rotate-180')}
                aria-hidden="true"
              />
            </Button>
          </div>
        </div>

        {expanded ? (
          <div className="mt-4 overflow-x-auto border-t border-border pt-4">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-border/80 text-muted-foreground">
                  <th className="pb-2 text-left font-medium">计费项目</th>
                  <th className="pb-2 text-right font-medium">金额 (USD)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/50">
                {invoice.lineItems.map((item, index) => (
                  <LineItemRow key={`${item.kind}-${index}`} item={item} />
                ))}
              </tbody>
              <tfoot className="border-t border-border">
                <tr>
                  <td className="pt-2.5 text-muted-foreground">小计</td>
                  <td className="pt-2.5 text-right font-mono tabular-nums">
                    ${invoice.subtotalUsd.toFixed(2)}
                  </td>
                </tr>
                {invoice.taxUsd > 0 ? (
                  <tr>
                    <td className="pt-1 text-muted-foreground">税费</td>
                    <td className="pt-1 text-right font-mono tabular-nums">
                      ${invoice.taxUsd.toFixed(2)}
                    </td>
                  </tr>
                ) : null}
                <tr>
                  <td className="pt-2 font-semibold text-foreground">账单合计</td>
                  <td className="pt-2 text-right font-mono text-sm font-semibold tabular-nums text-foreground">
                    ${invoice.totalUsd.toFixed(2)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

function LineItemRow({ item }: { item: InvoiceLineItem }) {
  const isDiscount = item.amountUsd < 0;

  return (
    <tr>
      <td className="py-2 pr-3">
        <span className="text-foreground">{item.description}</span>
        {item.details ? (
          <span className="ml-2 font-mono text-[11px] text-muted-foreground">
            {Object.entries(item.details)
              .map(([key, value]) => `${key}=${String(value)}`)
              .join(', ')}
          </span>
        ) : null}
      </td>
      <td
        className={cn(
          'py-2 text-right font-mono tabular-nums',
          isDiscount ? 'text-[#1e6b45]' : 'text-foreground',
        )}
      >
        {isDiscount ? `-$${Math.abs(item.amountUsd).toFixed(2)}` : `$${item.amountUsd.toFixed(2)}`}
      </td>
    </tr>
  );
}

function InvoiceStatusBadge({ status }: { status: Invoice['status'] }) {
  switch (status) {
    case 'PAID':
      return <Badge variant="success">已支付</Badge>;
    case 'OPEN':
      return <Badge variant="warning">待支付</Badge>;
    case 'UNCOLLECTIBLE':
      return <Badge variant="destructive">无法收回</Badge>;
    case 'VOID':
      return <Badge variant="secondary">已作废</Badge>;
    default:
      return <Badge variant="secondary">草稿</Badge>;
  }
}

function GenerateDialog({
  open,
  onOpenChange,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDone: () => Promise<void>;
}) {
  const [preview, setPreview] = useState<{
    totalUsd: number;
    lineItems: InvoiceLineItem[];
    reason?: string;
  } | null>(null);
  const [busy, setBusy] = useState<'preview' | 'commit' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reset = (): void => {
    setPreview(null);
    setError(null);
    setBusy(null);
  };

  const handlePreview = async (): Promise<void> => {
    setBusy('preview');
    setError(null);
    try {
      const result = await generateInvoice({ dryRun: true });
      if (result.created) {
        setPreview({ totalUsd: result.invoice.totalUsd, lineItems: result.invoice.lineItems });
      } else if (result.preview) {
        setPreview({ totalUsd: result.preview.totalUsd, lineItems: result.preview.lineItems });
      } else {
        setPreview({ totalUsd: 0, lineItems: [], reason: result.reason });
      }
    } catch (cause) {
      setError(toErrorMessage(cause, '预演失败'));
    } finally {
      setBusy(null);
    }
  };

  const handleCommit = async (): Promise<void> => {
    setBusy('commit');
    setError(null);
    try {
      const result = await generateInvoice();
      if (result.created) {
        await onDone();
        reset();
        onOpenChange(false);
      } else {
        setError(result.reason);
      }
    } catch (cause) {
      setError(toErrorMessage(cause, '生成失败'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>生成上月账单</DialogTitle>
          <DialogDescription>
            先执行「预演计算」核对费用明细，确认无误后再正式出账。同一周期不会重复生成。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          {error ? <ErrorState title="操作失败" message={error} /> : null}

          {preview === null ? (
            <div className="rounded-xl border border-dashed border-border bg-surface/50 p-4 text-xs leading-relaxed text-muted-foreground">
              点击下方「预演金额」模拟核算上个计费周期的应付账单，不会写入数据库。
            </div>
          ) : preview.reason ? (
            <div className="rounded-xl border border-border bg-surface/65 p-4 text-sm text-muted-foreground">
              {preview.reason}
            </div>
          ) : (
            <div className="space-y-3 rounded-xl border border-border bg-surface/65 p-4">
              <div className="flex items-baseline justify-between border-b border-border pb-3">
                <span className="text-xs text-muted-foreground">预计应付总额</span>
                <span className="font-mono text-2xl font-semibold tabular-nums text-foreground">
                  ${preview.totalUsd.toFixed(2)}
                </span>
              </div>
              <ul className="space-y-1.5 text-xs">
                {preview.lineItems.map((item, index) => (
                  <li
                    key={`${item.kind}-${index}`}
                    className="flex items-center justify-between gap-2"
                  >
                    <span className="truncate text-muted-foreground">{item.description}</span>
                    <span className="shrink-0 font-mono tabular-nums text-foreground">
                      {item.amountUsd < 0
                        ? `-$${Math.abs(item.amountUsd).toFixed(2)}`
                        : `$${item.amountUsd.toFixed(2)}`}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={busy !== null}
            onClick={() => void handlePreview()}
          >
            {busy === 'preview' ? <Spinner size="sm" /> : null}
            预演金额
          </Button>
          <Button
            type="button"
            disabled={
              busy !== null || preview === null || (preview.totalUsd <= 0 && !preview.reason)
            }
            onClick={() => void handleCommit()}
          >
            {busy === 'commit' ? <Spinner size="sm" /> : null}
            确认生成
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString('zh-CN');
  } catch {
    return iso;
  }
}

function formatPeriod(startIso: string, endIso: string): string {
  try {
    const start = new Date(startIso);
    const end = new Date(new Date(endIso).getTime() - 1);
    return `${start.getUTCFullYear()} 年 ${start.getUTCMonth() + 1} 月（${formatDate(startIso)} – ${formatDate(end.toISOString())}）`;
  } catch {
    return `${startIso} – ${endIso}`;
  }
}
