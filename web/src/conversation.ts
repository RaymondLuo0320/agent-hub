import type { Device, LiveState, Message, Session } from './api.ts';

// Merge a single session, keeping a live copy when history overlaps it.
export function mergeMessages(id: string, previous: Message[], incoming: Message[],
  echoes?: { used: Set<number>; onMatch?: (seq: number) => void }): Message[] {
  const bySeq = new Map(previous.filter(m => m.seq >= 0).map(m => [m.seq, m]));
  const pending = previous.filter(m => m.seq < 0);
  for (const m of incoming) {
    if (m.sessionId !== id || m.seq < 0 || bySeq.has(m.seq)) continue;
    bySeq.set(m.seq, m);
    if (m.role === 'user' && !echoes?.used.has(m.seq)) {
      const index = pending.findIndex(p => p.text === m.text && p.time <= m.time);
      if (index !== -1) {
        pending.splice(index, 1);
        echoes?.used.add(m.seq);
        echoes?.onMatch?.(m.seq);
      }
    }
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq).concat(pending);
}

export function rewindReadMarks(marks: Map<string, number>, before: ReadonlyMap<string, Session>, after: Session[], activeId?: string) {
  let next = marks;
  for (const session of after) {
    if (!marks.has(session.id)) continue;
    const previous = before.get(session.id);
    const knownRewind = previous !== undefined && previous.lastSeq > session.lastSeq;
    const storedRewind = previous === undefined && activeId !== session.id && marks.get(session.id)! > session.lastSeq;
    if (!knownRewind && !storedRewind) continue;
    if (next === marks) next = new Map(marks);
    next.delete(session.id);
  }
  return next;
}

export function terminalStatus(status: string) {
  return status === 'idle' || status === 'done' || status === 'error';
}

export function acceptsLiveState(selected: string | undefined, session: Session | undefined, devices: Device[]) {
  return session !== undefined && selected === session.id && devices.some(d => d.id === session.deviceId && d.online);
}

export function sessionBadge(s: Session, readSeq: number, live?: LiveState) {
  if (live?.running) return { icon: '🏃', cls: 'running', label: '活跃中' };
  if (live && live.pendingInput.length > 0) return { icon: '❓', cls: 'waiting_input', label: '待输入' };
  if (s.status === 'running') return { icon: '🏃', cls: 'running', label: '活跃中' };
  if (s.outcome === 'failure') return { icon: '❌', cls: 'failure', label: '执行失败' };
  if (s.outcome === 'cancellation') return { icon: '⏹', cls: 'cancellation', label: '执行已中断' };
  if (s.lastSeq > readSeq) return { icon: '🔵', cls: 'unread', label: s.outcome === 'success' ? '已完成未读' : '有未读消息' };
  if (s.outcome === 'success') return { icon: '✅', cls: 'success', label: '执行完成' };
  return { icon: '💤', cls: 'idle', label: s.outcome === 'unverifiable' ? '空闲 · 上次结果未确认' : '空闲' };
}

export type Notice = { kind: 'error' | 'queued' | 'accepted'; text: string };
export function deliveryNotice(delivery: 'accepted' | 'queued', previous?: Notice): Notice {
  if (delivery === 'queued' && previous?.kind === 'queued') return previous;
  return delivery === 'queued' ? { kind: 'queued', text: '消息已排队，等待执行。' }
    : { kind: 'accepted', text: '消息已接收。' };
}
