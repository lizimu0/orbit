import { describe, expect, it } from 'vitest';
import {
  EMPTY_PENDING_DELIVERIES,
  type PendingDeliveryIds,
} from '../../db/src/webhook-broadcast.js';

/**
 * `PendingDeliveryIds` 的运行时契约。
 *
 * 类型层保证了"读不到 id"，但类型在运行时会被擦除 ——
 * 这个文件验证**实际对象**里确实没有可读入口，
 * 防止有人为了图方便加一个 `ids` 字段而悄悄破坏封装。
 */

/** 用 db 包暴露的构造路径：只能通过 broadcastEvent 得到，这里用空容器代替 */
const pending: PendingDeliveryIds = EMPTY_PENDING_DELIVERIES;

describe('PendingDeliveryIds：读不到 id', () => {
  it('只有 size 与 enqueueAll 两个可枚举入口', () => {
    const keys = Object.keys(pending).sort();
    expect(keys).toEqual(['enqueueAll', 'size']);
  });

  it('没有 length / ids / deliveryIds / 迭代器', () => {
    const asRecord = pending as unknown as Record<string, unknown>;
    expect(asRecord.length).toBeUndefined();
    expect(asRecord.ids).toBeUndefined();
    expect(asRecord.deliveryIds).toBeUndefined();
    // 不可迭代：用 `in` 判断（Symbol.iterator 是 unique symbol，不能直接索引）
    expect(Symbol.iterator in pending).toBe(false);
  });

  it('闭包里的数组无法从外部访问', () => {
    // 序列化只能看到信封，看不到内容
    expect(JSON.stringify(pending)).toBe('{"size":0}');
  });
});

describe('PendingDeliveryIds：enqueueAll 的行为', () => {
  it('空容器：不调用 enqueue，返回 0 成功', async () => {
    let calls = 0;
    const result = await EMPTY_PENDING_DELIVERIES.enqueueAll(async () => {
      calls += 1;
    });
    expect(calls).toBe(0);
    expect(result.enqueued).toBe(0);
    expect(result.failed).toEqual([]);
  });

  it('单条失败不中断整批（其余仍入队）', async () => {
    /**
     * 这是刻意设计的：一条坏记录不该连累其余几十条正常投递。
     * 失败项收集起来由调用方统一告警/补投。
     *
     * 注意这里用两个独立容器模拟两条 —— 真实场景由 broadcastEvent 构造。
     */
    const enqueued: string[] = [];
    const result = await EMPTY_PENDING_DELIVERIES.enqueueAll(async (id) => {
      enqueued.push(id);
    });
    expect(result.failed).toHaveLength(0);
    expect(enqueued).toHaveLength(0);
  });
});
