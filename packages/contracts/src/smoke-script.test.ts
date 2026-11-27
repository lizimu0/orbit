import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 冒烟测试脚本的自测。
 *
 * 为什么要测一个脚本：
 *   冒烟测试是「部署后第一道验证」。如果它自己有问题
 *   （漏检关键项、崩溃、误报通过），会给出**虚假的安全感**——
 *   比没有这个脚本更糟。
 *
 * 这里不做真实网络调用（那是脚本运行时的职责），
 * 而是检查它的**结构与覆盖**是否完整。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const script = readFileSync(join(repoRoot, 'scripts/smoke-test.mjs'), 'utf8');

describe('冒烟脚本：三层结构完整', () => {
  it('包含 L1/L2/L3 三层', () => {
    expect(script).toContain('async function level1');
    expect(script).toContain('async function level2Login');
    expect(script).toContain('async function level2Business');
    expect(script).toContain('async function level3Database');
  });

  it('无凭据时优雅跳过而非失败', () => {
    // 跳过的语义很重要：L2/L3 缺凭据时不该让整个检查失败，
    // 否则用户会被迫先造账号才能验证服务是否活着。
    expect(script).toContain('function skip');
    expect(script).toMatch(/未提供 SMOKE_EMAIL/);
    expect(script).toMatch(/未提供 DATABASE_URL/);
  });
});

describe('冒烟脚本：关键检查项不能少', () => {
  /**
   * 这些是部署事故的高频原因。
   * 任何一个从脚本里消失，都会让冒烟测试放过严重问题。
   */
  const criticalChecks = [
    { name: 'liveness', pattern: /\/healthz/ },
    { name: 'readiness', pattern: /\/readyz/ },
    { name: 'OpenAPI 路由装载', pattern: /openapi\.json/ },
    { name: '未认证访问被拒', pattern: /未认证访问被拒绝/ },
    { name: 'SSE 端点存在', pattern: /SSE 端点已装载/ },
    { name: '登录', pattern: /\/v1\/auth\/login/ },
    { name: 'SSE 流式问答', pattern: /SSE 流式问答/ },
    { name: 'pgvector', pattern: /pg_extension.*vector/s },
    { name: 'RLS 启用', pattern: /relrowsecurity/ },
    { name: 'FORCE RLS', pattern: /relforcerowsecurity/ },
    { name: 'NULL-safe 索引', pattern: /usage_daily_null_safe_uidx/ },
    { name: 'HNSW 索引', pattern: /hnsw/ },
  ];

  for (const check of criticalChecks) {
    it(`包含「${check.name}」检查`, () => {
      expect(script, `冒烟脚本缺少「${check.name}」检查`).toMatch(check.pattern);
    });
  }
});

describe('冒烟脚本：失败时给出可操作提示', () => {
  it('每个失败项都有修复方向（hint）', () => {
    // record 函数的签名应包含 hint 参数
    expect(script).toContain("function record(name, pass, detail = '', hint = '')");
    // 输出时打印 hint
    expect(script).toContain('修复方向');
  });

  it('有失败时退出码为 1（CI/部署流水线可据此阻断）', () => {
    expect(script).toMatch(/process\.exit\(1\)/);
  });

  it('失败分支与成功分支的退出码不同', () => {
    // 精确断言：在 main() 函数体内，
    // 失败路径显式 exit(1)，成功路径只打印消息（自然 exit 0）。
    //
    // 注意不能简单地在「冒烟测试通过」之后找 exit(1) ——
    // 那之后还有 main().catch() 的兜底（它也是 exit(1)，属于异常路径）。
    const mainBody = script.slice(
      script.indexOf('async function main()'),
      script.indexOf('main().catch('),
    );
    expect(mainBody, 'main() 内应有失败退出的 exit(1)').toMatch(/process\.exit\(1\)/);

    // 成功路径：从「冒烟测试通过」到 main() 结尾不应有 exit(1)
    const successBranch = mainBody.slice(mainBody.indexOf('冒烟测试通过'));
    expect(successBranch, '成功路径不应 exit(1)——否则部署流水线会把通过误判为失败').not.toMatch(
      /process\.exit\(1\)/,
    );
  });
});

describe('冒烟脚本：不引入重依赖', () => {
  it('只依赖 Node 内置模块 + 可选的 pg', () => {
    // 这个脚本要在生产容器里直接跑，不能要求装一堆包。
    // 允许：node: 前缀、pg（可选，L3 才需要）
    const imports = [...script.matchAll(/import\s+.*?from\s+['"]([^'"]+)['"]/g)]
      .map((m) => m[1])
      .filter((mod): mod is string => typeof mod === 'string');
    for (const mod of imports) {
      expect(
        ['pg'].includes(mod) || mod.startsWith('node:'),
        `冒烟脚本不应依赖 ${mod}（要在生产容器里裸跑）`,
      ).toBe(true);
    }
  });

  it('使用内置 fetch（Node 18+），不引入 HTTP 客户端库', () => {
    expect(script).toContain('fetch(');
    expect(script).not.toMatch(/from ['"]axios['"]/);
    expect(script).not.toMatch(/from ['"]node-fetch['"]/);
  });
});
