import type { SseHandlers } from './sse';

/** 每个调试台实例拥有自己的会话，组件卸载或清空对话时丢弃。 */
export function createChatSession() {
  let active: AbortController | null = null;
  let conversationId: string | undefined;

  return {
    begin() {
      if (active) return null;
      const controller = new AbortController();
      active = controller;
      return {
        signal: controller.signal,
        conversationId,
        accept(event: Parameters<SseHandlers['onEvent']>[0]) {
          if (active !== controller || controller.signal.aborted) return false;
          if (
            event.type === 'start' &&
            typeof event.conversationId === 'string' &&
            event.conversationId
          ) {
            conversationId = event.conversationId;
          }
          return true;
        },
        finish() {
          // 清空后可立即开始新流，旧流的 finally 只能释放自己的位置。
          if (active !== controller) return false;
          active = null;
          return true;
        },
      };
    },
    stop() {
      active?.abort();
    },
    reset() {
      const previous = active;
      active = null;
      conversationId = undefined;
      previous?.abort();
    },
  };
}
