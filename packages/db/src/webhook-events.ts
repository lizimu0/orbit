/**
 * Webhook 事件类型。
 *
 * 为什么在这里定义而不是 import @orbit/config：
 *   `@orbit/db` 是被 api 与 worker 共同依赖的底层包，
 *   反过来依赖 config（应用层配置）会让依赖方向倒置。
 *
 * 与 `@orbit/config` 的 WEBHOOK_EVENTS 必须保持一致——
 * 有测试断言两者同步（packages/db/src/webhook-broadcast.test.ts）。
 */
export const WEBHOOK_EVENT_NAMES = [
  'run.queued',
  'run.succeeded',
  'run.failed',
  'document.indexed',
  'document.failed',
  'usage.threshold_reached',
  'subscription.updated',
] as const;

export type WebhookEventName = (typeof WEBHOOK_EVENT_NAMES)[number];

/** 事件的人类可读说明（用于文档与 UI 展示） */
export const WEBHOOK_EVENT_DESCRIPTIONS: Record<WebhookEventName, string> = {
  'run.queued': 'Agent 运行已入队',
  'run.succeeded': 'Agent 运行成功结束',
  'run.failed': 'Agent 运行失败',
  'document.indexed': '文档完成解析与嵌入，可以检索',
  'document.failed': '文档处理失败（解析或嵌入出错）',
  'usage.threshold_reached': '用量达到配额阈值（如 80%）',
  'subscription.updated': '订阅状态变更（升级/降级/取消）',
};
