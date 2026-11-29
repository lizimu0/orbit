import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { TenantTx } from './tenant-context.js';
import { broadcastEvent, hasSubscribers, verifySignature } from './webhook-broadcast.js';
import { WEBHOOK_EVENT_NAMES } from './webhook-events.js';

/**
 * Webhook 广播与签名验证测试。
 *
 * 两个重点：
 *   1. **签名必须两端一致**：worker 用 node:crypto 生成，接收方用 Web Crypto 验证。
 *      算法/待签串/编码有一处不同，所有投递都会验签失败——这类 bug 在生产里
 *      表现为「webhook 全部失败」，极难从日志看出原因。
 *   2. **事件扇出的正确性**：订阅过滤、空 events 语义、无订阅者时零开销。
 *
 * ⚠️ 注意这里**刻意不 import @orbit/config**：
 *    db 包不该依赖应用层配置（依赖方向倒置）。
 *    一致性校验改为读源码文本比对。
 */

const here = dirname(fileURLToPath(import.meta.url));

// 复刻 worker 的签名实现（apps/worker/src/processors/webhook-deliver.ts）
function signPayload(secret: string, timestamp: number, rawBody: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

describe('签名：worker 生成 ↔ 接收方验证必须一致', () => {
  const secret = 'whsec_test_secret_1234567890';
  const body = JSON.stringify({ id: 'evt_1', type: 'run.succeeded', data: { runId: 'r1' } });
  const now = 1_700_000_000;

  it('正确签名能通过验证（跨实现一致）', async () => {
    const ts = now;
    const signature = signPayload(secret, ts, body);

    const valid = await verifySignature({
      secret,
      rawBody: body,
      signatureHeader: `t=${ts},v1=${signature}`,
      nowSeconds: now,
    });

    expect(valid).toBe(true);
  });

  it('body 被篡改后验证失败（这是签名存在的全部意义）', async () => {
    const ts = now;
    const signature = signPayload(secret, ts, body);
    const tampered = body.replace('r1', 'r2');

    const valid = await verifySignature({
      secret,
      rawBody: tampered,
      signatureHeader: `t=${ts},v1=${signature}`,
      nowSeconds: now,
    });

    expect(valid).toBe(false);
  });

  it('密钥不对时验证失败', async () => {
    const ts = now;
    const signature = signPayload(secret, ts, body);

    const valid = await verifySignature({
      secret: 'whsec_wrong_key',
      rawBody: body,
      signatureHeader: `t=${ts},v1=${signature}`,
      nowSeconds: now,
    });

    expect(valid).toBe(false);
  });

  it('时间戳被改动后验证失败（签名覆盖了时间戳）', async () => {
    const ts = now;
    const signature = signPayload(secret, ts, body);

    // 把时间戳改到容忍范围内但不同：签名对不上
    const valid = await verifySignature({
      secret,
      rawBody: body,
      signatureHeader: `t=${ts + 60},v1=${signature}`,
      nowSeconds: now,
    });

    expect(valid).toBe(false);
  });

  it('超过容忍窗口的旧请求被拒绝（防重放）', async () => {
    const ts = now;
    const signature = signPayload(secret, ts, body);

    // 默认容忍 300 秒。这里过 10 分钟。
    const valid = await verifySignature({
      secret,
      rawBody: body,
      signatureHeader: `t=${ts},v1=${signature}`,
      nowSeconds: now + 600,
    });

    expect(valid).toBe(false);
  });

  it('容忍窗口内的时间偏差仍然通过（时钟漂移场景）', async () => {
    const ts = now;
    const signature = signPayload(secret, ts, body);

    const valid = await verifySignature({
      secret,
      rawBody: body,
      signatureHeader: `t=${ts},v1=${signature}`,
      nowSeconds: now + 120,
    });

    expect(valid).toBe(true);
  });

  it('自定义容忍窗口生效', async () => {
    const ts = now;
    const signature = signPayload(secret, ts, body);

    const valid = await verifySignature({
      secret,
      rawBody: body,
      signatureHeader: `t=${ts},v1=${signature}`,
      toleranceSeconds: 10,
      nowSeconds: now + 60,
    });

    expect(valid).toBe(false);
  });

  it('签名头格式非法时返回 false 而不是抛错', async () => {
    for (const header of ['', 'garbage', 't=abc,v1=def', 'v1=onlysig', 't=123']) {
      await expect(
        verifySignature({ secret, rawBody: body, signatureHeader: header, nowSeconds: now }),
      ).resolves.toBe(false);
    }
  });

  it('签名长度不符时快速返回 false（不泄露时序信息）', async () => {
    const ts = now;
    const valid = await verifySignature({
      secret,
      rawBody: body,
      signatureHeader: `t=${ts},v1=short`,
      nowSeconds: now,
    });
    expect(valid).toBe(false);
  });

  it('中文内容与非 ASCII 字节正确签名（UTF-8 编码一致）', async () => {
    const ts = now;
    const chineseBody = JSON.stringify({ text: '退款政策：七天无理由退货' });
    const signature = signPayload(secret, ts, chineseBody);

    const valid = await verifySignature({
      secret,
      rawBody: chineseBody,
      signatureHeader: `t=${ts},v1=${signature}`,
      nowSeconds: now,
    });

    expect(valid).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 广播扇出（用假 tx）
// ---------------------------------------------------------------------------

interface FakeEndpoint {
  id: string;
  events: string[];
}

interface FakeDelivery {
  id: string;
  tenantId: string;
  endpointId: string;
  event: string;
  payload: unknown;
  status: string;
  attempts: number;
}

function makeFakeTx(endpoints: FakeEndpoint[]): {
  tx: TenantTx;
  deliveries: FakeDelivery[];
} {
  const deliveries: FakeDelivery[] = [];
  let seq = 0;

  const tx = {
    webhookEndpoint: {
      async findMany({
        where,
      }: {
        where: { OR?: Array<{ events?: { has?: string; isEmpty?: boolean } }> };
      }) {
        // 简化的订阅匹配：复刻 broadcastEvent 的 where 语义
        const conditions = where.OR ?? [];
        return endpoints
          .filter((endpoint) => {
            for (const condition of conditions) {
              if (condition.events?.has && endpoint.events.includes(condition.events.has))
                return true;
              if (condition.events?.isEmpty && endpoint.events.length === 0) return true;
            }
            return false;
          })
          .map((endpoint) => ({ id: endpoint.id }));
      },
      async count() {
        return endpoints.length;
      },
    },
    webhookDelivery: {
      async create({ data }: { data: Omit<FakeDelivery, 'id'> }) {
        seq += 1;
        const id = `dl_${seq}`;
        deliveries.push({ id, ...data });
        return { id };
      },
    },
  } as unknown as TenantTx;

  return { tx, deliveries };
}

describe('broadcastEvent：事件扇出', () => {
  const envelope = {
    event: 'document.indexed' as const,
    occurredAt: '2026-01-01T00:00:00.000Z',
    data: { documentId: 'd1' },
  };

  it('为每个订阅端点创建一条投递记录', async () => {
    const { tx, deliveries } = makeFakeTx([
      { id: 'ep1', events: ['document.indexed'] },
      { id: 'ep2', events: ['document.indexed', 'document.failed'] },
    ]);

    const result = await broadcastEvent(tx, 'tA', envelope);

    expect(result.created).toBe(2);
    // id 现在不可读（只能消费），用 size 断言条数 —— 这正是设计意图
    expect(result.pending.size).toBe(2);
    expect(deliveries).toHaveLength(2);
  });

  it('未订阅该事件的端点被跳过', async () => {
    const { tx, deliveries } = makeFakeTx([
      { id: 'ep1', events: ['document.indexed'] },
      { id: 'ep2', events: ['run.succeeded'] },
    ]);

    const result = await broadcastEvent(tx, 'tA', envelope);

    expect(result.created).toBe(1);
    expect(deliveries[0]?.endpointId).toBe('ep1');
  });

  it('enqueueAll 真的逐条入队（数量与 pending.size 一致）', async () => {
    const { tx } = makeFakeTx([
      { id: 'ep1', events: ['document.indexed'] },
      { id: 'ep2', events: ['document.indexed'] },
      { id: 'ep3', events: ['document.indexed'] },
    ]);

    const result = await broadcastEvent(tx, 'tA', envelope);
    const seen: string[] = [];
    const outcome = await result.pending.enqueueAll(async (deliveryId) => {
      seen.push(deliveryId);
    });

    expect(outcome.enqueued).toBe(3);
    expect(outcome.failed).toHaveLength(0);
    expect(seen).toHaveLength(3);
    // 每条 id 都是真实创建出来的投递
    expect(new Set(seen).size).toBe(3);
  });

  it('单条入队失败不中断整批，失败项被收集', async () => {
    /**
     * 这是 `enqueueAll` 的核心价值：一条坏记录不该连累其余投递。
     * 早期调用方各自写 `for ... await ...catch`，行为不一致 ——
     * 有的 catch 后继续，有的直接抛出中断整批。
     */
    const { tx } = makeFakeTx([
      { id: 'ep1', events: ['document.indexed'] },
      { id: 'ep2', events: ['document.indexed'] },
      { id: 'ep3', events: ['document.indexed'] },
    ]);

    const result = await broadcastEvent(tx, 'tA', envelope);
    const attempted: string[] = [];
    const outcome = await result.pending.enqueueAll(async (deliveryId) => {
      attempted.push(deliveryId);
      // 让第二条失败
      if (attempted.length === 2) throw new Error('redis 抖动');
    });

    expect(attempted, '失败后仍继续处理后续条目').toHaveLength(3);
    expect(outcome.enqueued).toBe(2);
    expect(outcome.failed).toHaveLength(1);
    expect(outcome.failed[0]?.error).toBeInstanceOf(Error);
  });

  it('events 为空的端点订阅全部事件（用户期望：不选就是全要）', async () => {
    const { tx, deliveries } = makeFakeTx([{ id: 'ep1', events: [] }]);

    const result = await broadcastEvent(tx, 'tA', envelope);

    expect(result.created).toBe(1);
    expect(deliveries[0]?.event).toBe('document.indexed');
  });

  it('没有订阅者时返回 created=0 且不写任何记录', async () => {
    const { tx, deliveries } = makeFakeTx([{ id: 'ep1', events: ['run.succeeded'] }]);

    const result = await broadcastEvent(tx, 'tA', envelope);

    expect(result.created).toBe(0);
    expect(result.pending.size).toBe(0);
    expect(deliveries).toHaveLength(0);
  });

  it('payload 是快照而不是引用（重试时可复现）', async () => {
    const { tx, deliveries } = makeFakeTx([{ id: 'ep1', events: [] }]);

    await broadcastEvent(tx, 'tA', {
      ...envelope,
      idempotencyKey: 'document:d1:indexed',
      data: { documentId: 'd1', chunkCount: 5 },
    });

    const payload = deliveries[0]?.payload as Record<string, unknown>;
    expect(payload.type).toBe('document.indexed');
    expect(payload.occurredAt).toBe('2026-01-01T00:00:00.000Z');
    expect(payload.idempotencyKey).toBe('document:d1:indexed');
    expect(payload.data).toEqual({ documentId: 'd1', chunkCount: 5 });
    // 有唯一事件 id，便于接收方去重
    expect(typeof payload.id).toBe('string');
  });

  it('投递初始状态为 PENDING、attempts 为 0', async () => {
    const { tx, deliveries } = makeFakeTx([{ id: 'ep1', events: [] }]);

    await broadcastEvent(tx, 'tA', envelope);

    expect(deliveries[0]?.status).toBe('PENDING');
    expect(deliveries[0]?.attempts).toBe(0);
  });
});

describe('hasSubscribers', () => {
  it('有订阅者时返回 true', async () => {
    const { tx } = makeFakeTx([{ id: 'ep1', events: [] }]);
    await expect(hasSubscribers(tx, 'tA', 'document.indexed')).resolves.toBe(true);
  });

  it('无订阅者时返回 false（可据此跳过 payload 构造）', async () => {
    const { tx } = makeFakeTx([]);
    await expect(hasSubscribers(tx, 'tA', 'document.indexed')).resolves.toBe(false);
  });
});

describe('事件定义一致性', () => {
  it('@orbit/config 的 WEBHOOK_EVENTS 必须与本包一致', () => {
    // 这两处刻意分离（db 不该依赖 config），但值必须同步。
    // 不同步的后果：config 里声明的事件永远不会有订阅者匹配上。
    const configSource = readFileSync(
      join(here, '..', '..', 'config', 'src', 'constants.ts'),
      'utf8',
    );

    const block = /export const WEBHOOK_EVENTS = \[([\s\S]*?)\] as const;/.exec(configSource)?.[1];
    expect(block, '未能在 constants.ts 中找到 WEBHOOK_EVENTS 定义').toBeDefined();

    const configEvents = [...(block ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1] ?? '');

    expect(configEvents.sort()).toEqual([...WEBHOOK_EVENT_NAMES].sort());
  });

  it('事件名遵循 namespace.action 格式', () => {
    for (const name of WEBHOOK_EVENT_NAMES) {
      expect(name).toMatch(/^[a-z]+(\.[a-z_]+)+$/);
    }
  });
});
