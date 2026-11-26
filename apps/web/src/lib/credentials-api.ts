import { request } from './api-client';

/**
 * API Key 与 Webhook 管理 API。
 */

// ---------------------------------------------------------------------------
// API Key
// ---------------------------------------------------------------------------

export interface ApiKeySummary {
  id: string;
  name: string;
  /** 可识别前缀（如 orb_sk_9f2c…），完整明文只在创建时出现 */
  prefix: string;
  projectId: string | null;
  scopes: string[];
  status: 'ACTIVE' | 'REVOKED';
  lastUsedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
}

export const API_KEY_SCOPES = [
  { value: 'chat:write', label: '对话', description: '调用 /v1/chat 发起问答' },
  { value: 'documents:read', label: '读文档', description: '查看知识库内的文档列表' },
  { value: 'documents:write', label: '写文档', description: '上传与删除文档' },
  {
    value: 'knowledge-bases:read',
    label: '读知识库',
    description: '查看知识库列表与详情',
  },
  { value: 'runs:read', label: '读运行', description: '查询 Agent 运行记录' },
  { value: 'runs:write', label: '写运行', description: '发起 Agent 运行' },
] as const;

export type ApiKeyScope = (typeof API_KEY_SCOPES)[number]['value'];

export async function listApiKeys(): Promise<ApiKeySummary[]> {
  const result = await request<{ items: ApiKeySummary[] }>('/api-keys');
  return result.items;
}

export async function createApiKey(input: {
  name: string;
  scopes?: string[];
  projectId?: string;
  expiresInDays?: number;
}): Promise<{ token: string; key: ApiKeySummary }> {
  return request('/api-keys', {
    method: 'POST',
    body: {
      name: input.name,
      ...(input.scopes && input.scopes.length > 0 ? { scopes: input.scopes } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.expiresInDays ? { expiresInDays: input.expiresInDays } : {}),
    },
  });
}

export async function revokeApiKey(keyId: string): Promise<void> {
  await request<void>(`/api-keys/${encodeURIComponent(keyId)}`, { method: 'DELETE' });
}

// ---------------------------------------------------------------------------
// Webhook
// ---------------------------------------------------------------------------

export interface WebhookEndpoint {
  id: string;
  url: string;
  events: string[];
  isActive: boolean;
  createdAt: string;
}

export const WEBHOOK_EVENTS = [
  { value: 'run.succeeded', label: 'Agent 运行成功' },
  { value: 'run.failed', label: 'Agent 运行失败' },
  { value: 'document.indexed', label: '文档已完成索引' },
  { value: 'document.failed', label: '文档处理失败' },
  { value: 'usage.threshold_reached', label: '用量达到配额阈值' },
  { value: 'subscription.updated', label: '订阅状态变更' },
] as const;

export type WebhookEventName = (typeof WEBHOOK_EVENTS)[number]['value'];

export async function listWebhooks(): Promise<WebhookEndpoint[]> {
  const result = await request<{ items: WebhookEndpoint[] }>('/webhooks');
  return result.items;
}

export async function createWebhook(input: {
  url: string;
  events?: string[];
  name?: string;
}): Promise<{ endpoint: WebhookEndpoint; secret: string }> {
  return request('/webhooks', {
    method: 'POST',
    body: {
      url: input.url,
      ...(input.events && input.events.length > 0 ? { events: input.events } : {}),
      ...(input.name ? { name: input.name } : {}),
    },
  });
}

export async function setWebhookActive(
  endpointId: string,
  isActive: boolean,
): Promise<WebhookEndpoint> {
  return request<WebhookEndpoint>(`/webhooks/${encodeURIComponent(endpointId)}`, {
    method: 'PATCH',
    body: { isActive },
  });
}

export async function deleteWebhook(endpointId: string): Promise<void> {
  await request<void>(`/webhooks/${encodeURIComponent(endpointId)}`, { method: 'DELETE' });
}
