import { randomUUID } from 'node:crypto';
import { HEADERS } from '@orbit/config';
import type { FastifyPluginAsync } from 'fastify';
import fp from 'fastify-plugin';
import { runWithRequestContext, getRequestContext } from '../lib/context.js';

/**
 * 请求上下文插件。
 *
 * 做三件事：
 * 1. 生成 / 沿用 requestId（优先用上游网关传来的 `x-request-id`，便于链路追踪）；
 * 2. 用 AsyncLocalStorage 把 requestId 暴露给 logger / service，不污染函数签名；
 * 3. 响应头回写 `x-request-id`，让前端报错时能直接给出排障 id。
 *
 * ⚠️ 必须用回调式 hook 并在 `run()` 内部调用 `done()`：
 * 若写成 `async (req) => { storage.run(...) }`，ALS 上下文在 hook 返回后即丢失，
 * 后续 handler 拿不到 store。
 */
const requestContextPlugin: FastifyPluginAsync = async (fastify) => {
  fastify.decorateRequest('requestId', '');

  fastify.addHook('onRequest', (request, reply, done) => {
    const incoming = request.headers[HEADERS.REQUEST_ID];
    const requestId =
      typeof incoming === 'string' && incoming.trim().length > 0
        ? incoming.trim().slice(0, 128)
        : randomUUID();

    request.requestId = requestId;
    reply.header(HEADERS.REQUEST_ID, requestId);

    runWithRequestContext({ requestId }, () => done());
  });

  // 访问日志：带上 requestId / tenantId / userId，敏感字段由 logger 的 redact 兜底
  fastify.addHook('onResponse', (request, reply, done) => {
    const context = getRequestContext();
    request.log.info(
      {
        requestId: request.requestId,
        method: request.method,
        url: request.url,
        statusCode: reply.statusCode,
        durationMs: Number(reply.elapsedTime.toFixed(1)),
        ...(context?.tenantId ? { tenantId: context.tenantId } : {}),
        ...(context?.userId ? { userId: context.userId } : {}),
      },
      'request completed',
    );
    done();
  });
};

export default fp(requestContextPlugin, {
  name: 'request-context',
  fastify: '5.x',
});
