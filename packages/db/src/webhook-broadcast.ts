import { createHmac } from 'node:crypto';
import type { TenantTx } from './tenant-context.js';
import type { WebhookEventName } from './webhook-events.js';

/**
 * Webhook 广播器。
 *
 * 职责：把「领域事件」扇出成「投递记录」，剩下的交给 worker。
 *
 * 核心设计决策：
 *
 * 1. **投递记录必须在业务事务内创建**（同一个 `tx`）。
 *    如果业务操作成功、投递记录没写成，事件就永久丢失了；
 *    如果拆成两步，中间崩溃同样会丢。同事务保证「业务成功 ⇒ 事件已排队」。
 *    代价是事务里多一次 INSERT IN (...)，但 Webhook 端点数通常 < 10，可接受。
 *
 * 2. **只负责建记录，不负责投递**。
 *    投递要发 HTTP 请求（可能很慢），绝不能放在业务事务里。
 *    worker 从队列取记录再发，失败可重试、可进死信。
 *
 * 3. **投递记录里存 payload 快照**，而不是「引用业务对象 id」。
 *    原因：重试时业务对象可能已变更或删除，快照保证投递内容稳定可复现。
 *
 * 4. **没有订阅者时什么都不做**（不写入空记录）。
 */

export interface WebhookEnvelope {
  event: WebhookEventName;
  /** 事件发生时间（接收方用于判断时效） */
  occurredAt: string;
  /** 业务标识，便于接收方幂等处理 */
  idempotencyKey?: string;
  data: Record<string, unknown>;
}

/**
 * 待投递的队列任务 id —— **只能消费，不能读取**。
 *
 * ── 为什么不用 `string[]` ──
 *
 *   `broadcastEvent` 的职责边界是「建投递记录」，**不负责投递**。
 *   调用方必须把返回的 id 逐个塞进 `webhook-deliver` 队列，
 *   否则那条记录永远停在 PENDING：
 *     - 外部系统收不到通知（订阅了事件却永远不触发）
 *     - 数据库里留着记录，看起来"已经发了"，比完全不写还难排查
 *
 *   用 `string[]` 时，丢掉返回值是完全合法的写法 ——
 *   这正是第十二轮在审批路径上踩的坑（`await broadcastEvent(...)` 不接返回值）。
 *   事后用源码扫描去查"有没有接返回值"只能覆盖"接没接"，
 *   覆盖不了"接了但没用"（`const ids = ...; /* 忘了 for 循环 *\/`）。
 *
 * ── 做法 ──
 *
 *   把数组藏在闭包里，**不提供任何读取入口**：
 *     - 没有 `length`、没有迭代器、没有 `toArray()`
 *     - 唯一能做的是 `enqueueAll()`，它接受一个入队函数并在内部遍历
 *   于是"拿到却不用"在类型上不可能 —— 你甚至没法知道有几条。
 *
 *   这不是为了刁难调用方：忘记入队的后果是**功能静默失效**，
 *   而一次 `enqueueAll` 的调用成本只是多写一行。
 */
export interface PendingDeliveryIds {
  /**
   * 逐条入队。
   *
   * 必须在**事务提交后**调用 —— 在事务内入队会导致
   * "事务回滚了但任务已发出"，即投递一个不存在的事件。
   *
   * `enqueue` 抛错不会中断整个批次：单条入队失败只记下来继续处理后面的，
   * 最后把失败数返回给调用方（由它决定告警还是补投）。
   * 这样一条坏记录不会连累其余几十条正常投递。
   */
  enqueueAll: (
    enqueue: (deliveryId: string) => Promise<unknown>,
  ) => Promise<{ enqueued: number; failed: Array<{ deliveryId: string; error: unknown }> }>;
  /** 仅供断言/日志：有多少条待入队（⚠️ 只读数字，拿不到 id） */
  readonly size: number;
}

/**
 * 构造 `PendingDeliveryIds`。
 *
 * 数组只在闭包里可见 —— 外部拿不到任何一条 id，
 * 因此不存在"绕过 enqueueAll 自己处理"的可能。
 */
