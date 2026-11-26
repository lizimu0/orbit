import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * 请求级上下文（AsyncLocalStorage）。
 *
 * 为什么需要：logger / service / 数据访问层都想带上 requestId 与 tenantId，
 * 但把 request 一路透传会污染所有函数签名。用 ALS 存一份可变上下文，
 * request-context 插件在 onRequest 时创建，auth / tenant 中间件补齐身份信息。
 */
export interface RequestContext {
  requestId: string;
  userId?: string;
  tenantId?: string;
  role?: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

/** 在请求上下文中执行（onRequest 钩子里调用，后续生命周期自动继承） */
export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T {
  return storage.run(context, fn);
}

export function getRequestContext(): RequestContext | undefined {
  return storage.getStore();
}

/** auth 中间件解析出身份后调用 */
export function setContextIdentity(identity: {
  userId: string;
  tenantId?: string;
  role?: string;
}): void {
  const context = storage.getStore();
  if (!context) return;
  context.userId = identity.userId;
  if (identity.tenantId !== undefined) context.tenantId = identity.tenantId;
  if (identity.role !== undefined) context.role = identity.role;
}

/** tenant 中间件确定租户后调用 */
export function setContextTenant(tenantId: string, role?: string): void {
  const context = storage.getStore();
  if (!context) return;
  context.tenantId = tenantId;
  if (role !== undefined) context.role = role;
}

/** 给业务日志用的合并字段（不含敏感信息） */
export function contextFields(): { requestId?: string; tenantId?: string; userId?: string } {
  const context = storage.getStore();
  if (!context) return {};
  return {
    requestId: context.requestId,
    ...(context.tenantId ? { tenantId: context.tenantId } : {}),
    ...(context.userId ? { userId: context.userId } : {}),
  };
}
