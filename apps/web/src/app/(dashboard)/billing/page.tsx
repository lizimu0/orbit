'use client';

import {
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
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  FileText,
  Receipt,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { toErrorMessage } from '@/lib/api-client';
import {
  generateInvoice,
  type Invoice,
  type InvoiceLineItem,
  listInvoices,
} from '@/lib/billing-api';

/**
 * 账单页面。
 *
 * 设计决策：
 *   1. **未付总额置顶**：客户最关心「我还欠多少」，而不是账单条数。
 *   2. **明细默认折叠**：多数时候只看总额，对账时才展开——
 *      但展开后必须能逐项核对（这是账单的基本要求）。
 *   3. **先预演再出账**：手工出账提供 dryRun，让用户先看到金额再确认，
 *      避免误操作产生真实账单。
 */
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

  if (error && invoices?.length === 0) {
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
          <h1 className="text-lg font-semibold">账单</h1>
          <p className="text-sm text-muted-foreground">
            按自然月出账。账单一旦生成不可修改；金额口径见「用量」页说明。
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={() => void load()}>
            <RefreshCw className="mr-2 size-4" />
            刷新
          </Button>
          <Button size="sm" onClick={() => setShowGenerate(true)}>
            <Receipt className="mr-2 size-4" />
            生成账单
          </Button>
        </div>
      </div>

      {/* 未付总额 */}
      <Card>
        <CardContent className="flex items-center justify-between p-4">
          <div>
            <p className="text-xs text-muted-foreground">待支付总额</p>
            <p
              className={cn(
                'mt-1 font-mono text-2xl',
                outstanding > 0 ? 'text-amber-600' : 'text-foreground',
              )}
            >
              ${outstanding.toFixed(2)}
            </p>
          </div>
          {outstanding > 0 && (
            <span className="rounded bg-amber-500/10 px-2 py-1 text-xs text-amber-600">
              有未结账单
            </span>
          )}
        </CardContent>
      </Card>

      {invoices === null ? (
        <div className="space-y-2">
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-20 w-full" />
        </div>
      ) : invoices.length === 0 ? (
        <Card>
          <CardContent className="p-8">
            <EmptyState
              icon={<FileText className="size-6" />}
              title="还没有账单"
              description="每月 1 日自动出上月账单；也可以点「生成账单」立即生成。"
            />
          </CardContent>
        </Card>
      ) : (
        <ul className="space-y-3">
          {invoices.map((invoice) => (
            <InvoiceCard key={invoice.id} invoice={invoice} />
          ))}
        </ul>
      )}

      <GenerateDialog
        open={showGenerate}
        onOpenChange={setShowGenerate}
        onDone={async () => {
          await load();
          toast.toast({ title: '账单已生成' });
        }}
      />
    </div>
  );
}