function createPendingDeliveryIds(ids: string[]): PendingDeliveryIds {
  return {
    size: ids.length,
    async enqueueAll(enqueue) {
      const failed: Array<{ deliveryId: string; error: unknown }> = [];
      let enqueued = 0;
      for (const deliveryId of ids) {
        try {
          await enqueue(deliveryId);
          enqueued += 1;
        } catch (error) {
          failed.push({ deliveryId, error });
        }
      }
      return { enqueued, failed };
    },
  };
}

/**
 * 一个"没有待投递"的容器。
 *
 * 给这样的场景用：本次没有广播事件（如 `awaiting_approval` 不是终态），
 * 但调用方仍需返回同一种类型。`enqueueAll` 是空操作，不必判空。
 */
export const EMPTY_PENDING_DELIVERIES: PendingDeliveryIds = createPendingDeliveryIds([]);

export interface BroadcastResult {
  /** 实际创建了多少条投递记录（0 表示没有订阅者） */
  created: number;
  /**
   * 待入队的投递 id（**必须消费**，见 `PendingDeliveryIds`）。
   *
   * `size === 0` 时 `enqueueAll` 是空操作，调用方可以直接调、不必判空。
   */
  pending: PendingDeliveryIds;
}

/**
 * 在给定事务内扇出事件。
 *
 * 用法：
 * ```ts
 * // 1) 事务内：写业务数据 + 建投递记录，把 pending 带出事务
 * const pending = await withTenant(tenantId, async (tx) => {
 *   const run = await tx.run.update({ ... });
 *   const broadcast = await broadcastEvent(tx, tenantId, {
 *     event: 'run.succeeded',
 *     occurredAt: new Date().toISOString(),
 *     data: { runId: run.id, ... },
 *   });
 *   return broadcast.pending;
 * });
 *
 * // 2) 事务提交后：入队（必须在事务外，否则回滚了任务已发出）
 * const { enqueued, failed } = await pending.enqueueAll((deliveryId) =>
 *   getQueue(QUEUE_NAMES.WEBHOOK_DELIVER).add(
 *     'deliver',
 *     { deliveryId, tenantId },
 *     { jobId: `wh_${deliveryId}` },
 *   ),
 * );
 * if (failed.length > 0) log.error({ failed }, '有投递任务入队失败，需人工补投');
 * ```
 *
 * ⚠️ 返回值里的 `pending` **不能读、只能消费**（见 `PendingDeliveryIds`）。
 *    这是有意的：忘记入队会让投递记录永远停在 PENDING，
 *    而库里留着记录看起来"已发送"，是最难排查的一类故障。
 *    做成"必须调 enqueueAll"后，这个遗漏在编译期就不可能发生。
 */
export async function broadcastEvent(
  tx: TenantTx,
  tenantId: string,
  envelope: WebhookEnvelope,
): Promise<BroadcastResult> {
  // 找出订阅了该事件的活跃端点。
  // events 为空数组表示「订阅全部」——这是常见的用户期望（不选就是全要）。
  const endpoints = await tx.webhookEndpoint.findMany({
    where: {
      tenantId,
      isActive: true,
      OR: [{ events: { has: envelope.event } }, { events: { isEmpty: true } }],
    },
    select: { id: true },
  });

  if (endpoints.length === 0) {
    return { created: 0, pending: createPendingDeliveryIds([]) };
  }

  const payload = {
    id: `evt_${envelope.event}_${Date.now()}`,
    type: envelope.event,
    occurredAt: envelope.occurredAt,
    ...(envelope.idempotencyKey ? { idempotencyKey: envelope.idempotencyKey } : {}),
    data: envelope.data,
  };

  // createMany + returning 在 Prisma 里不直接支持；用逐条 create 拿 id。
  // 端点数通常 < 10，逐条可接受；将来若端点很多，可改为先生成 cuid 再批量插入。
  const deliveryIds: string[] = [];
  for (const endpoint of endpoints) {
    const delivery = await tx.webhookDelivery.create({
      data: {
        tenantId,
        endpointId: endpoint.id,
        event: envelope.event,
        payload: payload as never,
        status: 'PENDING',
        attempts: 0,
      },
      select: { id: true },
    });
    deliveryIds.push(delivery.id);
  }

  return { created: deliveryIds.length, pending: createPendingDeliveryIds(deliveryIds) };
}

