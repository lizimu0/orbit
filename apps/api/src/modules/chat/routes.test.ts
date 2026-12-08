import { type SseEvent, sseEventSchema } from '@orbit/contracts';
import type { TenantTx } from '@orbit/db';
import type { LlmGateway } from '@orbit/llm';
import { createRetriever } from '@orbit/rag';
import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chatRoutes } from './routes.js';
import { __setChatDepsForTests, runChat } from './service.js';

const { tx, release } = vi.hoisted(() => ({
  tx: {
    apiKey: { findUnique: vi.fn(), updateMany: vi.fn() },
    project: { findFirst: vi.fn() },
    knowledgeBase: { count: vi.fn() },
    conversation: { findFirst: vi.fn(), create: vi.fn() },
    message: { create: vi.fn() },
    run: { create: vi.fn(), update: vi.fn() },
    usageEvent: { createMany: vi.fn() },
  },
  release: vi.fn(),
}));

vi.mock('@orbit/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@orbit/db')>()),
  withTenant: async (_tenant: string, run: (client: unknown) => unknown) => run(tx),
  withBypass: async (run: (client: unknown) => unknown) => run(tx),
}));
vi.mock('../../lib/env.js', () => ({
  env: { LOG_LEVEL: 'silent', COOKIE_DOMAIN: 'localhost' },
  isDevelopment: false,
  isProduction: false,
}));
vi.mock('../../lib/tenant-rate-limit.js', () => ({ assertTenantRateLimit: async () => undefined }));
vi.mock('../../lib/quota-hold.js', () => ({ holdQuota: async () => ({ release }) }));

const stream = vi.fn<LlmGateway['stream']>();
const model = {
  alias: 'smart',
  model: 'model',
  provider: 'openai',
  credentialLabel: 'platform',
} as const;
const context = { tenantId: 'tenant', projectId: 'project', apiKeyId: 'key' };
const messages = [{ role: 'user' as const, content: '你好' }];

function buildServer() {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.register(chatRoutes);
  return app;
}

let app: ReturnType<typeof buildServer>;

beforeEach(() => {
  app = buildServer();
  tx.apiKey.findUnique.mockResolvedValue({
    id: 'key',
    tenantId: 'tenant',
    projectId: 'project',
    scopes: ['chat:write'],
    status: 'ACTIVE',
    expiresAt: null,
    tenant: { status: 'ACTIVE' },
  });
  tx.project.findFirst.mockResolvedValue({ id: 'project' });
  tx.knowledgeBase.count.mockResolvedValue(1);
  tx.conversation.findFirst.mockResolvedValue(null);
  tx.conversation.create.mockResolvedValue({ id: 'new-conversation' });
  tx.message.create.mockImplementation(async ({ data }) => ({ id: data.id ?? 'user-message' }));
  tx.run.create.mockResolvedValue({ id: 'run' });
  stream.mockImplementation(async function* () {
    yield { type: 'text', delta: '回答', ...model };
    yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 2 }, ...model };
  });
  const retriever = createRetriever({ embedQuery: async () => [] });
  vi.spyOn(retriever, 'retrieve').mockResolvedValue([]);
  __setChatDepsForTests({
    tenantRunner: async (_tenant, run) => run(tx as unknown as TenantTx),
    priceResolver: async () => ({ inputPerMtok: 1, outputPerMtok: 2 }),
    retriever,
    gateway: {
      stream,
      listAliases: () => ['smart'],
      complete: vi.fn(),
      embed: vi.fn().mockRejectedValue(new Error('embedding unavailable')),
    },
  });
});

afterEach(async () => {
  __setChatDepsForTests(null);
  await app.close();
});

const chat = (payload: Record<string, unknown>) =>
  app.inject({
    method: 'POST',
    url: '/chat',
    headers: { authorization: 'Bearer orb_sk_test' },
    payload: { messages, stream: false, ...payload },
  });

