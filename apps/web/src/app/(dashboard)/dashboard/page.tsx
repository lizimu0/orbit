import { Badge, Card, CardContent, CardHeader, CardTitle } from '@orbit/ui';
import { ArrowUpRight, Bot, Coins, ListChecks, Sparkles, Ticket } from 'lucide-react';
import Link from 'next/link';
import { formatCompact, formatDateTime, formatUsd } from '@/lib/format';

// TODO(M6): 接入真实统计接口
// 概览页目前全部使用 mock 常量，等后端提供 GET /v1/usage/summary 与 GET /v1/runs 后替换。
const MOCK_SUMMARY = {
  monthTokens: 1_284_600,
  monthRuns: 3_412,
  monthCostUsd: 42.87,
  tokenQuota: 5_000_000,
} as const;

// TODO(M6): 接入真实统计接口（GET /v1/runs?limit=5）
const MOCK_RECENT_RUNS = [
  {
    id: 'run_01',
    agent: '客服知识问答',
    status: 'SUCCEEDED',
    tokens: 8_240,
    costUsd: 0.31,
    at: '2026-11-26T09:12:00.000Z',
  },
  {
    id: 'run_02',
    agent: '合同条款抽取',
    status: 'RUNNING',
    tokens: 3_120,
    costUsd: 0.12,
    at: '2026-11-26T08:47:00.000Z',
  },
  {
    id: 'run_03',
    agent: '周报生成',
    status: 'FAILED',
    tokens: 640,
    costUsd: 0.02,
    at: '2026-11-25T22:05:00.000Z',
  },
  {
    id: 'run_04',
    agent: '客服知识问答',
    status: 'SUCCEEDED',
    tokens: 11_980,
    costUsd: 0.45,
    at: '2026-11-25T18:31:00.000Z',
  },
] as const;

type RunStatusVariant = 'success' | 'warning' | 'destructive';

const STATUS_META: Record<string, { label: string; variant: RunStatusVariant }> = {
  SUCCEEDED: { label: '成功', variant: 'success' },
  RUNNING: { label: '运行中', variant: 'warning' },
  FAILED: { label: '失败', variant: 'destructive' },
};

function StatCard({
  label,
  value,
  hint,
  icon: Icon,
}: {
  label: string;
  value: string;
  hint: string;
  icon: typeof Coins;
}) {
  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between gap-2 pb-2">
        <CardTitle className="text-sm font-medium text-muted-foreground">{label}</CardTitle>
        <Icon className="size-4 text-muted-foreground" aria-hidden="true" />
      </CardHeader>
      <CardContent className="space-y-1">
        <p className="text-2xl font-semibold tracking-tight">{value}</p>
        <p className="text-xs text-muted-foreground">{hint}</p>
      </CardContent>
    </Card>
  );
}

export default function DashboardPage() {
  const usedPercent = Math.round((MOCK_SUMMARY.monthTokens / MOCK_SUMMARY.tokenQuota) * 100);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold tracking-tight">概览</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            本月用量与最近运行（数据为占位，接口接入后自动替换）。
          </p>
        </div>
        <Badge variant="warning">示例数据</Badge>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard
          label="本月 token 用量"
          value={formatCompact(MOCK_SUMMARY.monthTokens)}
          hint={`配额 ${formatCompact(MOCK_SUMMARY.tokenQuota)} · 已用 ${usedPercent}%`}
          icon={Sparkles}
        />
        <StatCard
          label="运行次数"
          value={formatCompact(MOCK_SUMMARY.monthRuns)}
          hint="含成功与失败的全部执行"
          icon={ListChecks}
        />
        <StatCard
          label="本月成本"
          value={formatUsd(MOCK_SUMMARY.monthCostUsd)}
          hint="按模型价格表折算，USD"
          icon={Coins}
        />
        <StatCard
          label="剩余额度"
          value={formatUsd(28.13)}
          hint="预付费余额（示例）"
          icon={Ticket}
        />
      </div>

      <Card>
        <CardHeader className="flex-row items-center justify-between">
          <CardTitle>最近运行</CardTitle>
          <Link
            href="/runs"
            className="inline-flex items-center gap-1 text-xs text-brand-600 hover:underline"
          >
            全部记录
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </Link>
        </CardHeader>
        <CardContent className="pt-0">
          <div className="divide-y divide-border">
            {MOCK_RECENT_RUNS.map((run) => {
              const status = STATUS_META[run.status] ?? {
                label: run.status,
                variant: 'warning' as RunStatusVariant,
              };
              return (
                <div key={run.id} className="flex items-center gap-3 py-3">
                  <span className="grid size-8 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
                    <Bot className="size-4" aria-hidden="true" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{run.agent}</p>
                    <p className="text-xs text-muted-foreground">
                      {formatDateTime(run.at)} · {formatCompact(run.tokens)} tokens
                    </p>
                  </div>
                  <span className="hidden text-xs text-muted-foreground sm:block">
                    {formatUsd(run.costUsd)}
                  </span>
                  <Badge variant={status.variant}>{status.label}</Badge>
                </div>
              );
            })}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
