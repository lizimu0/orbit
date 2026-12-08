import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { trustProxyHops } from './trust-proxy.js';

it.each([
  [0, '192.0.2.1'],
  [1, '192.0.2.2'],
  [2, '192.0.2.3'],
] as const)('%i 层可信代理时，request.ip 取第一处未受信的地址', async (count, expected) => {
  const app = Fastify({ trustProxy: trustProxyHops(count) });
  app.get('/', (request) => request.ip);
  try {
    const response = await app.inject({
      url: '/',
      remoteAddress: '192.0.2.1',
      headers: { 'x-forwarded-for': '192.0.2.4, 192.0.2.3, 192.0.2.2' },
    });
    expect(response.body).toBe(expected);
  } finally {
    await app.close();
  }
});
