import { timingSafeEqual } from 'node:crypto';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { signPayload, withTenant } from '@orbit/db';
import type { Job } from 'bullmq';
import { logger } from '../logger.js';
import { SsrfError, vetUrl } from './ssrf-guard.js';

/**
 * Webhook 投递。
 *
 * 签名方案（与 Stripe 同款思路，客户端好实现）：
 *   header: X-Orbit-Signature: t=<unix秒>,v1=<hex>
 *   待签串: `${t}.${rawBody}`
 *   v1 = HMAC-SHA256(secret, 待签串)
 *
 * 为什么要带时间戳：防重放。接收方应拒绝 `|now - t| > 300` 的请求。
 * 为什么要签原始字节而不是解析后的对象：JSON 重新序列化会改变键序/空格，
 * 两端算出不同签名——这是 Webhook 集成最常见的坑。
 */

export interface WebhookDeliverJob {
  deliveryId: string;
  tenantId: string;
}

const DELIVERY_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_SNIPPET = 500;
const MAX_DELIVERY_ATTEMPTS = 8;

// 签名算法由 @orbit/db 提供（与接收方验证函数成对存在）。
// 不在这里重复实现：两份实现会让「算法漂移」变成可能，
// 而那类 bug 的表现是「所有 webhook 验签失败」。
export { signPayload };

/** 常量时间比较，防时序侧信道 */
function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export async function requestWebhook(
  endpoint: string,
  headers: Record<string, string>,
  body: string,
  production: boolean,
): Promise<{ status: number; body: string }> {
  let target: URL;
  try {
    target = new URL(endpoint);
  } catch {
    throw new SsrfError('Webhook URL 无效');
  }
  const loopback = !production && ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname);
  if (target.username || target.password || (target.protocol !== 'https:' && !loopback)) {
    throw new SsrfError('Webhook 目标必须是公开 HTTPS 地址');
  }

  const { url, resolvedIps } = await vetUrl(endpoint, { allowPrivateNetwork: loopback });
  if (loopback && resolvedIps.some((ip) => ip !== '::1' && !ip.startsWith('127.'))) {
    throw new SsrfError('Webhook 本地调试地址必须解析到回环接口');
  }

  // Keep the original hostname for TLS and Host, while dialing only vetted addresses.
  const addresses = resolvedIps.map((address) => ({ address, family: isIP(address) }));
  const lookup: LookupFunction = (_hostname, options, callback) => {
    const selected = addresses.filter(({ family }) => !options.family || options.family === family);
    if (options.all && selected.length) {
      callback(null, selected);
    } else if (selected[0]) {
      callback(null, selected[0].address, selected[0].family);
    } else {
      callback(new Error('No vetted Webhook address matches the requested family'), '');
    }
  };

  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const request = send(
      url,
      {
        method: 'POST',
        headers,
        agent: false,
        lookup,
        signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      },
      resolve,
    );
    request.once('error', reject);
    request.end(body);
  });

  // Native HTTP does not follow redirects. Read only a bounded diagnostic snippet.
  const chunks: Buffer[] = [];
  let remaining = MAX_RESPONSE_SNIPPET;
  for await (const value of response) {
    const chunk = Buffer.from(value).subarray(0, remaining);
    chunks.push(chunk);
    remaining -= chunk.length;
    if (remaining === 0) break;
  }
  return { status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') };
}

