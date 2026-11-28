'use client';

import { useCallback, useRef } from 'react';

/**
 * 防止"慢的旧请求覆盖新结果"。
 *
 * ── 问题 ──
 *
 *   管理端的搜索框每敲一个字就触发一次 `load()`。
 *   用户输入 "abc" 会连发 3 个请求：
 *     a → ab → abc
 *   如果 `a` 的网络比 `abc` 慢（很常见：越短的查询匹配越多，
 *   后端扫的索引页更大），它**后返回**并覆盖掉 `abc` 的结果 ——
 *   用户看到的列表与自己输入的查询不符，而且没有任何错误提示。
 *
 *   同一个坑也出现在筛选切换：先点「已停用」再点「全部」，
 *   如果前者慢，界面最终显示"已停用"的列表却标着"全部"。
 *
 * ── 做法 ──
 *
 *   每次发起请求分配一个自增序号，返回时比对：
 *   序号不是最新的就丢弃结果（不写 state）。
 *
 *   为什么不用 AbortController：
 *   取消请求能省流量，但 `load()` 里的 fetch 已经发出去了，
 *   取消只能减少一点带宽，**正确性仍要靠序号判断**。
 *   而 AbortController 需要一直持有 ref、在 cleanup 里 abort，
 *   和 loadMore 的游标逻辑（P2-3 的 filterKey 守卫）配合起来更绕。
 *   序号方案 5 行搞定且不会漏。
 */
export function useLatestRequest(): <T>(fn: () => Promise<T>) => Promise<T | null> {
  const seqRef = useRef(0);

  return useCallback(async <T>(fn: () => Promise<T>): Promise<T | null> => {
    seqRef.current += 1;
    const mySeq = seqRef.current;
    const result = await fn();
    // 期间又发起了更新的请求 → 本次结果已过时
    if (mySeq !== seqRef.current) return null;
    return result;
  }, []);
}
