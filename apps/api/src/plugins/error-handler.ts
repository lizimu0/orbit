import type { FastifyError, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { ZodError } from 'zod';
import { type AppError, isAppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

/**
 * 全局错误处理。
 *
 * 对外统一结构（前端只认这一个形状）：
 *   { error: { code, message, details?, requestId } }
 *
 * 原则：
 * - 5xx 的 message 不把内部细节透出去（堆栈只进日志）；
 * - 4xx 保留业务文案与 details（字段级错误）；
 * - 任何响应都带 requestId，用户报障时能直接定位日志。
 */

interface ErrorBody {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
    requestId: string;
  };
}

function buildBody(
  requestId: string,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): ErrorBody {
  return {
    error: {
      code,
      message,
      ...(details ? { details } : {}),
      requestId,
    },
  };
}

/** 把 zod 的 issue 列表压成前端好用的字段映射 */
function zodDetails(error: ZodError): Record<string, unknown> {
  return {
    issues: error.issues.map((issue) => ({
      path: issue.path.join('.'),
      code: issue.code,
      message: issue.message,
    })),
  };
}

/** Fastify 内置错误（body 解析失败、payload 过大、限流等）的状态码映射 */
function statusToCode(statusCode: number): string {
  switch (statusCode) {
    case 400:
      return 'BAD_REQUEST';
    case 401:
      return 'UNAUTHORIZED';
    case 403:
      return 'FORBIDDEN';
    case 404:
      return 'NOT_FOUND';
    case 405:
      return 'METHOD_NOT_ALLOWED';
    case 408:
      return 'REQUEST_TIMEOUT';
    case 409:
      return 'CONFLICT';
    case 413:
      return 'PAYLOAD_TOO_LARGE';
    case 415:
      return 'UNSUPPORTED_MEDIA_TYPE';
    case 422:
      return 'UNPROCESSABLE_ENTITY';
    case 429:
      return 'TOO_MANY_REQUESTS';
    case 503:
      return 'SERVICE_UNAVAILABLE';
    default:
      return statusCode >= 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR';
  }
}

/**
 * 判断是否为「数据库不可达」类错误。
 *
 * 覆盖 Prisma 的几种初始化/连接错误：
 *   - PrismaClientInitializationError（连不上）
 *   - PrismaClientRustPanicError（引擎崩溃）
 *   - 带 P1001/P1002/P1008/P1017 错误码的
 *
 * 注意：**不覆盖** PrismaClientKnownRequestError 的业务错误
 * （如 P2002 唯一约束冲突）—— 那些应由调用方转成 4xx。
 */
function isDatabaseUnavailable(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;

  const name = (error as { name?: string }).name ?? '';
  if (name === 'PrismaClientInitializationError') return true;
  if (name === 'PrismaClientRustPanicError') return true;

  const code = (error as { code?: string }).code ?? '';
  // P1001 无法连接 / P1002 连接超时 / P1008 操作超时 / P1017 连接被关闭
  if (['P1001', 'P1002', 'P1008', 'P1017'].includes(code)) return true;

  const message = (error as { message?: string }).message ?? '';
  return /Can't reach database server|ECONNREFUSED.*5432|Connection terminated/i.test(message);
}

/**
 * 判断是否为数据库连接池或事务获取超时（瞬时过载，客户端可按 Retry-After 退避重试）。
 *
 * - P2024：Timed out fetching a new connection from the connection pool
 * - P2028：Transaction API error（并发占满连接池导致在超时前无法开启事务）
 *
 * ⚠️ 压测发现（docs/10 §6 #3）：此前这类错误落入 500 兜底分支，没有 Retry-After，
 *   还会以 error 级别刷满完整堆栈。改为 503 + Retry-After，日志降为 warn。
 */
export function isDatabasePoolTimeout(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: string }).code ?? '';
  return code === 'P2024' || code === 'P2028';
}