function InvoiceCard({ invoice }: { invoice: Invoice }) {
  const [expanded, setExpanded] = useState(false);

  return (
    <Card>
      <CardContent className="p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="font-mono text-sm font-medium">{invoice.number}</span>
              <InvoiceStatusBadge status={invoice.status} />
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {formatPeriod(invoice.periodStart, invoice.periodEnd)}
              {invoice.dueAt && ` · 到期 ${formatDate(invoice.dueAt)}`}
            </p>
          </div>

          <div className="text-right">
            <p className="font-mono text-lg">${invoice.totalUsd.toFixed(2)}</p>
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              className="text-xs text-primary hover:underline"
            >
              {expanded ? '收起明细' : `查看明细（${invoice.lineItems.length} 项）`}
            </button>
          </div>
        </div>

        {expanded && (
          <div className="mt-3 space-y-2 border-t border-border pt-3">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-muted-foreground">
                  <th className="pb-1 text-left font-normal">项目</th>
                  <th className="pb-1 text-right font-normal">金额</th>
                </tr>
              </thead>
              <tbody>
                {invoice.lineItems.map((item, index) => (
                  <LineItemRow key={`${item.kind}-${index}`} item={item} />
                ))}
              </tbody>
              <tfoot className="border-t border-border">
                <tr>
                  <td className="pt-1.5 text-muted-foreground">小计</td>
                  <td className="pt-1.5 text-right font-mono">${invoice.subtotalUsd.toFixed(2)}</td>
                </tr>
                {invoice.taxUsd > 0 && (
                  <tr>
                    <td className="text-muted-foreground">税</td>
                    <td className="text-right font-mono">${invoice.taxUsd.toFixed(2)}</td>
                  </tr>
                )}
                <tr>
                  <td className="pt-1 font-medium">合计</td>
                  <td className="pt-1 text-right font-mono font-medium">
                    ${invoice.totalUsd.toFixed(2)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function LineItemRow({ item }: { item: InvoiceLineItem }) {
  const isDiscount = item.amountUsd < 0;

  return (
    <tr>
      <td className="py-0.5 pr-2">
        <span className="text-foreground">{item.description}</span>
        {item.details && (
          <span className="ml-1 text-muted-foreground">
            {Object.entries(item.details)
              .map(([key, value]) => `${key}=${String(value)}`)
              .join(', ')}
          </span>
        )}
      </td>
      <td
        className={cn(
          'py-0.5 text-right font-mono',
          isDiscount ? 'text-emerald-600' : 'text-foreground',
        )}
      >
        {isDiscount ? `-$${Math.abs(item.amountUsd).toFixed(2)}` : `$${item.amountUsd.toFixed(2)}`}
      </td>
    </tr>
  );
}

function InvoiceStatusBadge({ status }: { status: Invoice['status'] }) {
  const config = {
    DRAFT: { label: '草稿', icon: Clock, className: 'bg-muted text-muted-foreground' },
    OPEN: { label: '待支付', icon: Clock, className: 'bg-amber-500/10 text-amber-600' },
    PAID: { label: '已支付', icon: CheckCircle2, className: 'bg-emerald-500/10 text-emerald-600' },
    VOID: { label: '已作废', icon: XCircle, className: 'bg-muted text-muted-foreground' },
    UNCOLLECTIBLE: {
      label: '无法收回',
      icon: AlertCircle,
      className: 'bg-destructive/10 text-destructive',
    },
  }[status];

  const Icon = config.icon;
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px]',
        config.className,
      )}
    >
      <Icon className="size-3" />
      {config.label}
    </span>
  );
}

/** 生成账单对话框：先预演，确认后再真正写入 */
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
        // dryRun 不会 created；这条分支理论上不可达，但类型上要处理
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
            先预演查看金额，确认后再写入。同一周期已出账时不会重复生成。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 py-4">
          {preview === null ? (
            <p className="text-sm text-muted-foreground">
              点击「预演」计算上月应付金额。预演不会写入任何数据。
            </p>
          ) : preview.reason ? (
            <p className="text-sm text-muted-foreground">{preview.reason}</p>
          ) : (
            <div className="space-y-2">
              <div className="rounded-md border border-border p-3">
                <p className="text-xs text-muted-foreground">预计应付</p>
                <p className="font-mono text-xl">${preview.totalUsd.toFixed(2)}</p>
              </div>
              <ul className="space-y-1 text-xs">
                {preview.lineItems.map((item, index) => (
                  <li
                    key={`${item.kind}-${index}`}
                    className="flex items-center justify-between gap-2"
                  >
                    <span className="truncate text-muted-foreground">{item.description}</span>
                    <span className="shrink-0 font-mono">
                      {item.amountUsd < 0
                        ? `-$${Math.abs(item.amountUsd).toFixed(2)}`
                        : `$${item.amountUsd.toFixed(2)}`}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {error && (
            <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              <AlertCircle className="mt-0.5 size-3 shrink-0" />
              <span>{error}</span>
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
            {busy === 'preview' && <Spinner className="mr-2 size-3" />}
            预演
          </Button>
          <Button
            type="button"
            disabled={
              busy !== null || preview === null || (preview.totalUsd <= 0 && !preview.reason)
            }
            onClick={() => void handleCommit()}
          >
            {busy === 'commit' && <Spinner className="mr-2 size-3" />}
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
