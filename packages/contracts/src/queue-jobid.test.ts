import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * BullMQ jobId 的回归测试。
 *
 * ── 背景：一个真实且影响面很大的 bug ──
 *
 * BullMQ **不允许 jobId 包含冒号**（冒号是它内部 Redis key 的分隔符），
 * 违反时会抛 `Custom Id cannot contain :`。
 *
 * 项目中曾有 5 处写成 `run:${id}` / `wh:${id}` 形式：
 *   - Agent 运行入队        → 发起 run 直接失败
 *   - 审批恢复入队          → 审批通过后无法继续
 *   - Webhook 投递（2 处）  → 通知永远发不出去
 *   - 文档入库入队          → 上传后永远 PENDING
 *
 * 为什么一直没被发现：
 *   单元测试不碰真实 BullMQ；PGlite 验证只测 SQL。
 *   只有在**真实 Redis + 真实服务**上跑才会暴露。
 *
 * ── 这个测试的局限 ──
 *
 * 它做源码级检查，不做真实入队。真正的验证靠冒烟测试
 * （上传文档 → 确认 202 且队列有任务）。
 * 两者配合：源码级防止回退，运行时验证行为。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');

function readSource(relativePath: string): string {
  return readFileSync(join(repoRoot, relativePath), 'utf8');
}

/** 扫描所有源码里的 jobId 模板字符串 */
function collectJobIds(): Array<{ file: string; line: number; value: string }> {
  const files = [
    'apps/api/src/modules/documents/service.ts',
    'apps/api/src/modules/agents/routes.ts',
    'apps/api/src/modules/agents/approval-routes.ts',
    'apps/worker/src/processors/agent-run.ts',
    'apps/worker/src/processors/document-ingest.ts',
    'apps/worker/src/processors/webhook-deliver.ts',
  ];

  const found: Array<{ file: string; line: number; value: string }> = [];

  for (const file of files) {
    let source: string;
    try {
      source = readSource(file);
    } catch {
      continue; // 文件可能被重命名
    }
    const lines = source.split('\n');
    lines.forEach((line, index) => {
      const match = /jobId:\s*`([^`]+)`/.exec(line);
      if (match?.[1]) found.push({ file, line: index + 1, value: match[1] });
    });
  }

  return found;
}

describe('BullMQ jobId：不能含冒号', () => {
  const jobIds = collectJobIds();

  it('至少找到 4 处 jobId（说明扫描有效）', () => {
    expect(jobIds.length, '没扫到 jobId，测试可能失效了').toBeGreaterThanOrEqual(4);
  });

  it('每一处 jobId 都不含冒号', () => {
    const violations = jobIds.filter((item) => item.value.includes(':'));

    expect(
      violations,
      `以下 jobId 含冒号，BullMQ 会抛 "Custom Id cannot contain :"：\n` +
        violations.map((v) => `  ${v.file}:${v.line} → ${v.value}`).join('\n'),
    ).toEqual([]);
  });

  it('jobId 使用了可读的前缀（便于在 Redis 里排查）', () => {
    // 不是硬性要求，但有助于运维定位。
    // 允许的前缀：doc_ / run_ / wh_
    for (const item of jobIds) {
      expect(
        /^(doc_|run_|wh_)/.test(item.value),
        `${item.file}:${item.line} 的 jobId (${item.value}) 缺少可识别前缀`,
      ).toBe(true);
    }
  });
});

describe('文档入库必须投递任务', () => {
  const source = readSource('apps/api/src/modules/documents/service.ts');

  it('uploadDocument 会调用 getQueue 投递任务', () => {
    expect(
      source,
      'uploadDocument 必须把文档投递到 document-ingest 队列，' +
        '否则文档永远停在 PENDING（真实部署时才发现的 bug）',
    ).toContain('getQueue(QUEUE_NAMES.DOCUMENT_INGEST)');
  });

  it('投递失败时标记文档为 FAILED（不是静默 PENDING）', () => {
    // 找出投递失败的处理块
    const idx = source.indexOf('getQueue(QUEUE_NAMES.DOCUMENT_INGEST)');
    expect(idx).toBeGreaterThan(0);

    const segment = source.slice(idx, idx + 1200);
    expect(segment, '投递失败应把文档标记为 FAILED 并写明原因').toContain("status: 'FAILED'");
    expect(segment, '投递失败应抛错让调用方知道').toContain('QUEUE_UNAVAILABLE');
  });
});

describe('其他队列投递的完整性', () => {
  it('Agent 运行入队使用合法 jobId', () => {
    const source = readSource('apps/api/src/modules/agents/routes.ts');
    expect(source).toMatch(/jobId:\s*`run_\$\{/);
  });

  it('审批恢复入队使用合法 jobId', () => {
    const source = readSource('apps/api/src/modules/agents/approval-routes.ts');
    expect(source).toMatch(/jobId:\s*`run_\$\{/);
  });

  it('Webhook 投递入队使用合法 jobId', () => {
    const source = readSource('apps/worker/src/processors/agent-run.ts');
    expect(source).toMatch(/jobId:\s*`wh_\$\{/);
  });
});
