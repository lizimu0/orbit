import { bypassInvariants } from './bypass-allowlist.js';
import { dataWriteInvariants } from './data-writes.js';
import type { Invariant } from './framework.js';
import { reliabilityInvariants } from './reliability.js';
import { retrievalInvariants } from './retrieval.js';
import { runtimeConfigInvariants } from './runtime-config.js';

/**
 * 全部跨文件不变量。
 *
 * 归纳自第十一/十二轮审查：那两轮里反复出现两类问题 ——
 *   1. 同一缺陷模式在多处（一处修了、另一处漏了）
 *   2. 字段在定义处与传递处脱节（定义了、读了、但没传）
 *
 * 逐个缺陷的源码断言防不住这两类，因为它们只盯着自己那一处。
 * 这里反过来：从规则出发扫描全部相关文件，新增调用点自动纳入。
 */
export const ALL_INVARIANTS: Invariant[] = [
  ...retrievalInvariants,
  ...dataWriteInvariants,
  ...reliabilityInvariants,
  ...runtimeConfigInvariants,
  ...bypassInvariants,
];

export type { Invariant, Violation } from './framework.js';
export {
  createRepoReader,
  extractCall,
  findMatches,
  formatViolations,
  runInvariants,
  stripComments,
} from './framework.js';
