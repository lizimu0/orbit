'use client';

import type { KnowledgeBase } from '@orbit/contracts';
import { request, tenantHeaders } from './api-client';
import { API_BASE_URL } from './env';

/**
 * 知识库与文档的 API 调用。
 *
 * 单独成文件而不塞进 api-client：
 *   api-client 是通用 HTTP 封装（鉴权、错误、重试），
 *   这里是**领域调用**（知识库/文档），混在一起会让通用层越来越胖。
 */

export interface KnowledgeBaseDto extends KnowledgeBase {
  chunkCount?: number;
}

export interface DocumentDto {
  id: string;
  name: string;
  mimeType: string | null;
  sizeBytes: number | null;
  status: 'PENDING' | 'PROCESSING' | 'READY' | 'FAILED';
  errorMessage: string | null;
  pageCount: number | null;
  tokenCount: number | null;
  indexedAt: string | null;
  createdAt: string;
}

interface Paginated<T> {
  items: T[];
  nextCursor: string | null;
  total: number;
}

export async function listKnowledgeBases(): Promise<KnowledgeBaseDto[]> {
  const result = await request<Paginated<KnowledgeBaseDto>>('/knowledge-bases?limit=100');
  return result.items;
}

export async function listDocuments(knowledgeBaseId: string): Promise<DocumentDto[]> {
  const result = await request<Paginated<DocumentDto>>(
    `/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}/documents?limit=100`,
  );
  return result.items;
}

export async function createKnowledgeBase(input: {
  projectId: string;
  name: string;
  description?: string;
}): Promise<KnowledgeBaseDto> {
  return request<KnowledgeBaseDto>('/knowledge-bases', {
    method: 'POST',
    // body 传对象即可：request() 内部会序列化并设 content-type
    body: {
      projectId: input.projectId,
      name: input.name,
      ...(input.description ? { description: input.description } : {}),
    },
  });
}

export async function deleteKnowledgeBase(id: string): Promise<void> {
  await request<void>(`/knowledge-bases/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function deleteDocument(id: string): Promise<void> {
  await request<void>(`/documents/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/**
 * 上传文档。
 *
 * 为什么不复用 request()：它是 JSON 封装（会设 content-type: application/json），
 * 而上传必须让浏览器自己生成 multipart boundary。
 * 这里单独写 fetch，但仍复用鉴权方式（cookie）与错误结构解析。
 */
export async function uploadDocument(params: {
  knowledgeBaseId: string;
  file: File;
}): Promise<{ documentId: string; deduplicated: boolean; status: DocumentDto['status'] }> {
  const form = new FormData();
  form.append('file', params.file, params.file.name);

  const response = await fetch(
    `${API_BASE_URL}/v1/knowledge-bases/${encodeURIComponent(params.knowledgeBaseId)}/documents`,
    {
      method: 'POST',
      body: form,
      credentials: 'include',
      headers: tenantHeaders(),
      // 不设 content-type：浏览器会带上 multipart boundary
    },
  );

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    let message = `上传失败（HTTP ${response.status}）`;
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string } };
      if (parsed.error?.message) message = parsed.error.message;
    } catch {
      if (text) message = text.slice(0, 200);
    }
    throw new Error(message);
  }

  return response.json() as Promise<{
    documentId: string;
    deduplicated: boolean;
    status: DocumentDto['status'];
  }>;
}

/** 需要先把「当前项目」拿到：知识库挂在项目下 */
export async function resolveFirstProjectId(): Promise<string | null> {
  const result = await request<{ items: Array<{ id: string; status: string }> }>(
    '/projects?limit=1&status=ACTIVE',
  );
  return result.items[0]?.id ?? null;
}
