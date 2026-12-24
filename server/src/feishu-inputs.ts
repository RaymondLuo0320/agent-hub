import { randomUUID } from 'node:crypto';
import type { SessionInput } from '../../shared/types.ts';
import { button, card, field, plain, type FeishuEvent, type FeishuTransport } from './feishu.ts';

type Target = { root: string; chat: string };
type Pending = {
  session: string;
  input: SessionInput;
  answers: string[];
  tokens: string[];
  uuid: string;
  message?: string;
  sending?: boolean;
  retryAt?: number;
  failures?: number;
};

function questionCard(p: Pending) {
  const { questions, kind } = p.input;
  const index = p.answers.length;
  const question = questions[index];
  const progress = questions.length > 1 ? ` · ${index + 1}/${questions.length}` : '';
  const title = (kind === 'approval' ? '请求确认' : '请回答') + progress;
  const elements: unknown[] = [];
  if (question.title && question.title !== '请回答') elements.push(field(plain(question.title, 160)));
  elements.push(field(question.text));
  question.options.forEach(({ label, description }, i) => {
    const long = label.length > 80;
    if (description || long) elements.push(field([long ? label : '', description].filter(Boolean).join('\n')));
    const choice = button(long ? `选择第 ${i + 1} 项` : label, 'answer', p.tokens[i]);
    elements.push({ ...choice, width: 'fill', type: kind === 'question' && !i ? 'primary' : 'default' });
  });
  if (question.allowText) elements.push({
    tag: 'input', width: 'fill',
    placeholder: { tag: 'plain_text', content: question.options.length ? '或填写其他答案，按回车提交' : '填写答案，按回车提交' },
    behaviors: [{ type: 'callback', value: { command: 'answer', token: p.tokens.at(-1) } }],
  });
  const prompt = card(title, elements);
  if (kind === 'approval') prompt.header.template = 'orange';
  return prompt;
}

function step(input: SessionInput, index: number) {
  const q = input.questions[index];
  return { uuid: randomUUID(), tokens: Array.from({ length: q.options.length + Number(!!q.allowText) }, () => randomUUID()) };
}

// A prompt lives only as long as the Node's request. No questions or draft answers in the outbox/history.
export class FeishuInputs {
  private pending = new Map<string, Pending>();
  private transport: FeishuTransport;
  private target: (session: string) => Target | undefined;
  private submit: (session: string, id: string, answers: string[]) => Promise<void>;

  constructor(transport: FeishuTransport, target: FeishuInputs['target'], submit: FeishuInputs['submit']) {
    this.transport = transport;
    this.target = target;
    this.submit = submit;
  }

  waiting(session: string) {
    return [...this.pending.values()].some(p => p.session === session && p.input.blocking);
  }

  sync(session: string, inputs: SessionInput[]) {
    for (const [key, p] of this.pending) {
      if (p.session !== session || inputs.some(input => input.id === p.input.id)) continue;
      this.pending.delete(key);
      if (p.message && !p.sending) void this.finish(p, '请求已结束');
    }
    for (const input of inputs) {
      const key = `${session}:${input.id}`;
      if (!this.pending.has(key)) this.pending.set(key, { session, input, answers: [], ...step(input, 0) });
    }
  }

  async flush(now: number) {
    for (const [key, p] of this.pending) {
      if (p.message || p.sending || (p.retryAt ?? 0) > now) continue;
      const target = this.target(p.session);
      if (!target || !this.transport.replyCard) continue;
      p.sending = true;
      try {
        const sent = await this.transport.replyCard(target.root, questionCard(p), p.uuid);
        if (!sent?.message) throw new Error('未收到卡片消息 ID');
        p.message = sent.message;
        if (this.pending.get(key) !== p) await this.finish(p, '请求已结束');
      } catch {
        p.failures = (p.failures ?? 0) + 1;
        p.retryAt = now + Math.min(300_000, 2500 * 2 ** p.failures);
        if (p.failures === 2 && this.pending.get(key) === p) {
          await this.transport.reply(target.root, '有待处理的请求，互动卡片发送失败。正在重试，请查看原会话。', randomUUID()).catch(() => {});
        }
      } finally { p.sending = false; }
    }
  }

  async answer(event: Extract<FeishuEvent, { kind: 'action' }>) {
    for (const [key, p] of this.pending) {
      if (p.message !== event.root || p.sending || this.target(p.session)?.chat !== event.chat) continue;
      const i = p.tokens.indexOf(event.token!);
      if (i < 0) continue;
      const q = p.input.questions[p.answers.length];
      const answer = q.options[i]?.label ?? event.input?.trim();
      if (!answer) return;
      p.answers.push(answer);
      p.sending = true;
      if (p.answers.length < p.input.questions.length) {
        Object.assign(p, step(p.input, p.answers.length));
        try { await this.transport.updateRoot(p.message, questionCard(p)); }
        catch { p.message = undefined; } // Repost the next question if updating the card failed.
        p.sending = false;
        if (this.pending.get(key) !== p) await this.finish(p, '请求已结束');
        return;
      }
      let receipt = '已提交';
      try { await this.submit(p.session, p.input.id, p.answers); }
      catch { receipt = '提交结果未确认，请检查原会话。'; }
      if (this.pending.get(key) === p) this.pending.delete(key);
      await this.finish(p, receipt, p.answers);
      return;
    }
  }

  private async finish(p: Pending, title: string, answers?: string[]) {
    if (!p.message) return;
    const summary = p.input.questions.map((q, i) => field(plain(
      [q.title === '请回答' ? '' : q.title, q.text, answers?.[i] && `所选答案：${answers[i]}`].filter(Boolean).join('\n'), 1200)));
    try { await this.transport.updateRoot(p.message, card(title, summary)); }
    catch {
      const target = this.target(p.session);
      if (target && answers) await this.transport.reply(target.root, title, randomUUID()).catch(() => {});
    }
  }
}
