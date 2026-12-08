import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import errorHandlerPlugin, { isDatabasePoolTimeout } from './error-handler.js';

vi.mock('../lib/logger.js', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

describe('isDatabasePoolTimeout', () => {
  it('识别 Prisma 连接池超时（P2024）与事务获取超时（P2028）', () => {
    expect(isDatabasePoolTimeout({ code: 'P2024' })).toBe(true);
    expect(isDatabasePoolTimeout({ code: 'P2028' })).toBe(true);
  });

  it('不误伤业务唯一约束错误（P2002）或连接不可达错误（P1001）', () => {
    expect(isDatabasePoolTimeout({ code: 'P2002' })).toBe(false);
    expect(isDatabasePoolTimeout({ code: 'P1001' })).toBe(false);
    expect(isDatabasePoolTimeout(null)).toBe(false);
    expect(isDatabasePoolTimeout(new Error('boom'))).toBe(false);
  });
});

describe('errorHandlerPlugin：连接池超时归为 503 + Retry-After + warn 日志', () => {
  it.each([
    ['P2024', 'Timed out fetching a new connection from the connection pool (host=10.0.0.5:5432)'],
    ['P2028', 'Transaction API error: Unable to start a transaction in the given time.'],
  ] as const)('%s 返回 503 + Retry-After 且不泄露内部信息', async (code, message) => {
    const warn = vi.fn();
    const error = vi.fn();
    const app = Fastify({ logger: false });
    await app.register(errorHandlerPlugin);
    app.addHook('onRequest', async (request) => {
      request.requestId = 'req_pool_test';
      request.log = { ...request.log, warn, error } as typeof request.log;
    });
    app.get('/pool-test', async () => {
      const err = new Error(message) as Error & { code: string };
      err.code = code;
      throw err;
    });

    try {
      const res = await app.inject({ method: 'GET', url: '/pool-test' });
      expect(res.statusCode).toBe(503);
      expect(res.headers['retry-after']).toBe('5');
      const body = res.json() as { error: { code: string; message: string; requestId: string } };
      expect(body.error.code).toBe('SERVICE_UNAVAILABLE');
      expect(body.error.requestId).toBe('req_pool_test');
      expect(body.error.message).not.toContain('10.0.0.5');
      expect(body.error.message).not.toContain('Transaction API');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(error).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});