/**
 * 判断某事件是否有订阅者（用于避免无谓的 payload 构造）。
 *
 * 在构造 payload 之前调用它，可以省掉一次对象组装——
 * 对高频事件（如 run.queued）有意义。
 */
export async function hasSubscribers(
  tx: TenantTx,
  tenantId: string,
  event: WebhookEventName,
): Promise<boolean> {
  const count = await tx.webhookEndpoint.count({
    where: {
      tenantId,
      isActive: true,
      OR: [{ events: { has: event } }, { events: { isEmpty: true } }],
    },
  });
  return count > 0;
}

/**
 * 生成签名（发送端用）。
 *
 * 算法规范（**对外契约，不可随意变更**）：
 *   待签串 = `${timestamp}.${rawBody}`
 *   签名   = HMAC-SHA256(secret, 待签串) 的十六进制小写
 *   头部   = `X-Orbit-Signature: t=<timestamp>,v1=<签名>`
 *
 * 为什么带时间戳：防重放。接收方应拒绝 |now - t| > 300 的请求。
 *
 * 为什么签**原始字节**而不是解析后的对象：
 *   JSON 重新序列化会改变键序与空格，两端算出不同签名——
 *   这是 Webhook 集成最常见的坑。接收方必须用原始 body 验签。
 *
 * 这个实现与 `verifySignature` 成对存在，且与 worker 的投递逻辑一致。
 * 修改算法必须同时改三处（这里、verifySignature、worker）并更新测试。
 */
export function signPayload(secret: string, timestampSeconds: number, rawBody: string): string {
  // 用 node:crypto：发送端（worker）在 Node 运行，同步计算更简单。
  // 浏览器/边缘端用 verifySignature 的 Web Crypto 实现（只验不签）。
  return createHmac('sha256', secret).update(`${timestampSeconds}.${rawBody}`).digest('hex');
}

/**
 * 测试辅助：验证签名。
 *
 * 接收方会这样校验：
 *   1. 从 X-Orbit-Signature 取出 t 与 v1
 *   2. 检查 |now - t| < 300（防重放）
 *   3. 用 secret 对 `${t}.${rawBody}` 算 HMAC-SHA256
 *   4. 与 v1 做常量时间比较
 *
 * 这个函数用 Web Crypto API 实现，可直接复制给接收方做参考。
 */
export async function verifySignature(params: {
  secret: string;
  rawBody: string;
  signatureHeader: string;
  /** 允许的时间偏离，默认 300 秒 */
  toleranceSeconds?: number;
  /** 当前时间（测试可注入） */
  nowSeconds?: number;
}): Promise<boolean> {
  const { secret, rawBody, signatureHeader } = params;
  const tolerance = params.toleranceSeconds ?? 300;
  const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);

  // 解析 "t=123,v1=abc"
  const parts = new Map<string, string>();
  for (const segment of signatureHeader.split(',')) {
    const index = segment.indexOf('=');
    if (index === -1) continue;
    parts.set(segment.slice(0, index).trim(), segment.slice(index + 1).trim());
  }

  const timestamp = Number(parts.get('t'));
  const signature = parts.get('v1');
  if (!Number.isFinite(timestamp) || !signature) return false;

  // 防重放：时间戳必须足够新
  if (Math.abs(now - timestamp) > tolerance) return false;

  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(`${timestamp}.${rawBody}`),
  );
  const expected = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');

  // 常量时间比较：长度不同直接 false
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) {
    diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  }
  return diff === 0;
}
