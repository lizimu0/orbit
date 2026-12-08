import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * P1-9 LLM 网关与 SSE 可靠性。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const read = (p: string): string => readFileSync(join(repoRoot, p), 'utf8');

describe('P1-9: 两个 provider 的 SSE 都兼容 CRLF', () => {
  for (const file of ['anthropic.ts', 'openai-compat.ts']) {
    it(`${file} 通过共享读流函数处理 CRLF 与 EOF 残留`, () => {
      /**
       * 只找 `\n\n`：Azure / ALB / Cloudflare / FastAPI 返回的 `\r\n\r\n`
       * 会让流一直缓冲到 EOF，然后**静默丢弃全部内容** ——
       * 客户端看到空回答、状态码 200、日志无错。
       */
      const src = read(`packages/llm/src/providers/${file}`);
      expect(src, `${file} 必须使用共享的 SSE 读流函数`).toMatch(
        /for await \(const \w+ of readSseFrames\(/,
      );
      // 不能再用裸 indexOf('\n\n')
      expect(src).not.toMatch(/buffer\.indexOf\('\\\\n\\\\n'\)/);
    });
  }

  it('共享工具优先匹配更长的 CRLF 分隔', () => {
    const sse = read('packages/llm/src/providers/sse.ts');
    // 用 includes 而不是正则：反斜杠在 JS 字符串 → 正则 → 源文件三层转义下极易写错
    expect(sse.includes("indexOf('\\r\\n\\r\\n')")).toBe(true);
    expect(sse.includes('crlf < lf')).toBe(true);
    // 两者都有时取更早出现的那个
    expect(sse.includes('length: 4')).toBe(true);
    expect(sse.includes('length: 2')).toBe(true);
  });
});

describe('P1-9: 凭据缺失不能阻断降级', () => {
  const gateway = read('packages/llm/src/gateway.ts');

  it('complete / stream / embed 的 resolveProvider 都在 try 内', () => {
    /**
     * 早期 resolveProvider 在 try 外：候选 1 缺 key 就直接抛给调用方，
     * **根本不会尝试候选 2** —— 配了 fallback 也等于没配。
     * 而"主供应商没配 key、备用配了"是部署时非常常见的状态。
     */
    const count = (
      gateway.match(/try \{\s*\n\s*provider = await this\.options\.resolveProvider/g) ?? []
    ).length;
    expect(count, 'complete/stream/embed 三处都要包在 try 内').toBe(3);
  });
});

describe('P1-9: 用户取消不应重试', () => {
  const provider = read('packages/llm/src/providers/openai-compat.ts');
  const types = read('packages/llm/src/types.ts');

  it('区分 AbortError（取消）与 TimeoutError（超时）', () => {
    /**
     * 早期只判 AbortError 并把 retryable 一律设为 true：
     *   用户点"停止" → 网关仍然重试 + 降级，白消耗算力与配额。
     *
     * 而 Node 的 AbortSignal.timeout() 抛的是 TimeoutError，
     * 与用户取消的 AbortError 是两个不同的 name。
     */
    expect(provider).toMatch(/errorName === 'TimeoutError'/);
    expect(provider).toMatch(/errorName === 'AbortError'/);
    expect(provider).toMatch(/retryable: !isAbort/);
  });

  it('cancelled 是独立的错误类别', () => {
    expect(types).toMatch(/'cancelled'/);
    expect(types).toMatch(/不可重试/);
  });
});

describe('P1-9: embed() 必须有重试循环', () => {
  const gateway = read('packages/llm/src/gateway.ts');

  it('候选内有 attempt 循环，而不是一次失败就换候选', () => {
    /**
     * 早期 catch 里只有 `if (!isRetryable) continue`：可重试错误直接换候选，
     * 而 embed 通常只有一个候选 → 走完循环就抛错。
     * 路由里配的 maxRetries: 2 从未生效，一次 429 就让整篇文档 FAILED。
     */
    const idx = gateway.indexOf('async embed(');
    const block = gateway.slice(idx, idx + 8000);
    // 窗口取大一些：embed 里还含计费与 priced 标记的说明，
    // 固定小窗口会随无关改动误报（这里断言"存在"，不关心位置）
    expect(block).toMatch(/const maxRetries = candidate\.maxRetries \?\? 2/);
    expect(block).toMatch(/for \(let attempt = 0; attempt <= maxRetries; attempt\+\+\)/);
    // 重试时要退避
    expect(block).toMatch(
      /await waitForRetry\(failure, attempt, maxRetries, deadline, requestSignal\)/,
    );
    expect(gateway).toMatch(/error\.retryAfterMs \?\? backoffDelay\(attempt \+ 1\)/);
  });
});
