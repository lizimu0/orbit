import type { Prisma } from '@prisma/client';
import { prisma } from './index.js';

/**
 * 租户上下文事务。
 *
 * 这是整个多租户体系的唯一入口。`SET LOCAL`（set_config 的第三参数 true）
 * 只在当前事务内生效，事务结束自动失效，因此不会污染连接池里的其他请求。
 *
 * 配合 `02_rls.sql` 里的 FORCE ROW LEVEL SECURITY：
 *   - 事务内任何没有 `tenant_id = app.current_tenant_id()` 的行都不可见/不可写；
 *   - 即使业务代码忘了加 `where tenantId`，也读不到别人的数据。
 *
 * 代价：必须包在事务里，不能用于跨租户批量任务（那种用 `withBypass`）。
 */

export type TenantTx = Prisma.TransactionClient;

export interface TenantContextOptions {
  /** 事务超时，毫秒。长任务（嵌入、批量导入）要调大 */
  timeoutMs?: number;
  /** 事务内最多等待获取锁的时间 */
  maxWaitMs?: number;
  /** 隔离级别，默认 Postgres 的 ReadCommitted */
  isolationLevel?: Prisma.TransactionIsolationLevel;
}

export async function withTenant<T>(
  tenantId: string,
  fn: (tx: TenantTx) => Promise<T>,
  options: TenantContextOptions = {},
): Promise<T> {
  if (!tenantId || typeof tenantId !== 'string') {
    throw new Error('withTenant: tenantId is required');
  }

  return prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT set_config('app.current_tenant', ${tenantId}, true)`;
      return fn(tx);
    },
    {
      timeout: options.timeoutMs ?? 15_000,
      maxWait: options.maxWaitMs ?? 5_000,
      ...(options.isolationLevel ? { isolationLevel: options.isolationLevel } : {}),
    },
  );
}

/**
 * 绕过 RLS 的受信上下文。
 *
 * **仅限**：数据库迁移、种子脚本、跨租户运维任务（账单汇总、清理、数据导出）。
 * 绝不能在处理用户请求的代码路径里调用——那等于把多租户隔离关掉了。
 */
export async function withBypass<T>(
  fn: (tx: TenantTx) => Promise<T>,
  options: TenantContextOptions = {},
): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
      return fn(tx);
    },
    {
      timeout: options.timeoutMs ?? 60_000,
      maxWait: options.maxWaitMs ?? 5_000,
    },
  );
}

/** 读取当前事务里的租户上下文，用于断言与日志。无上下文返回 null。 */
export async function currentTenantId(tx: TenantTx): Promise<string | null> {
  const rows = await tx.$queryRaw<Array<{ tenant: string | null }>>`
    SELECT nullif(current_setting('app.current_tenant', true), '') AS tenant
  `;
  return rows[0]?.tenant ?? null;
}

/**
 * 防呆：确认当前事务确实设置了租户上下文。
 * 在 Repository 基类里调用，能在测试阶段立刻抓出「忘了用 withTenant」的代码。
 */
export async function assertTenantScope(tx: TenantTx, expectedTenantId: string): Promise<void> {
  const actual = await currentTenantId(tx);
  if (actual !== expectedTenantId) {
    throw new Error(
      `tenant scope mismatch: expected ${expectedTenantId}, got ${actual ?? 'null'} ` +
        '(did you call withTenant()?)',
    );
  }
}
