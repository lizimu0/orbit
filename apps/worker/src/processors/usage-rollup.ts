import { withBypass } from '@orbit/db';
import type { Job } from 'bullmq';
import { logger } from '../logger.js';

export interface UsageRollupJob {
  /** 可选的回填范围。每个触及的 UTC 日会按整日重新计算。 */
  fromIso?: string;
  toIso?: string;
}

export async function usageRollupProcessor(job: Job<UsageRollupJob>): Promise<void> {
  const log = logger.child({ jobId: job.id });
  const from = job.data.fromIso ? new Date(job.data.fromIso) : null;
  const to = job.data.toIso ? new Date(job.data.toIso) : null;
  if ((from && !Number.isFinite(from.getTime())) || (to && !Number.isFinite(to.getTime()))) {
    throw new Error('用量汇总日期无效');
  }
  if (from && to && from >= to) throw new Error('用量汇总起点必须早于终点');

  const fromDay = from && utcDay(from);
  const toDay = to && utcDay(to);
  if (toDay && to && toDay < to) toDay.setUTCDate(toDay.getUTCDate() + 1);

  // 从事实表重算可修正旧汇总、停机漏算和迟到事件。默认覆盖全部已保留的事实。
  const changed = await withBypass(
    async (tx) => {
      // 同一时刻只允许一个汇总事务读取事实并更新汇总，避免旧快照覆盖新结果。
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended('orbit:usage-rollup', 0))::text`;
      return tx.$executeRaw`
        INSERT INTO usage_daily (id, tenant_id, project_id, kind, credential_source, day, quantity, cost_usd, updated_at)
        SELECT gen_random_uuid()::text, tenant_id, project_id, kind, credential_source,
               (occurred_at AT TIME ZONE 'UTC')::date AS day,
               SUM(quantity), SUM(cost_usd), now()
        FROM usage_events
        WHERE occurred_at >= COALESCE(${fromDay}::timestamptz, '-infinity'::timestamptz)
          AND occurred_at < COALESCE(${toDay}::timestamptz, 'infinity'::timestamptz)
        GROUP BY tenant_id, project_id, kind, credential_source, day
        ON CONFLICT (tenant_id, COALESCE(project_id, ''), kind, credential_source, day)
        DO UPDATE SET
          quantity = EXCLUDED.quantity,
          cost_usd = EXCLUDED.cost_usd,
          updated_at = now()
        WHERE (usage_daily.quantity, usage_daily.cost_usd)
          IS DISTINCT FROM (EXCLUDED.quantity, EXCLUDED.cost_usd)
      `;
    },
    { timeoutMs: 120_000 },
  );
  log.info({ changed, fromDay, toDay }, 'usage-rollup 完成');
}

function utcDay(date: Date): Date {
  const day = new Date(date);
  day.setUTCHours(0, 0, 0, 0);
  return day;
}
