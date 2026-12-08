import { describe, expect, it } from 'vitest';
import { createChatSession } from './chat-session';

function begin(session: ReturnType<typeof createChatSession>) {
  const turn = session.begin();
  if (!turn) throw new Error('预期可开始一轮新对话');
  return turn;
}

describe('调试台会话的生命周期', () => {
  it('后续请求使用服务端实际返回的 ID，兼容旧版 start', () => {
    const session = createChatSession();
    const first = begin(session);
    expect(first.conversationId).toBeUndefined();
    expect(first.accept({ type: 'start' })).toBe(true);
    first.finish();

    const second = begin(session);
    expect(second.conversationId).toBeUndefined();
    second.accept({ type: 'start', conversationId: 'saved-1' });
    second.finish();
    const third = begin(session);
    expect(third.conversationId).toBe('saved-1');
    third.accept({ type: 'start', conversationId: 'replacement' });
    third.finish();
    expect(begin(session).conversationId).toBe('replacement');
  });

  it('停止时保留会话 ID 和已到达的数据，同时拒绝迟到事件', () => {
    const session = createChatSession();
    const turn = begin(session);
    turn.accept({ type: 'start', conversationId: 'keep' });
    expect(session.begin()).toBeNull();

    session.stop();

    expect(turn.signal.aborted).toBe(true);
    expect(turn.accept({ type: 'start', conversationId: 'stale' })).toBe(false);
    expect(turn.finish()).toBe(true);
    expect(begin(session).conversationId).toBe('keep');
  });

  it('清空后可立刻发送，旧请求的事件和 finally 均不能改变新请求', () => {
    const session = createChatSession();
    const previous = begin(session);
    previous.accept({ type: 'start', conversationId: 'old' });
    session.reset();
    const current = begin(session);

    expect(previous.signal.aborted).toBe(true);
    expect(current.conversationId).toBeUndefined();
    expect(current.accept({ type: 'start', conversationId: 'new' })).toBe(true);
    expect(previous.accept({ type: 'start', conversationId: 'stale' })).toBe(false);
    expect(previous.finish()).toBe(false);
    expect(session.begin()).toBeNull();
    current.finish();
    expect(begin(session).conversationId).toBe('new');
  });

  it('切换工作区后创建的调试台拥有独立的会话', () => {
    const oldWorkspace = createChatSession();
    const oldTurn = begin(oldWorkspace);
    oldTurn.accept({ type: 'start', conversationId: 'private' });
    oldWorkspace.reset();
    const newWorkspace = createChatSession();

    expect(begin(newWorkspace).conversationId).toBeUndefined();
    expect(oldTurn.accept({ type: 'usage' })).toBe(false);
    expect(oldTurn.finish()).toBe(false);
  });
});
