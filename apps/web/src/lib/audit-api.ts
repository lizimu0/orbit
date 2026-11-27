import { request, tenantHeaders } from './api-client';
import { API_BASE_URL } from './env';

/**
 * 审计日志 API。
 */

export interface AuditEntry {
  id: string;
  action: string;
  resourceType: string;
  resourceId: string | null;
  actorType: string;
  actorUserId: string | null;
  actorName: string | null;
  actorEmail: string | null;
  ip: string | null;
  userAgent: string | null;
  before: unknown;
  after: unknown;
  createdAt: string;
}

export interface AuditQuery {
  action?: string;
  resourceType?: string;
  actorUserId?: string;
  from?: string;
  to?: string;
  limit?: number;
  cursor?: string;
}

export async function listAuditLogs(query?: AuditQuery): Promise<{
  items: AuditEntry[];
  nextCursor: string | null;
  total: number;
}> {
  return request('/audit-logs', {
    query: {
      ...(query?.action ? { action: query.action } : {}),
      ...(query?.resourceType ? { resourceType: query.resourceType } : {}),
      ...(query?.actorUserId ? { actorUserId: query.actorUserId } : {}),
      ...(query?.from ? { from: query.from } : {}),
      ...(query?.to ? { to: query.to } : {}),
      ...(query?.limit !== undefined ? { limit: query.limit } : {}),
      ...(query?.cursor ? { cursor: query.cursor } : {}),
    },
  });
}

/**
 * 导出 CSV。
 *
 * 为什么不用 request()：那个封装假定响应是 JSON。
 * 导出返回的是文件流，必须拿到 blob 并触发浏览器下载。
 *
 * 为什么带 credentials: 'include'：鉴权依赖 httpOnly cookie，
 * 不带的请求会 401。
 */
export async function exportAuditLogs(query?: Omit<AuditQuery, 'limit' | 'cursor'>): Promise<void> {
  const params = new URLSearchParams();
  if (query?.action) params.set('action', query.action);
  if (query?.resourceType) params.set('resourceType', query.resourceType);
  if (query?.actorUserId) params.set('actorUserId', query.actorUserId);
  if (query?.from) params.set('from', query.from);
  if (query?.to) params.set('to', query.to);

  // 注意：API_BASE_URL 不含 /v1，前缀要自己拼（与 api-client 内部一致）。
  // 初版误写成 `.../v1` 常量 + 再拼 `/audit-logs`，会导致路径重复。
  const url = `${API_BASE_URL}/v1/audit-logs/export${params.toString() ? `?${params.toString()}` : ''}`;

  const response = await fetch(url, { credentials: 'include', headers: tenantHeaders() });
  if (!response.ok) {
    // 尝试解析错误信息；解析失败也要给出可理解的提示
    let message = `导出失败（HTTP ${response.status}）`;
    try {
      const body = (await response.json()) as { error?: { message?: string } };
      if (body.error?.message) message = body.error.message;
    } catch {
      // 保持默认提示
    }
    throw new Error(message);
  }

  const blob = await response.blob();

  // 从 content-disposition 取文件名；没有就用日期兜底
  const disposition = response.headers.get('content-disposition') ?? '';
  const filenameMatch = /filename="?([^";]+)"?/.exec(disposition);
  const filename = filenameMatch?.[1] ?? `audit-logs-${new Date().toISOString().slice(0, 10)}.csv`;

  // 触发下载。URL.revokeObjectURL 必须调用，否则 blob 会一直占内存
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(objectUrl);
}

// ---------------------------------------------------------------------------
// 展示用元数据
// ---------------------------------------------------------------------------

/**
 * 动作名 → 中文描述 + 风险等级。
 *
 * 为什么要映射而不是直接显示 `api_key.created`：
 * 审计页面的使用者常是合规人员或管理员，不是工程师。
 * 原始 action 名对他们不可读。
 *
 * risk 用于视觉强调：高危操作（吊销密钥、移除成员）应显眼。
 */
export const AUDIT_ACTION_META: Record<string, { label: string; risk: 'low' | 'medium' | 'high' }> =
  {
    'auth.login.succeeded': { label: '登录成功', risk: 'low' },
    'auth.login.failed': { label: '登录失败', risk: 'medium' },
    'auth.logout': { label: '登出', risk: 'low' },
    'auth.registered': { label: '注册新账号', risk: 'low' },
    'auth.refresh.reused': { label: '刷新令牌被重放', risk: 'high' },

    'api_key.created': { label: '创建 API Key', risk: 'medium' },
    'api_key.revoked': { label: '吊销 API Key', risk: 'high' },

    'webhook.created': { label: '创建 Webhook', risk: 'medium' },
    'webhook.updated': { label: '修改 Webhook', risk: 'medium' },
    'webhook.deleted': { label: '删除 Webhook', risk: 'high' },

    'tenant.created': { label: '创建工作区', risk: 'low' },
    'tenant.updated': { label: '修改工作区设置', risk: 'medium' },

    'member.invited': { label: '邀请成员', risk: 'medium' },
    'member.joined': { label: '成员加入', risk: 'low' },
    'member.role_changed': { label: '修改成员角色', risk: 'high' },
    'member.removed': { label: '移除成员', risk: 'high' },

    'invoice.generated': { label: '生成账单', risk: 'low' },
  };

/** 动作的中文标签（未映射的回落为原始名） */
export function actionLabel(action: string): string {
  return AUDIT_ACTION_META[action]?.label ?? action;
}

export function actionRisk(action: string): 'low' | 'medium' | 'high' {
  return AUDIT_ACTION_META[action]?.risk ?? 'low';
}

/** 所有已知动作（用于筛选下拉） */
export const AUDIT_ACTIONS_FOR_FILTER = Object.entries(AUDIT_ACTION_META).map(([value, meta]) => ({
  value,
  label: meta.label,
}));

/** 资源类型的中文标签 */
export const RESOURCE_TYPE_LABELS: Record<string, string> = {
  api_key: 'API Key',
  webhook_endpoint: 'Webhook',
  membership: '成员关系',
  invitation: '邀请',
  session: '会话',
  invoice: '账单',
  tenant: '工作区',
};
