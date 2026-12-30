import { randomUUID } from 'node:crypto';
import type { SessionInput } from '../../shared/types.ts';
import type { InputEvent } from './adapter-projection.ts';
import type { CodexAppServerClient } from './codex-app-server.ts';
import { codexInput } from './codex-input.ts';

type Pending = {
  threadId: string;
  turnId?: string;
  client?: CodexAppServerClient;
  itemId?: string;
  requestId?: string | number;
  input: SessionInput;
  respond: (answers: string[]) => void | Promise<unknown>;
};

type AsyncQuestion = { title: string; options?: string[] | null };

export function asyncQuestions(questions: AsyncQuestion[]): SessionInput['questions'] {
  return questions.map(q => ({
    title: '请回答', text: q.title, options: (q.options ?? []).map(label => ({ label })), allowText: true,
  }));
}

function asyncReply(itemId: string, questions: SessionInput['questions'], answers: string[]) {
  const reply = questions.map((q, index) => ({
    questionItemId: JSON.stringify(['request_user_input_async', itemId, index]),
    question: q.text, answer: answers[index],
  }));
  return `<send_user_message_question_reply>\n${JSON.stringify(reply)}\n</send_user_message_question_reply>`;
}

// Only the original connection can answer a server request. Never infer RPC IDs from history.
export class CodexPrompts {
  private pending = new Map<string, Pending>();
  onChange?: (threadId: string) => void;

  list(threadId: string) {
    return [...this.pending.values()].filter(p => p.threadId === threadId).map(p => p.input);
  }

  isAsync(id: string) { return !!this.pending.get(id)?.itemId; }

  private forget(id: string) {
    const pending = this.pending.get(id);
    if (pending && this.pending.delete(id)) this.onChange?.(pending.threadId);
  }

  async answer(threadId: string, id: string, answers: string[]) {
    const pending = this.pending.get(id);
    if (!pending || pending.threadId !== threadId) throw new Error('问题已结束');
    const sent = pending.respond(answers);
    this.forget(id);
    await sent;
  }

  clearAsync(threadId: string, itemId?: string) {
    for (const [id, p] of this.pending) {
      if (p.threadId === threadId && p.itemId && (!itemId || p.itemId === itemId)) this.forget(id);
    }
  }

  // Desktop and app-server both record async questions in the rollout. Consume them from
  // this one source, including questions that outlive the turn and have no server request id.
  project(threadId: string, events: InputEvent[], send: (text: string) => Promise<void>) {
    for (const event of events) {
      if (event.type !== 'question') {
        this.clearAsync(threadId, event.type === 'answered' ? event.itemId : undefined);
        continue;
      }
      const { itemId, questions } = event;
      const id = randomUUID();
      this.pending.set(id, { threadId, itemId, input: { id, kind: 'question', blocking: false, questions },
        respond: answers => send(asyncReply(itemId, questions, answers)) });
      this.onChange?.(threadId);
    }
  }

  attach(client: CodexAppServerClient, owns: (threadId: string, turnId?: string) => boolean) {
    // File approvals only carry an itemId. Keep the path and change kind from item/started.
    const edits = new Map<string, { threadId: string; turnId: string; changes: { path: string; kind: { type: string } }[] }>();
    const clear = (match: (p: { threadId: string; turnId?: string }) => boolean) => {
      for (const [id, edit] of edits) if (match(edit)) edits.delete(id);
      for (const [id, p] of this.pending) if (p.client === client && match(p)) this.forget(id);
    };
    client.on('item/started', ({ threadId, turnId, item }) => {
      if (owns(threadId) && item?.type === 'fileChange') {
        const changes = item.changes.map(({ path, kind }: { path: string; kind: { type: string } }) => ({ path, kind }));
        edits.set(item.id, { threadId, turnId, changes });
      }
    });
    client.on('serverRequest', ({ id: requestId, method, params }) => {
      if (!owns(params?.threadId)) return;
      const { threadId, turnId, itemId } = params;
      const edit = edits.get(itemId);
      const changes = edit && edit.threadId === threadId && edit.turnId === turnId ? edit.changes : undefined;
      const prompt = codexInput(method, params, changes, !!turnId && owns(threadId, turnId));
      if (!prompt) return;
      const id = randomUUID();
      this.pending.set(id, { threadId, turnId, client, requestId, input: { ...prompt.input, id },
        respond: answers => client.respond(requestId, prompt.result(answers)) });
      this.onChange?.(threadId);
    });
    client.on('item/completed', ({ item }) => {
      if (item?.type === 'fileChange') edits.delete(item.id);
    });
    client.on('serverRequest/resolved', ({ threadId, requestId }) => {
      for (const [id, p] of this.pending) {
        if (p.client === client && p.threadId === threadId && p.requestId === requestId) this.forget(id);
      }
    });
    client.on('turn/completed', ({ threadId, turn }) => {
      if (turn?.status !== 'inProgress') clear(p => p.threadId === threadId && p.turnId === turn?.id);
    });
    client.on('thread/closed', ({ threadId }) => clear(p => p.threadId === threadId));
    client.once('disconnected', () => clear(() => true));
  }
}
