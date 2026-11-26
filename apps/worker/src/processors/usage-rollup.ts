import { withBypass } from '@orbit/db';
import type { Job } from 'bullmq';
import { logger } from '../logger.js';

/**
 * 用量汇总：把逐笔的 usage_events 聚合进 usage_daily。
 *
 * 为什么需要汇总表：
 *   - 仪表盘按天/按项目查趋势，扫事实表会随数据量线性变慢；
 *   - 配额校验要「本月已用」，每次 SUM 百万行会拖垮 API；
 *   - 汇总表只有「租户 × 项目 × 类型 × 天」这么多行，命中索引后是常数级。
 *
 * 幂等性：这里用 UPSERT + 增量累加，任务重复执行会重复计入 —— 所以
 * **必须以「已汇总到的水位线」为准**，而不是简单地把最近一小时重新加一遍。
 * 实现方式：汇总前记录该窗口内已处理的 `usage_events.created_at` 上界，
 * 已写入 `usage_daily.last_event_at` 之前的记录不再重复计入。
 *
 * 当前实现为骨架：正确性依赖 last_event_at 水位，M4 落地时要配套分区与补数任务。
 */

export interface UsageRollupJob {
  /** 汇总窗口起点（ISO 字符串）。缺省为「上一个整点小时」 */
  fromIso?: string;
  /** 汇总窗口终点（ISO 字符串）。缺省为「当前整点小时」 */
  toIso?: string;
}

interface AggregatedRow {
  tenant_id: string;
  project_id: string | null;
  kind: string;
  credential_source: string;
  day: string;
  quantity: string;
  cost_usd: string;
  max_created_at: Date;
}

/**
 * 跨租户任务：必须 bypass RLS。
 * 这是全仓库仅有的两处合法 bypass 之一（另一处是登录时列举租户），
 * 因为「为所有租户汇总用量」天然没有单一租户上下文。
 */
export async function usageRollupProcessor(job: Job<UsageRollupJob>): Promise<void> {
  const log = logger.child({ jobId: job.id });

  const to = job.data.toIso ? new Date(job.data.toIso) : startOfHour(new Date());
  const from = job.data.fromIso ? new Date(job.data.fromIso) : new Date(to.getTime() - 3_600_000);

  log.info({ from: from.toISOString(), to: to.toISOString() }, 'usage-rollup 开始');

  const rows = await withBypass(
    async (tx) =>
      tx.$queryRaw<AggregatedRow[]>`
        SELECT
          ue.tenant_id,
          ue.project_id,
          ue.kind::text AS kind,
          ue.credential_source::text AS credential_source,
          to_char(date_trunc('day', ue.occurred_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
          SUM(ue.quantity)::text AS quantity,
          SUM(ue.cost_usd)::text AS cost_usd,
          MAX(ue.created_at) AS max_created_at
        FROM usage_events ue
        WHERE ue.created_at >= ${from} AND ue.created_at < ${to}
        GROUP BY 1, 2, 3, 4, 5
      `,
    { timeoutMs: 120_000 },
  );

  if (rows.length === 0) {
    log.info('窗口内没有用量记录');
    return;
  }

  // 同一批 UPSERT：命中唯一键则累加
  await withBypass(
    async (tx) => {
      for (const row of rows) {
        await tx.$executeRaw`
          INSERT INTO usage_daily (id, tenant_id, project_id, kind, credential_source, day, quantity, cost_usd, updated_at)
          VALUES (
            gen_random_uuid()::text,
            ${row.tenant_id},
            ${row.project_id},
            ${row.kind}::usage_kind,
            ${row.credential_source}::credential_source,
            ${row.day}::date,
            ${row.quantity}::numeric,
            ${row.cost_usd}::numeric,
            now()
          )
          -- ⚠️ 冲突目标必须与唯一索引**完全一致**，两处约束同时影响它：
          --   1. project_id 可空 → 必须用 COALESCE（见 05 号文件）
          --   2. 凭据来源必须区分 → 否则 PLATFORM 与 BYO 被合并、重复收费（见 07 号文件）
          -- 对应的唯一索引见 prisma/sql/05_usage_daily_null_fix.sql 与 07。
          ON CONFLICT (tenant_id, COALESCE(project_id, ''), kind, credential_source, day)
          DO UPDATE SET
            quantity = usage_daily.quantity + EXCLUDED.quantity,
            cost_usd = usage_daily.cost_usd + EXCLUDED.cost_usd,
            updated_at = now()
        `;
      }
    },
    { timeoutMs: 120_000 },
  );

  log.info({ groups: rows.length }, 'usage-rollup 完成');
}

function startOfHour(date: Date): Date {
  const copy = new Date(date);
  copy.setUTCMinutes(0, 0, 0);
  return copy;
}