const errorHandlerPlugin: FastifyPluginAsync = async (fastify) => {
  fastify.setErrorHandler((error: FastifyError | AppError | ZodError, request, reply) => {
    const requestId = request.requestId ?? 'unknown';

    // 2) 业务错误：直接按定义输出
    if (isAppError(error)) {
      request.log.warn({ requestId, code: error.code, err: error.message }, 'business error');
      return reply
        .status(error.httpStatus)
        .send(buildBody(requestId, error.code, error.message, error.details));
    }

    // 2.5) 数据库不可达：归一化为 503，且**不泄露连接信息**
    //
    // 为什么必须单独处理：
    //   Prisma 的 PrismaClientInitializationError 会带上
    //   「Can't reach database server at 10.0.1.5:5432」这类信息。
    //   直接走兜底分支会返回 500 并把这段写进日志/响应——
    //   对内网地址是无意的信息泄露，对用户则是「服务崩了」而非「稍后重试」。
    //
    //   503 + Retry-After 才是正确语义：依赖故障、可恢复。
    if (isDatabaseUnavailable(error)) {
      request.log.error(
        { requestId, err: error instanceof Error ? error.name : String(error) },
        '数据库不可达',
      );
      return reply
        .status(503)
        .header('retry-after', '5')
        .send(buildBody(requestId, 'SERVICE_UNAVAILABLE', '服务暂时不可用，请稍后重试'));
    }

    // 2.6) 数据库连接池/事务获取超时：同样归为 503 + Retry-After，日志降为 warn（docs/10 §6 #3）
    if (isDatabasePoolTimeout(error)) {
      const prismaCode = (error as { code?: string }).code;
      request.log.warn(
        { requestId, prismaCode, method: request.method, url: request.url },
        '数据库连接池繁忙，请求超时',
      );
      return reply
        .status(503)
        .header('retry-after', '5')
        .send(buildBody(requestId, 'SERVICE_UNAVAILABLE', '服务繁忙，请稍后重试'));
    }

    // 3) zod 校验错误（service 内显式 parse 抛出的）
    if (error instanceof ZodError) {
      request.log.warn({ requestId, issues: error.issues.length }, 'validation error');
      return reply
        .status(422)
        .send(buildBody(requestId, 'VALIDATION_FAILED', '请求数据校验失败', zodDetails(error)));
    }

    // 4) Fastify 路由 schema 校验失败。
    //    插件是 fastify-type-provider-zod，它把 zod 错误包装成 Fastify 的 validation 数组
    //    （statusCode=400、error.validation 存在）。这里统一收敛成 422 VALIDATION_FAILED，
    //    并把 Fastify 的 keyword/instancePath 结构压平成与 zod 分支一致的 { path, code, message }，
    //    否则前端要同时处理两种错误结构——这是 ADR-012 明确要避免的。
    if (error.validation) {
      const issues = error.validation.map(
        (item: { instancePath?: string; keyword?: string; message?: string }) => ({
          path: (item.instancePath ?? '').replace(/^\//, '').replace(/\//g, '.'),
          code: item.keyword ?? 'invalid',
          message: item.message ?? '校验失败',
        }),
      );
      request.log.warn({ requestId, issues: issues.length }, 'schema validation failed');
      return reply
        .status(422)
        .send(buildBody(requestId, 'VALIDATION_FAILED', '请求数据校验失败', { issues }));
    }

    // 5) 其余 Fastify 自身错误：带 statusCode 且 < 500 的按原状态码返回
    const statusCode = typeof error.statusCode === 'number' ? error.statusCode : 500;
    if (statusCode >= 400 && statusCode < 500) {
      const details: Record<string, unknown> = {};
      // 限流插件会把重试时间挂在 error 上（不在 FastifyError 类型里）
      const retryAfter = (error as unknown as { retryAfter?: unknown }).retryAfter;
      if (typeof retryAfter === 'number') {
        details.retryAfter = retryAfter;
      }
      request.log.warn({ requestId, code: error.code, statusCode }, 'request rejected');
      return reply
        .status(statusCode)
        .send(
          buildBody(
            requestId,
            statusToCode(statusCode),
            error.message,
            Object.keys(details).length > 0 ? details : undefined,
          ),
        );
    }

    // 4) 其余一律 500，堆栈只进日志
    logger.error(
      {
        requestId,
        err: error,
        method: request.method,
        url: request.url,
        ...(request.tenantId ? { tenantId: request.tenantId } : {}),
      },
      'unhandled error',
    );
    return reply
      .status(500)
      .send(buildBody(requestId, 'INTERNAL_ERROR', '服务器内部错误，请稍后重试'));
  });

  fastify.setNotFoundHandler((request: FastifyRequest, reply: FastifyReply) => {
    return reply
      .status(404)
      .send(
        buildBody(
          request.requestId ?? 'unknown',
          'NOT_FOUND',
          `路由不存在：${request.method} ${request.url}`,
        ),
      );
  });
};

export default fp(errorHandlerPlugin, {
  name: 'error-handler',
  fastify: '5.x',
});
