import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 第十四轮审查中「会算错账 / 能被利用」类问题的回归测试。
 *
 * 这一轮报告很全面，我核实后全部属实。挑出**能直接造成漏账或可被利用**的
 * 几条修复，每条都写清楚后果。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const read = (p: string): string => readFileSync(join(repoRoot, p), 'utf8');

describe('计费：流被中断时的 token 估算', () => {
  const chat = read('apps/api/src/modules/chat/service.ts');

  it('按实际发送的 chatMessages 求和，不再重复算检索上下文', () => {
    /**
     * ── 早期两个错误 ──
     *
     *   供应商只在流的最后一帧上报 usage。客户端拿到回答就断开时，
     *   那一帧读不到 → inputTokens = 0 → 按估算兜底。
     *
     *   但估算写的是 `estimateTokens(systemPrompt) + estimateTokens(citations)`：
     *
     *   1. **漏算用户消息与历史**：真实请求是 system + 全部历史，
     *      多轮对话时低估非常严重。
     *   2. **检索上下文被算了两遍**：systemPrompt 已通过 {{context}}
     *      包含检索片段，再加 citations 的 snippet 就是重复。
     *
     *   现在直接对 chatMessages 求和 —— 与网关实际发送的内容一一对应。
     */
    expect(chat).toMatch(/inputTokens = params\.chatMessages\.reduce\(/);
    // 旧的错误写法不能残留
    expect(chat).not.toMatch(
      /estimateTokens\(prepared\.systemPrompt\)\s*\+\s*estimateTokens\(citationsText\)/,
    );
  });
});

describe('计费：落库失败必须补记', () => {
  const chat = read('apps/api/src/modules/chat/service.ts');

  it('catch 里调用 recordUsageWithoutPersist', () => {
    /**
     * 早期 catch 只打日志。后果：答案已发给用户（钱已经花了），
     * 但 message / usage_events / run 成本全部丢失 ——
     * 看板成本偏低、配额不扣（可绕过额度）、账单少收。
     */
    expect(chat).toMatch(/await recordUsageWithoutPersist\(\{/);
    expect(chat).toMatch(/async function recordUsageWithoutPersist\(/);
  });

  it('补记使用与正常路径相同的幂等键（不会重复计费）', () => {
    // 幂等键一致 → 即使主路径部分成功，第二次写入也被唯一索引挡住
    expect(chat).toMatch(/idempotencyKey: `run:\$\{params\.runId\}:input`/);
    expect(chat).toMatch(/idempotencyKey: `run:\$\{params\.runId\}:output`/);
    expect(chat).toMatch(/idempotencyKey: `run:\$\{params\.runId\}:embedding`/);
  });

  it('补记也只写计费，不动 message / run 终态', () => {
    const fnStart = chat.indexOf('async function recordUsageWithoutPersist(');
    const fnBody = chat.slice(fnStart, fnStart + 4000);
    expect(fnBody).not.toMatch(/tx\.message\.create/);
    expect(fnBody).not.toMatch(/tx\.run\.update/);
  });
});

describe('计费：检索失败时查询 embedding 仍要入账', () => {
  const chat = read('apps/api/src/modules/chat/service.ts');

  it('prepareContext 的 catch 分支返回 embeddingUsage', () => {
    /**
     * 向量在事务外算完（已经扣过钱），然后检索在事务里失败。
     * 早期 catch 直接 return 不带 embeddingUsage →
     * 调用方看到没用量就不写 EMBEDDING_TOKENS → 平台白付这笔钱。
     */
    const catchIdx = chat.indexOf('RAG 检索失败，降级为无上下文回答');
    expect(catchIdx).toBeGreaterThan(0);
    const after = chat.slice(catchIdx, catchIdx + 800);
    expect(after).toMatch(/\.\.\.\(embeddingUsage \? \{ embeddingUsage \} : \{\}\)/);
  });
});

describe('安全：Markdown 链接不能放行协议相对地址', () => {
  const markdown = read('apps/web/src/lib/markdown.ts');

  it('显式拒绝 // 开头（浏览器会解析成外站）', () => {
    /**
     * `href.startsWith('/')` 会放行 `//evil.example/x`，
     * 而浏览器把它当**协议相对 URL**：
     *   '/docs'            → 站内
     *   '//evil.example/x' → https://evil.example/x  ← 外站！
     *
     * 更糟的是它被当作"站内"，因而不加 rel="noopener"。
     */
    // 后续加固：`/\evil`、`\\evil`、`/<TAB>/evil` 同样会被浏览器解析成外站，
    // 判据从「两个及以上 `/`」扩展为「前两个字符都是 `/` 或 `\`」（剥掉 TAB/LF/CR 之后）。
    // 行为层面的断言见 apps/web/src/lib/markdown.test.ts。
    expect(markdown).toContain('if (/^[/\\\\]{2}/.test(href)) return null;');
    expect(markdown).toContain(".replace(/[\\t\\n\\r]/g, '')");
  });
});

describe('文档：校验脚本必须核对每一处声明', () => {
  const script = read('scripts/check-doc-numbers.mjs');

  it('失败的测试报告即使有通过项也必须退出失败', () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-report-test-'));
    try {
      const path = join(dir, 'report.json');
      writeFileSync(
        path,
        JSON.stringify({
          success: false,
          numPassedTests: 12,
          numFailedTests: 1,
          numFailedTestSuites: 1,
          testResults: [{ status: 'failed' }],
        }),
      );
      const run = spawnSync(
        process.execPath,
        [join(repoRoot, 'scripts/check-doc-numbers.mjs'), path],
        { encoding: 'utf8' },
      );
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('需要完整且成功的 Vitest 测试报告');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('用 findAll 收集全部匹配，而不是只取第一处', () => {
    /**
     * 早期 `/✅\s+(\d+)\s+个通过/.exec(doc)` 只取第一个匹配 ——
     * 于是 docs/09 里 975 / 973 / 657 三个数字并存时，脚本一直是绿的。
     *
     * 同一份文档内部自相矛盾比"数字过时"更糟：读者不知道该信哪个。
     */
    expect(script).toMatch(/function findAll\(source, pattern\)/);
    expect(script).toMatch(/const claimedTestsAll = findAll\(doc/);
  });

  it('覆盖文档里出现的另外两种写法', () => {
    // :83 是粘贴的 vitest 摘要，:61 是叙述性的「N 单测」
    expect(script).toMatch(/Tests\\s\+\(\\d\+\)\\s\+passed/);
    expect(script).toMatch(/\(\\d\+\)\\s\*单测/);
  });

  it('检测同一文档内的自相矛盾', () => {
    expect(script).toMatch(/内部自相矛盾/);
    expect(script).toMatch(/distinctTestClaims/);
  });
});
