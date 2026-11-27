import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient, bindTenantScope } from './api-client';
import { normalizeMeResponse } from './api-types';
import { exportAuditLogs } from './audit-api';
import { uploadDocument } from './knowledge-api';
import { streamSse } from './sse';
import { resolveWorkspace } from './workspace';

afterEach(() => {
  bindTenantScope(null);
  vi.unstubAllGlobals();
});

describe('工作区选择', () => {
  it('默认使用已认证的工作区，只恢复当前用户仍有权访问的选择', () => {
    const session = normalizeMeResponse({
      user: { id: 'alice', email: 'alice@example.com' },
      activeTenantId: 'home',
      tenants: [
        { id: 'joined', name: 'Joined' },
        { id: 'home', name: 'Home' },
        { id: 'suspended', name: 'Suspended', status: 'SUSPENDED' },
      ],
    });
    if (!session) throw new Error('Invalid test session');

    expect(resolveWorkspace(session)).toBe('home');
    expect(resolveWorkspace(session, '["alice","joined"]')).toBe('joined');
    expect(resolveWorkspace(session, '["bob","joined"]')).toBe('home');
    expect(resolveWorkspace(session, '["alice","suspended"]')).toBe('home');
    expect(resolveWorkspace(session, '["alice","removed"]')).toBe('home');
    expect(resolveWorkspace(session, 'malformed')).toBe('home');
  });
});

describe('工作区请求', () => {
  it('为项目读取和修改发送选中工作区，账号接口不携带工作区', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({}));
    vi.stubGlobal('fetch', fetchMock);

    const release = bindTenantScope('home');
    await apiClient.get('/projects');
    bindTenantScope('joined');
    release();
    await apiClient.post('/projects', { name: 'New project' });
    await apiClient.get('/auth/me');

    const headers = fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers));
    expect(headers.map((header) => header.get('x-tenant-id'))).toEqual(['home', 'joined', null]);
  });

  it('为流式问答、文档上传和审计导出发送选中工作区', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('data: {"type":"done"}\n\n'))
      .mockResolvedValueOnce(Response.json({ documentId: 'doc' }))
      .mockResolvedValueOnce(Response.json({}, { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);
    bindTenantScope('joined');

    await streamSse({ path: '/chat', body: {} }, { onEvent: vi.fn() });
    await uploadDocument({ knowledgeBaseId: 'kb', file: new File(['hello'], 'sample.txt') });
    await expect(exportAuditLogs()).rejects.toThrow('导出失败');

    const headers = fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers));
    expect(headers.map((header) => header.get('x-tenant-id'))).toEqual([
      'joined',
      'joined',
      'joined',
    ]);
    expect(headers[1]?.has('content-type')).toBe(false);
  });
});
