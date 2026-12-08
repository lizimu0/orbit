import type {
  KnowledgeBase as ContractKnowledgeBase,
  Project as ContractProject,
  SseEvent as ContractSseEvent,
} from '@orbit/contracts';
import { describe, expectTypeOf, it } from 'vitest';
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
 *   类型相等断言也会检查可选字段。双向可赋值无法检测遗漏的可选字段，
 *   强制类型转换会让检查失效。
 */

describe('SDK 类型与 contracts 结构一致', () => {
  it('Project 与契约同形', () => {
    expectTypeOf<Project>().toEqualTypeOf<ContractProject>();
  });

  it('KnowledgeBase 与契约同形', () => {
    expectTypeOf<KnowledgeBase>().toEqualTypeOf<ContractKnowledgeBase>();
  });

  it('SseEvent 与契约同形', () => {
    expectTypeOf<SseEvent>().toEqualTypeOf<ContractSseEvent>();
  });
});
