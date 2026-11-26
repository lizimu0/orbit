'use client';

import { useCallback, useRef, useState } from 'react';
import { streamSse } from '../sse';

/**
 * 对话状态机。
 *
 * 为什么用一个自定义 hook 而不是放在组件里：
 *   SSE 流涉及「并发保护 + 中止 + 分片累积」，散在组件里极易出现
 *   「上一次流的 token 混进下一次回答」这类 bug。
 *
 * 关键约束：
 *   1. 同一时刻只允许一个流（发送中禁用输入）；
 *   2. 中止后保留已收到的内容（不要清空，用户已经看到的部分不该消失）；
 *   3. citations 在 token 之前到达，先存起来给正文渲染引用角标。
 */

export type ChatRole = 'user' | 'assistant';

export interface Citation {
  chunkId: string;
  documentId: string;
  documentName: string;
  page: number | null;
  score: number;
  snippet: string;
}

export interface ChatMessage {
  id: string;
  role: ChatRole;
  content: string;
  citations: Citation[];
  /** 流式进行中的占位消息 */
  streaming?: boolean;
  /** 这条消息失败了（保留内容但标红） */
  error?: string;
}

export interface UseChatOptions {
  knowledgeBaseIds: string[];
  route: string;
  /** 追加一条系统提示（用于展示降级等非致命信息） */
  onNotice?: (message: string) => void;
}

let counter = 0;
function nextId(prefix: string): string {
  counter += 1;
  return `${prefix}-${counter}`;
}

export function useChat(options: UseChatOptions) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [usage, setUsage] = useState<{ inputTokens: number; outputTokens: number } | null>(null);

  // 用 ref 存 controller：state 更新是异步的，中止时必须拿到最新实例
  const controllerRef = useRef<AbortController | null>(null);
  // 防止 React 18 严格模式下重复触发（也防止用户快速双击）
  const inFlightRef = useRef(false);

  const stop = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
  }, []);

  const reset = useCallback(() => {
    stop();
    setMessages([]);
    setUsage(null);
    setIsStreaming(false);
    inFlightRef.current = false;
  }, [stop]);

  const send = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed || inFlightRef.current) return;

      inFlightRef.current = true;
      setIsStreaming(true);
      setUsage(null);

      const userMessage: ChatMessage = {
        id: nextId('u'),
        role: 'user',
        content: trimmed,
        citations: [],
      };
      const assistantId = nextId('a');

      // 先插入用户消息 + 一个空的助手消息（占位），后续往它上面累积
      setMessages((prev) => [
        ...prev,
        userMessage,
        { id: assistantId, role: 'assistant', content: '', citations: [], streaming: true },
      ]);

      const controller = new AbortController();
      controllerRef.current = controller;

      // 历史消息在发送时快照，避免流式过程中 setMessages 影响请求体
      const history = [...messages, userMessage].map((m) => ({
        role: m.role,
        content: m.content,
      }));

      const patchAssistant = (patch: Partial<ChatMessage>): void => {
        setMessages((prev) => prev.map((m) => (m.id === assistantId ? { ...m, ...patch } : m)));
      };

      try {
        await streamSse(
          {
            path: '/chat',
            body: {
              messages: history,
              knowledgeBaseIds: options.knowledgeBaseIds,
              route: options.route,
              stream: true,
            },
            signal: controller.signal,
          },
          {
            onEvent: (event) => {
              switch (event.type) {
                case 'citations': {
                  const citations = Array.isArray(event.citations)
                    ? (event.citations as Citation[])
                    : [];
                  patchAssistant({ citations });
                  break;
                }
                case 'token': {
                  const delta = typeof event.delta === 'string' ? event.delta : '';
                  if (!delta) break;
                  setMessages((prev) =>
                    prev.map((m) =>
                      m.id === assistantId ? { ...m, content: m.content + delta } : m,
                    ),
                  );
                  break;
                }
                case 'usage': {
                  const inputTokens = Number(event.inputTokens) || 0;
                  const outputTokens = Number(event.outputTokens) || 0;
                  setUsage({ inputTokens, outputTokens });
                  break;
                }
                case 'error': {
                  const code = typeof event.code === 'string' ? event.code : '';
                  const message = typeof event.message === 'string' ? event.message : '发生错误';
                  // RETRIEVAL_DEGRADED 是降级提示，不标记消息失败
                  if (code === 'RETRIEVAL_DEGRADED') {
                    options.onNotice?.(message);
                  } else {
                    patchAssistant({ error: message });
                  }
                  break;
                }
                default:
                  break;
              }
            },
            onError: (error) => {
              patchAssistant({ error: error.message });
            },
          },
        );
      } catch (error) {
        patchAssistant({
          error: error instanceof Error ? error.message : '请求失败',
        });
      } finally {
        patchAssistant({ streaming: false });
        setIsStreaming(false);
        inFlightRef.current = false;
        controllerRef.current = null;
      }
    },
    [messages, options],
  );

  return { messages, send, stop, reset, isStreaming, usage };
}
