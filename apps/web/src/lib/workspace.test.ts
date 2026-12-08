import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient, bindTenantScope, setAccessToken } from './api-client';
import { normalizeMeResponse } from './api-types';
import { exportAuditLogs } from './audit-api';
import { uploadDocument } from './knowledge-api';
import { streamSse } from './sse';
import { resolveWorkspace } from './workspace';

afterEach(() => {
  bindTenantScope(null);
  setAccessToken(null);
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
  it('上传收到 401 时刷新凭据并重发完整的 multipart 文件到原工作区', async () => {
    setAccessToken('expired');
    bindTenantScope('initial');
    const attempts: Request[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (url, init) => {
        const sent = new Request(url, init);
        if (new URL(sent.url).pathname.endsWith('/auth/refresh')) {
          bindTenantScope('next');
          return Response.json({ accessToken: 'renewed' });
        }
        attempts.push(sent);
        if (attempts.length === 1) return new Response(null, { status: 401 });
        return Response.json({ documentId: 'accepted', deduplicated: false, status: 'PENDING' });
      }),
    );
    const file = new File(['原始文档'], 'notes.txt', { type: 'text/plain' });
    const uploaded = await uploadDocument({ knowledgeBaseId: 'kb', file });
    expect(uploaded.documentId).toBe('accepted');
    expect(attempts.map((sent) => sent.headers.get('authorization'))).toEqual([
      'Bearer expired',
      'Bearer renewed',
    ]);
    for (const sent of attempts) {
      expect(new URL(sent.url).pathname).toBe('/v1/knowledge-bases/kb/documents');
      expect(sent.headers.get('x-tenant-id')).toBe('initial');
      expect(sent.credentials).toBe('include');
      const item = (await sent.formData()).get('file');
      expect(item).toBeInstanceOf(File);
      if (!(item instanceof File)) throw new Error('缺少上传文件');
      expect(item.name).toBe('notes.txt');
      expect(await item.text()).toBe('原始文档');
    }
  });

  it('登录凭据错误时保留服务端 401，过期 token 不触发主动续期', async () => {
    setAccessToken('fixture.eyJleHAiOjF9.sig');
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json(
          { error: { code: 'INVALID_CREDENTIALS', message: '邮箱或密码不正确' } },
          { status: 401 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    await expect(apiClient.post('/auth/login', {})).rejects.toMatchObject({
      status: 401,
      code: 'INVALID_CREDENTIALS',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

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