describe('问答会话', () => {
  it('非流式可复用本项目当前身份的会话，返回落库 ID，历史传给模型一次', async () => {
    tx.conversation.findFirst.mockResolvedValue({ id: 'existing' });
    const history = [
      ...messages,
      { role: 'assistant' as const, content: '第一轮回答' },
      { role: 'user' as const, content: '继续' },
    ];
    const response = await chat({ conversationId: 'existing', messages: history });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      conversationId: 'existing',
      runId: 'run',
      messageId: 'run-assistant',
      content: '回答',
    });
    expect(tx.conversation.findFirst).toHaveBeenCalledWith({
      where: {
        id: 'existing',
        tenantId: 'tenant',
        projectId: 'project',
        userId: null,
        metadata: { path: ['apiKeyId'], equals: 'key' },
      },
      select: { id: true },
    });
    expect(tx.conversation.create).not.toHaveBeenCalled();
    expect(stream.mock.calls[0]?.[1].messages.slice(1)).toEqual(history);
    expect(tx.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          id: 'run-assistant',
          conversationId: 'existing',
          role: 'ASSISTANT',
        }),
      }),
    );
  });

  it('传入不可见会话时流式 start 返回新建的会话 ID，原有事件仍兼容', async () => {
    const response = await chat({ conversationId: 'unavailable', stream: true });
    expect(response.statusCode).toBe(200);
    const firstData = response.body.split('\n')[1]?.slice('data: '.length) ?? '';
    expect(sseEventSchema.parse(JSON.parse(firstData))).toEqual({
      type: 'start',
      runId: 'run',
      messageId: 'run-assistant',
      conversationId: 'new-conversation',
    });
    expect(sseEventSchema.safeParse({ type: 'start', runId: 'r', messageId: 'm' }).success).toBe(
      true,
    );
    expect(tx.conversation.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          tenantId: 'tenant',
          projectId: 'project',
          metadata: { apiKeyId: 'key' },
        }),
      }),
    );
  });
});

describe('问答终态', () => {
  it.each([false, true])(
    '上游失败返回 502 并记录 FAILED，即使先有降级提示或正文（有正文=%s）',
    async (partial) => {
      stream.mockImplementation(async function* () {
        if (partial) yield { type: 'text', delta: '部分正文', ...model };
        throw new Error('private upstream detail');
      });
      const response = await chat({ knowledgeBaseIds: ['kb'] });
      expect(response.statusCode).toBe(502);
      expect(response.json().error.code).toBe('PROVIDER_ERROR');
      expect(response.body).not.toContain('private upstream detail');
      expect(tx.run.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'FAILED', errorCode: 'PROVIDER_ERROR' }),
        }),
      );
      if (partial) expect(tx.usageEvent.createMany).toHaveBeenCalled();
      expect(release).toHaveBeenCalledOnce();
    },
  );

  it('检索降级仍允许正常回答完成', async () => {
    const response = await chat({ knowledgeBaseIds: ['kb'] });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      content: '回答',
      citations: [],
      conversationId: 'new-conversation',
    });
    expect(tx.run.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'SUCCEEDED' }) }),
    );
  });

  it('客户端取消而上游正常结束迭代时仍记录 CANCELLED，保留用量', async () => {
    const controller = new AbortController();
    stream.mockImplementation(async function* () {
      yield { type: 'text', delta: '部分正文', ...model };
      controller.abort();
    });
    const events: SseEvent[] = [];
    for await (const event of runChat(
      { messages, stream: true, route: 'smart', knowledgeBaseIds: [] },
      context,
      controller.signal,
    )) {
      events.push(event);
    }
    expect(events).toContainEqual(expect.objectContaining({ type: 'error', code: 'ABORTED' }));
    expect(events.map((event) => event.type)).not.toContain('done');
    expect(tx.run.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'CANCELLED', errorCode: 'ABORTED' }),
      }),
    );
    expect(tx.usageEvent.createMany).toHaveBeenCalled();
  });
});
