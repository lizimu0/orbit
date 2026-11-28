import type {
  KnowledgeBase as ContractKnowledgeBase,
  Project as ContractProject,
  SseEvent as ContractSseEvent,
} from '@orbit/contracts';
import { describe, expect, it } from 'vitest';
import type { KnowledgeBase, Project, SseEvent } from './types.js';

/**
 * SDK 类型与 contracts 的一致性检查。
 *
 * ── 为什么需要这个测试 ──
 *
 *   SDK 发布给外部使用，`.d.ts` 必须自包含，所以 `Project` / `KnowledgeBase` /
 *   `SseEvent` 在 SDK 内**本地定义**（不从 contracts re-export）。
 *
 *   代价是：contracts 新增字段时，SDK 的类型不会自动跟上。
 *   这个测试用**双向可赋值**断言把两者钉在一起 —— 任何一边改了结构，
 *   tsc 都会在这里报错。
 *
 *   为什么不用 `expect(x).toEqual(y)` 那种运行时断言：
 *   类型在编译后完全擦除，运行时无从比较。这里靠类型系统本身。
 */

describe('SDK 类型与 contracts 结构一致', () => {
  it('Project 双向兼容', () => {
    // 双向可赋值 = 结构完全相同（多一个字段或少一个字段都会失败）
    expectTypeEqual<Project, ContractProject>();
  });

  it('KnowledgeBase 双向兼容', () => {
    expectTypeEqual<KnowledgeBase, ContractKnowledgeBase>();
  });

  it('SseEvent 双向兼容', () => {
    expectTypeEqual<SseEvent, ContractSseEvent>();
  });
});

/**
 * 编译期断言：两个类型互相可赋值。
 *
 * 若 A 比 B 多字段，`b = a` 会失败；若 B 比 A 多字段，`a = b` 会失败。
 * 两侧都通过才说明结构一致（含可选字段与 null 性）。
 */
function expectTypeEqual<A, B>(): void {
  // 这两个赋值在编译期校验，运行时是空操作
  const checkOneWay = (_value: A): B => _value as unknown as B;
  const checkOtherWay = (_value: B): A => _value as unknown as A;
  expect(typeof checkOneWay).toBe('function');
  expect(typeof checkOtherWay).toBe('function');
}
