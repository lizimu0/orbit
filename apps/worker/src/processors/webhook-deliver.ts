import { createHmac, timingSafeEqual } from 'node:crypto';
import { withTenant } from '@orbit/db';
import type { Job } from 'bullmq';
import { logger } from '../logger.js';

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

export function signPayload(secret: string, timestamp: number, rawBody: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

/** 常量时间比较，防时序侧信道 */
function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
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
    log.error({ err: error }, '签名密钥解密失败（主密钥变更？）');
    await markDelivery(tenantId, deliveryId, {
      status: 'DEAD',
      attempts: delivery.attempts,
      responseBody: '签名密钥不可用',
    });
    return;
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const rawBody = JSON.stringify(delivery.payload);
  const signature = signPayload(secret, timestamp, rawBody);
  const attempts = delivery.attempts + 1;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DELIVERY_TIMEOUT_MS);

    const response = await fetch(delivery.endpoint.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'Orbit-Webhooks/1.0',
        'x-orbit-event': delivery.event,
        'x-orbit-delivery': delivery.id,
        'x-orbit-signature': `t=${timestamp},v1=${signature}`,
      },
      body: rawBody,
      signal: controller.signal,
    }).finally(() => clearTimeout(timer));

    const responseBody = (await response.text().catch(() => '')).slice(0, MAX_RESPONSE_SNIPPET);

    // 2xx 成功；410 Gone 表示端点主动废弃 → 直接死信，不再重试
    if (response.ok) {
      log.info({ status: response.status, attempts }, 'webhook 投递成功');
      await markDelivery(tenantId, deliveryId, {
        status: 'SUCCEEDED',
        attempts,
        responseCode: response.status,
        responseBody,
      });
      return;
    }

    if (response.status === 410) {
      log.warn('端点返回 410 Gone，标记为死信');
      await markDelivery(tenantId, deliveryId, {
        status: 'DEAD',
        attempts,
        responseCode: response.status,
        responseBody,
      });
      return;
    }

    // 其它非 2xx：抛错让 BullMQ 走重试（退避由队列配置决定）
    await markDelivery(tenantId, deliveryId, {
      status: attempts >= 8 ? 'DEAD' : 'PENDING',
      attempts,
      responseCode: response.status,
      responseBody,
      ...(attempts < 8 ? { nextRetryAt: new Date(Date.now() + backoffMs(attempts)) } : {}),
    });

    throw new Error(`webhook 投递失败：HTTP ${response.status}`);
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      log.warn({ attempts }, 'webhook 投递超时');
      await markDelivery(tenantId, deliveryId, {
        status: attempts >= 8 ? 'DEAD' : 'PENDING',
        attempts,
        responseBody: `请求超时（${DELIVERY_TIMEOUT_MS}ms）`,
        ...(attempts < 8 ? { nextRetryAt: new Date(Date.now() + backoffMs(attempts)) } : {}),
      });
      throw error;
    }
    throw error;
  }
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
