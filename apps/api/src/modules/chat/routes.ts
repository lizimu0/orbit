import type { SseEvent } from '@orbit/contracts';
import { withTenant } from '@orbit/db';
import { estimateTokens } from '@orbit/llm';
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { NotFoundError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { holdQuota } from '../../lib/quota-hold.js';
import {
  authenticate,
  requireScope,
  requireUserId,
  resolveApiKeyProject,
  skipIfApiKey,
} from '../../middleware/auth.js';
import { requireTenantId, requireTenantWrite, resolveTenant } from '../../middleware/tenant.js';
import { chatBodySchema } from './schemas.js';
import {
  assertGatewayConfigured,
  type ChatContext,
  CONTEXT_BUDGET_TOKENS,
  runChat,
} from './service.js';

/**
 * SSE 序列化。
 *
 * 格式（必须严格遵守，前端 EventSource 依赖它）：
 *   event: <type>\n
 *   data: <json>\n
 *   \n            ← 空行表示事件结束
 *
 * 为什么不用 `retry:` 字段：我们不做自动重连——
 * 重连会重新执行一次问答，等于重复计费。前端应显式重试。
 */
function toSseFrame(event: SseEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

/** 指定项目须属于当前租户，未指定则使用第一个活跃项目。 */
async function resolveChatProject(params: {
  tenantId: string;
  requestedProjectId: string | undefined;
  projectScoped: boolean;
  knowledgeBaseIds: string[];
}): Promise<string> {
  const { tenantId, requestedProjectId, projectScoped, knowledgeBaseIds } = params;
  return withTenant(tenantId, async (tx) => {
    const project = await tx.project.findFirst({
      where: {
        tenantId,
        ...(requestedProjectId ? { id: requestedProjectId } : { status: 'ACTIVE' as const }),
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    if (!project) {
      throw new NotFoundError(
        requestedProjectId ? '项目不存在' : '当前租户还没有可用项目，请先创建一个项目',
      );
    }

    if (projectScoped && knowledgeBaseIds.length > 0) {
      const ids = [...new Set(knowledgeBaseIds)];
      const count = await tx.knowledgeBase.count({
        where: { id: { in: ids }, tenantId, projectId: project.id },
      });
      if (count !== ids.length) throw new NotFoundError('知识库不存在');
    }

    return project.id;
  });
}

type ChatInput = Parameters<typeof runChat>[0];

/**
 * 非流式分支：聚合 SSE 事件成完整响应，便于 SDK / 测试使用。
 */
async function handleNonStreamChat(params: {
  body: ChatInput;
  context: ChatContext;
  reply: FastifyReply;
  requestId: string;
}): Promise<FastifyReply> {
  const { body, context, reply, requestId } = params;
  const deltas: string[] = [];
  let start: Extract<SseEvent, { type: 'start' }> | undefined;
  let citations: Extract<SseEvent, { type: 'citations' }>['citations'] = [];
  let usage = { inputTokens: 0, outputTokens: 0 };
  let failure: Extract<SseEvent, { type: 'error' }> | undefined;
  let finished = false;

  for await (const event of runChat(body, context)) {
    switch (event.type) {
      case 'start':
        start = event;
        break;
      case 'token':
        deltas.push(event.delta);
        break;
      case 'citations':
        citations = event.citations;
        break;
      case 'usage':
        usage = { inputTokens: event.inputTokens, outputTokens: event.outputTokens };
        break;
      case 'error':
        if (event.code !== 'RETRIEVAL_DEGRADED') failure = event;
        break;
      case 'done':
        finished = true;
        break;
    }
  }

  // 非流式接口承诺完整回答，收到部分 token 后中断也要让调用方知道失败。
  if (failure || !finished || !start?.conversationId) {
    return reply.status(502).send({
      error: {
        code: failure?.code ?? 'INCOMPLETE_RESPONSE',
        message: failure?.message ?? '模型服务未返回完整回答',
        requestId,
      },
    });
  }

  return reply.status(200).send({
    runId: start.runId,
    conversationId: start.conversationId,
    messageId: start.messageId,
    content: deltas.join(''),
    citations,
    usage,
  });
}

/**
 * 流式分支：把「客户端断开」经 AbortController 传给上游，
 * 否则生成会继续烧 token。
 */
async function handleStreamChat(params: {
  body: ChatInput;
  context: ChatContext;
  reply: FastifyReply;
  tenantId: string;
}): Promise<FastifyReply> {
  const { body, context, reply, tenantId } = params;
  const controller = new AbortController();
  reply.raw.once('close', () => {
    if (!reply.raw.writableEnded) {
      controller.abort();
    }
  });

  for (const [name, value] of Object.entries(reply.getHeaders())) {
    if (value !== undefined) reply.raw.setHeader(name, value);
  }
  reply.hijack();
  reply.raw.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    // 关闭 nginx 等反代的缓冲，否则 token 会攒着一次性下发（流式失去意义）
    'x-accel-buffering': 'no',
  });

  let finished = false;

  try {
    for await (const event of runChat(body, context, controller.signal)) {
      if (reply.raw.destroyed) continue;
      reply.raw.write(toSseFrame(event));
      if (event.type === 'done') finished = true;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error({ err: message, tenantId }, '问答流异常');
    // 流已开始，不能再改状态码；只能用 SSE 事件告知
    if (!reply.raw.destroyed) {
      reply.raw.write(
        toSseFrame({ type: 'error', code: 'INTERNAL_ERROR', message: '服务内部错误' }),
      );
    }
  } finally {
    if (!reply.raw.destroyed) {
      reply.raw.end();
    }
  }

  if (!finished && !reply.raw.destroyed) {
    logger.warn({ tenantId }, '问答流未正常结束');
  }

  // 已手动接管 response，告诉 Fastify 不要再发送
  return reply;
}

export const chatRoutes: FastifyPluginAsync = async (app) => {
  const router = app.withTypeProvider<ZodTypeProvider>();

  router.post(
    '/chat',
    {
      preHandler: [
        authenticate,
        skipIfApiKey(resolveTenant),
        skipIfApiKey(requireTenantWrite),
        requireScope('chat:write'),
      ],
      schema: {
        tags: ['chat'],
        summary: '问答（默认流式 SSE）',
        description:
          '给定 knowledgeBaseIds 时走 RAG：先检索，citations 事件在正文之前下发。\n\n' +
          'SSE start 和非流式响应提供 conversationId，后续请求可使用该 ID 继续会话。\n' +
          'SSE 事件顺序：start → (citations | error:RETRIEVAL_DEGRADED) → token* → usage? → done\n' +
          '流中断时发 error 事件且不发 done——不会自动重试，避免重复计费。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: chatBodySchema,
      },
      config: {
        // 问答比普通接口贵得多：单独收紧限流
        rateLimit: { max: 30, timeWindow: '1 minute' },
      },
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request);
      const apiKeyId = request.auth?.apiKeyId;

      // 先确认网关可用：缺 Key 时立刻 503，而不是流到一半才崩
      assertGatewayConfigured();

      // 配额校验必须在调用模型**之前**：
      // 放在之后等于「先烧钱再告诉用户超额」，既浪费算力又体验更差。
      // 预估用 estimateTokens（保守高估），因为调用前拿不到精确 token 数。
      // 指定了知识库时还要加上检索上下文和查询嵌入，否则额度边缘的请求能绕过。
      const promptTokens = request.body.messages.reduce(
        (sum, message) => sum + estimateTokens(message.content),
        0,
      );
      const query = [...request.body.messages].reverse().find((message) => message.role === 'user');
      const retrievalTokens =
        request.body.knowledgeBaseIds.length > 0
          ? CONTEXT_BUDGET_TOKENS + estimateTokens(query?.content ?? '')
          : 0;
      const estimatedTokens = promptTokens + (request.body.maxTokens ?? 1024) + retrievalTokens;
      const hold = await holdQuota(tenantId, estimatedTokens);
      try {
        return await runChatRequest();
      } finally {
        await hold.release();
      }

      async function runChatRequest() {
        const projectId = await resolveChatProject({
          tenantId,
          requestedProjectId: resolveApiKeyProject(request, request.body.projectId),
          projectScoped: request.apiKeyProjectId !== undefined,
          knowledgeBaseIds: request.body.knowledgeBaseIds,
        });
        const actor = apiKeyId ? { apiKeyId } : { userId: requireUserId(request) };
        const context: ChatContext = { tenantId, projectId, ...actor };

        const wantsStream = request.body.stream !== false;
        return wantsStream
          ? handleStreamChat({ body: request.body, context, reply, tenantId })
          : handleNonStreamChat({
              body: request.body,
              context,
              reply,
              requestId: request.requestId,
            });
      }
    },
  );
};