export async function webhookDeliverProcessor(job: Job<WebhookDeliverJob>): Promise<void> {
  const { deliveryId, tenantId } = job.data;
  const log = logger.child({ jobId: job.id, deliveryId, tenantId });

  // 读取待投递记录与端点配置（含加密的签名密钥）
  const delivery = await withTenant(tenantId, async (tx) => {
    const row = await tx.webhookDelivery.findFirst({
      where: { id: deliveryId, tenantId },
      select: {
        id: true,
        event: true,
        payload: true,
        attempts: true,
        status: true,
        endpoint: {
          select: { id: true, url: true, secretCipher: true, isActive: true },
        },
      },
    });
    return row;
  });

  if (!delivery) {
    log.warn('投递记录不存在，跳过');
    return;
  }
  if (delivery.status !== 'PENDING') {
    log.info({ status: delivery.status }, '投递记录非待处理状态，跳过');
    return;
  }
  if (!delivery.endpoint.isActive) {
    log.info('端点已停用，标记为死信');
    await markDelivery(tenantId, deliveryId, { status: 'DEAD', attempts: delivery.attempts });
    return;
  }

  // 解密签名密钥
  let secret: string;
  try {
    const { decryptSecret } = await import('@orbit/crypto');
    secret = decryptSecret(delivery.endpoint.secretCipher, {
      tenantId,
      purpose: 'webhook-secret',
    });
  } catch (error) {
    /**
     * ⚠️ 这是**配置错误**，不是临时故障，所以标 DEAD 而不是重试
     *（重试一万次也不会变好）。
     *
     * 但必须让运维能一眼定位：
     *   - 原因是 MASTER_ENCRYPTION_KEY 与加密时不一致（密钥轮换 / 部署配错）
     *   - 处置方式是重新生成该端点的密钥，而不是"稍后重试"
     *
     * 早期只写「签名密钥不可用」，运维看到这条无从下手 ——
     * 既不知道是密钥问题，也不知道该改什么。
     */
    log.error(
      {
        err: error,
        tenantId,
        deliveryId,
        endpointId: delivery.endpoint.id,
      },
      '签名密钥解密失败：MASTER_ENCRYPTION_KEY 与加密时不一致（密钥轮换或部署配置错误）',
    );
    await markDelivery(tenantId, deliveryId, {
      status: 'DEAD',
      attempts: delivery.attempts,
      responseBody:
        '签名密钥无法解密：MASTER_ENCRYPTION_KEY 与该端点创建时不一致。' +
        '请在管理端删除并重建该 Webhook 端点（重试不会恢复）。',
    });
    return;
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const rawBody = JSON.stringify(delivery.payload);
  const signature = signPayload(secret, timestamp, rawBody);
  const attempts = delivery.attempts + 1;
  const canRetry =
    job.attemptsMade + 1 < (job.opts.attempts ?? 1) && attempts < MAX_DELIVERY_ATTEMPTS;

  let response: Awaited<ReturnType<typeof requestWebhook>>;
  try {
    response = await requestWebhook(
      delivery.endpoint.url,
      {
        'content-type': 'application/json',
        'user-agent': 'Orbit-Webhooks/1.0',
        'x-orbit-event': delivery.event,
        'x-orbit-delivery': delivery.id,
        'x-orbit-signature': `t=${timestamp},v1=${signature}`,
      },
      rawBody,
      process.env.NODE_ENV === 'production',
    );
  } catch (error) {
    const blocked = error instanceof SsrfError && error.code !== 'SSRF_DNS_FAILED';
    const retry = !blocked && canRetry;
    await markDelivery(tenantId, deliveryId, {
      status: retry ? 'PENDING' : 'DEAD',
      attempts,
      responseBody: blocked ? 'Webhook 地址不符合出站策略' : '无法完成 HTTP 请求',
      ...(retry ? { nextRetryAt: new Date(Date.now() + backoffMs(attempts)) } : {}),
    });
    if (retry) throw error;
    return;
  }

  const ok = response.status >= 200 && response.status < 300;
  const retry = !ok && response.status !== 410 && canRetry;
  await markDelivery(tenantId, deliveryId, {
    status: ok ? 'SUCCEEDED' : retry ? 'PENDING' : 'DEAD',
    attempts,
    responseCode: response.status,
    responseBody: response.body,
    ...(retry ? { nextRetryAt: new Date(Date.now() + backoffMs(attempts)) } : {}),
  });
  if (retry) throw new Error(`webhook 投递失败：HTTP ${response.status}`);
}

/** 指数退避：10s, 20s, 40s, ... 上限 1 小时 */
function backoffMs(attempt: number): number {
  return Math.min(10_000 * 2 ** (attempt - 1), 3_600_000);
}

async function markDelivery(
  tenantId: string,
  deliveryId: string,
  data: {
    status: 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'DEAD';
    attempts: number;
    responseCode?: number;
    responseBody?: string;
    nextRetryAt?: Date;
  },
): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    await tx.webhookDelivery.update({
      where: { id: deliveryId },
      data: {
        status: data.status,
        attempts: data.attempts,
        ...(data.responseCode !== undefined ? { responseCode: data.responseCode } : {}),
        ...(data.responseBody !== undefined ? { responseBody: data.responseBody } : {}),
        ...(data.nextRetryAt !== undefined ? { nextRetryAt: data.nextRetryAt } : {}),
      },
    });
  }).catch((error: unknown) => {
    logger.error({ err: error, deliveryId }, '更新投递状态失败');
  });
}

export { safeEqualHex };
