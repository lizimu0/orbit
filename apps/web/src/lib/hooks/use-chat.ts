'use client';

import { useCallback, useEffect, useState } from 'react';
import { createChatSession } from '../chat-session';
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

  const [session] = useState(createChatSession);

  useEffect(() => session.reset, [session]);

  const reset = useCallback(() => {
    session.reset();
    setMessages([]);
    setUsage(null);
    setIsStreaming(false);
  }, [session]);

  const send = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      const turn = session.begin();
      if (!turn) return;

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

      // 会话 ID 关联持久化记录，服务端仍从本次请求获取模型上下文。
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
              conversationId: turn.conversationId,
              messages: history,
              knowledgeBaseIds: options.knowledgeBaseIds,
              route: options.route,
              stream: true,
            },
            signal: turn.signal,
          },
          {
            onEvent: (event) => {
              if (!turn.accept(event)) return;
              switch (event.type) {
                case 'citations': {
                  const citations = Array.isArray(event.citations)
                    ? (event.citations as Citation[])
                    : [];
                  patchAssistant({ citations });
                  break;
                }
                case 'token': {
                  const delta = event.delta;
                  if (typeof delta !== 'string' || !delta) break;
                  setMessages((prev) => appendToAssistant(prev, assistantId, delta));
                  break;
                }
                case 'usage': {
                  const inputTokens = Number(event.inputTokens) || 0;
                  const outputTokens = Number(event.outputTokens) || 0;
                  setUsage({ inputTokens, outputTokens });
                  break;
                }
                case 'error': {
                  const message = typeof event.message === 'string' ? event.message : '发生错误';
                  // RETRIEVAL_DEGRADED 是降级提示，不标记消息失败
                  if (event.code === 'RETRIEVAL_DEGRADED') {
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
          },
        );
      } catch (error) {
        if (!turn.signal.aborted) {
          patchAssistant({ error: error instanceof Error ? error.message : '请求失败' });
        }
      } finally {
        if (turn.finish()) {
          patchAssistant({ streaming: false });
          setIsStreaming(false);
        }
      }
    },
    [messages, options, session],
  );

  return { messages, send, stop: session.stop, reset, isStreaming, usage };
}

function appendToAssistant(messages: ChatMessage[], id: string, delta: string): ChatMessage[] {
  return messages.map((message) =>
    message.id === id ? { ...message, content: message.content + delta } : message,
  );
}
