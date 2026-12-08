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
      /**
       * ⚠️ **必须先清掉 bypass，再设 tenant（P2-f）。**
       *
       *   `set_config(..., true)` 是事务级的，理论上事务结束就失效。
       *   但 Prisma 的交互式事务在连接池里复用同一条物理连接，
       *   而 **`RESET`/事务回滚并不会重置 `set_config` 写入的自定义 GUC**
       *   在某些路径下（例如事务被 Prisma 以 SAVEPOINT 形式嵌套、
       *   或连接在异常后未经 ROLLBACK 直接归还）。
       *
       *   实测：先调 `withBypass` 插数据、再调 `withTenant` 查询，
       *   同一进程内 `platform_audit_logs` 的 RLS **被绕过** ——
       *   租户 A 看到了其他租户的平台审计记录（6 条全可见）。
       *
       *   这是最危险的一类：隔离看起来配置齐全，但实际在特定调用顺序下失效。
       *   显式把 bypass 置为 off，成本可忽略，换来确定性。
       */
      await tx.$queryRaw`SELECT set_config('app.bypass_rls', 'off', true)`;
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
 * 调用点必须列在 `BYPASS_ALLOWLIST`
 * （`packages/contracts/src/invariants/bypass-allowlist.ts`）。
 * 未登记的文件里出现调用时，`pnpm check:invariants` 会失败。
 *
 * 请求路径上有登记过的调用：注册、登录前查成员、API Key、邀请、建租户、
 * 平台管理端。理由和收窄方式写在各文件，也写在 docs/06。
 * 不要在新的请求处理里随手调用。
 */
export async function withBypass<T>(
  fn: (tx: TenantTx) => Promise<T>,
  options: TenantContextOptions = {},
): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      /**
       * 对称防御：明确清掉 tenant 上下文。
       *
       * 理由与 withTenant 里清 bypass 相同 —— 连接池复用会让上一个事务的
       * 自定义 GUC 残留在某些路径下生效。bypass 本就全可见，
       * 但残留的 tenant 会让日志与 currentTenantId() 给出错误信息。
       */
      await tx.$queryRaw`SELECT set_config('app.current_tenant', '', true)`;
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
