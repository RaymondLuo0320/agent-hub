import type fs from 'node:fs';
import type { SessionMessage, SessionStatus, SessionTurnResult, TurnOutcome } from '../../shared/types.ts';
import { scanDshSessions, scanDshEvents, type DshEvent } from './dsh-file.ts';
import { FileAdapter, injectedText, publicText, type FileSession, type Projection } from './adapter-projection.ts';

function humanText(message: any): string {
  if (!message || (message.role !== undefined && message.role !== 'user')) return '';
  if (message.source !== undefined && message.source?.kind !== 'user') return '';
  const text = typeof message.content === 'string' ? message.content : publicText(message.content, 'text', true);
  return injectedText(text) ? '' : text;
}

function endOutcome(reason: any): TurnOutcome {
  switch (typeof reason === 'string' ? reason : reason?.kind) {
    case 'completed': case 'success': return 'success';
    case 'interrupted': case 'aborted': case 'cancelled': case 'canceled': return 'cancellation';
    case 'blocked': case 'error': case 'failed': case 'max-tokens': return 'failure';
    default: return 'unverifiable';
  }
}

function messageFor(event: DshEvent, sessionId: string, seq: number, fallbackTime: number): SessionMessage | null {
  const data = event.data;
  let role: string = 'system';
  let text: string = '';
  switch (event.type) {
    case 'user/message': role = 'user'; text = humanText(data); break;
    case 'assistant/message': {
      const msg = data?.message;
      if (!msg || (msg.role !== undefined && msg.role !== 'assistant') || (msg.source && msg.source.kind !== 'model')) return null;
      if (msg.channel != null && !['commentary', 'final'].includes(msg.channel)) return null;
      role = 'assistant'; text = publicText(msg.content, 'text'); break;
    }
    case 'agent/inbox/spliced':
      // DSH also persists an ordinary user/message for the same accepted prompt.
      // Inbox bookkeeping must not display or replay that prompt a second time.
      return null;
    case 'tool/call': role = 'tool'; text = '工具调用'; break;
    case 'tool/result': role = 'tool'; text = '工具已返回'; break;
    case 'approval/asked': role = 'system'; text = '等待批准'; break;
    case 'turn/end':
      if (endOutcome(data?.reason) !== 'cancellation') return null;
      role = 'system'; text = '执行已中断'; break;
    default: return null;
  }
  if (!text.trim()) return null;
  return { sessionId, seq, time: typeof event.time === 'number' ? event.time : fallbackTime, kind: role === 'system' ? 'status' : role, role, text };
}

export class DshAdapter extends FileAdapter {
  name = 'dsh';
  private root?: string;
  constructor(root?: string) { super(); this.root = root; }

  list(collect?: (localId: string) => boolean): FileSession[] {
    const files = scanDshSessions(this.root);
    this.forgetMissing(new Set(files.map(f => f.file)));
    const result: FileSession[] = [];
    for (const f of files) {
      try {
        const meta = this.metadata(f.sessionId, f.file, collect && (collect(f.sessionId) ? 'live' : false));
        if (meta) result.push(meta);
      } catch { console.warn('[dsh] session file unavailable'); }
    }
    return result;
  }

  protected project(localId: string, file: string, stat: fs.Stats, from: number, _files: string[], sizes: number[]): Projection | null {
    let status: SessionStatus = 'idle';
    let outcome: TurnOutcome | undefined;
    let turn: number | undefined;
    let startSeq = 0, reported = false;
    let explicitTitle = '', firstPrompt = '';
    const messages: SessionMessage[] = [];
    const results: SessionTurnResult[] = [];
    const settle = (i: number, result: TurnOutcome) => {
      status = 'idle'; outcome = result;
      if (startSeq && !reported && i >= from) results.push({ seq: i + 1, startSeq, outcome: result });
      reported = true;
    };
    const { header, count } = scanDshEvents(file, sizes[0], (e, i) => {
      if (!e || typeof e.type !== 'string') return;
      const d = e.data;
      switch (e.type) {
        case 'session/title': if (typeof d?.title === 'string' && !injectedText(d.title)) explicitTitle = d.title; break;
        case 'turn/start': turn = d?.turn; status = 'running'; outcome = undefined; startSeq = i + 1; reported = false; break;
        case 'user/message': {
          const prompt = humanText(d);
          if (prompt) {
            firstPrompt ||= prompt.trim().slice(0, 40); status = 'running'; outcome = undefined;
            if (!startSeq || reported) { startSeq = i + 1; reported = false; }
          }
          break;
        }
        case 'approval/asked': status = 'waiting_input'; break;
        case 'approval/decided': if (status === 'waiting_input') status = 'running'; break;
        case 'session/end-seed': turn = undefined; settle(i, 'unverifiable'); break;
        case 'assistant/message':
          if (d?.interrupted === true) settle(i, 'cancellation');
          break;
        case 'turn/end':
          if (turn !== undefined && d?.turn !== undefined && d.turn !== turn) break;
          settle(i, endOutcome(d?.reason)); break;
      }
      if (i < from) return;
      const message = messageFor(e, localId, i + 1, stat.mtimeMs);
      if (message) messages.push(message);
    });
    if (!header) return null;
    return { messages, results, meta: { id: '', deviceId: '', localId, agent: this.name, title: explicitTitle || firstPrompt || localId,
      cwd: typeof header.cwd === 'string' ? header.cwd : '', status, outcome, createdAt: typeof header.createdAt === 'number' ? header.createdAt : stat.birthtimeMs,
      updatedAt: stat.mtimeMs, lastSeq: count, file } };
  }
}
