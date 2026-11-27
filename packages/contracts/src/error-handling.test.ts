import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 静默错误处理的回归测试。
 *
 * ── 背景 ──
 *
 * 代码审查发现两处 `.catch(() => undefined)`：错误被完全吞掉，
 * 运维永远不知道出了问题。
 *
 *   1. agent-run 的 Webhook 入队失败
 *      → delivery 行已写入（在业务事务内），但没有队列任务，
 *        永远不会被投递。表现为「Webhook 静默不触发」。
 *
 *   2. billing-invoice 的审计写入失败
 *      → 出账是财务事件，缺审计在合规审计时是硬伤，但无人知晓。
 *
 * 两处都已改为「记录日志但不抛出」（正确处理：旁路失败不该阻断主流程，
 * 但必须可见）。
 *
 * ── 为什么用源码级测试 ──
 *
 * 这两处都在难以单测的路径上（需要构造队列/数据库故障）。
 * 源码级检查是更实际的防护：确保 `.catch(() => undefined)` 不会回来。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');

function readSource(relativePath: string): string {
  return readFileSync(join(repoRoot, relativePath), 'utf8');
}

describe('Webhook 入队失败必须可见', () => {
  const source = readSource('apps/worker/src/processors/agent-run.ts');

  it('投递任务入队失败时会记录日志（不是静默吞掉）', () => {
    // 找到 WEBHOOK_DELIVER 入队那段代码
    const idx = source.indexOf('QUEUE_NAMES.WEBHOOK_DELIVER');
    expect(idx, '未找到 Webhook 入队代码').toBeGreaterThan(0);

    // 往后取 600 字符，检查是否有日志调用
    const segment = source.slice(idx, idx + 600);
    expect(
      /log\.(error|warn)\(/.test(segment),
      'Webhook 入队失败必须记录日志（否则表现为「Webhook 静默不触发」，极难排查）',
    ).toBe(true);
  });

  it('日志里带 deliveryId（可据此人工补投）', () => {
    const idx = source.indexOf('QUEUE_NAMES.WEBHOOK_DELIVER');
    const segment = source.slice(idx, idx + 600);
    expect(segment, '日志需包含 deliveryId 才能补投').toContain('deliveryId');
  });

  it('不能是裸的 .catch(() => undefined)', () => {
    const idx = source.indexOf('QUEUE_NAMES.WEBHOOK_DELIVER');
    const segment = source.slice(idx, idx + 300);
    expect(/\.catch\(\(\)\s*=>\s*undefined\)/.test(segment), '不允许静默吞掉入队错误').toBe(false);
  });
});

describe('账单审计失败必须可见', () => {
  const source = readSource('packages/db/src/billing-invoice.ts');

  it('审计写入失败时会记录（不是静默吞掉）', () => {
    // 找到 invoice.generated 审计那段
    const idx = source.indexOf("action: 'invoice.generated'");
    expect(idx, '未找到账单审计代码').toBeGreaterThan(0);

    const segment = source.slice(idx, idx + 1200);
    expect(
      /console\.(error|warn)\(|logger\.(error|warn)\(/.test(segment),
      '账单审计失败必须记录（财务事件缺审计是合规硬伤）',
    ).toBe(true);
  });

  it('日志里带 invoiceId（可据此补写审计）', () => {
    const idx = source.indexOf("action: 'invoice.generated'");
    const segment = source.slice(idx, idx + 1200);
    expect(segment, '日志需包含 invoiceId 才能补写审计').toContain('invoiceId');
  });
});

describe('允许的静默 catch（白名单）', () => {
  /**
   * 这些位置静默是**合理**的：统计字段更新、清理操作。
   * 列出来是为了让审查者知道「这些是审视过的，不是遗漏」。
   */
  const allowedSilent = [
    // lastUsedAt 是尽力而为的统计，失败不该阻断鉴权
    { file: 'apps/api/src/middleware/auth.ts', reason: 'lastUsedAt 统计更新' },
    // lastLoginAt 同理
    { file: 'apps/api/src/modules/auth/service.ts', reason: 'lastLoginAt 统计更新' },
  ];

  it('白名单里的文件确实存在且确实有静默 catch', () => {
    for (const entry of allowedSilent) {
      const source = readSource(entry.file);
      expect(
        /\.catch\(\(\)\s*=>\s*undefined\)/.test(source),
        `${entry.file} 的静默 catch 已消失，请更新白名单`,
      ).toBe(true);
    }
  });
});
