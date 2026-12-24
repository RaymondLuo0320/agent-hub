import { createHash, randomUUID } from 'node:crypto';
import { button, card, field, plain } from './feishu.ts';
import { findPeers, summarize } from './peer-report.mjs';
import { replay } from './peer-replay.mjs';

// Reversible Hub label, not a destructive operation on the Feishu chat.
function settled(timeline, state) {
  const { conclusion, commitments, conflicts } = state.minutes;
  if (state.manual || state.interrupted.length || conflicts.length ||
      !['decision-recorded', 'verified-recovery', 'maintenance-recovery-recorded'].includes(conclusion.status) ||
      commitments.some(t => t.status !== 'fulfilled')) return false;
  const answered = new Set(), receipts = new Map();
  for (const { event } of timeline) {
    if (event.kind === 'ack') {
      const [id] = event.causes;
      if (!receipts.has(id)) receipts.set(id, new Set());
      receipts.get(id).add(event.actor.peerId);
    }
    if (event.kind === 'reply') answered.add(event.causes[0]);
  }
  return timeline.every(({ event }) => {
    if (event.kind === 'ask' && !answered.has(event.id)) return false;
    if (event.transport !== 'queued') return true;
    return (event.targets ?? [event.target]).every(p => p && receipts.get(event.id)?.has(p.peerId));
  });
}

// A case is not a native session. Never route its replies to an arbitrary session on the device.
export function peerTopic(db, mail, transport, cfg, caseId, names = {}) {
  const group = cfg.peerGroup;
  const scope = group ? `group:${group.chat}` : `${cfg.appId}:${cfg.tenant ?? ''}:${cfg.owner}`;
  db.exec(`CREATE TABLE IF NOT EXISTS feishu_peer_topics (
    scope TEXT, case_id TEXT, uid TEXT NOT NULL, root TEXT, chat TEXT, thread TEXT,
    cursor INTEGER NOT NULL DEFAULT 0, shown TEXT, PRIMARY KEY(scope,case_id)
  );
  CREATE TABLE IF NOT EXISTS feishu_peer_pending_minutes (
    uid TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(uid,seq)
  )`);
  db.prepare('INSERT OR IGNORE INTO feishu_peer_topics(scope,case_id,uid,cursor) VALUES (?,?,?,?)')
    .run(scope, caseId, randomUUID(), (group?.firstSeq ?? 1) - 1);
  const row = () => db.prepare('SELECT * FROM feishu_peer_topics WHERE scope=? AND case_id=?').get(scope, caseId);
  const { uid } = row();
  const key = suffix => createHash('sha256').update(`${uid}:${suffix}`).digest('hex').slice(0, 36);
  const review = () => mail({ op: 'review', caseId });
  // The app-scoped OpenID locates the DM, not the person or any of their Agents.
  const origin = event => ({ ownerId: group ? event.ownerId : cfg.ownerId,
    via: { channel: 'feishu', appId: cfg.appId, topicId: uid } });
  const agentName = ({ peerId, alias }) => {
    const label = alias || (Object.hasOwn(names, peerId) && names[peerId]);
    return label && label !== peerId ? `${label} (${peerId})` : peerId;
  };
  function speaker(person, via) {
    if (person.peerId !== '@human') return agentName(person);
    if (person.ownerId) return !group && person.ownerId === cfg.ownerId ? '你' : `人工 · ${person.ownerId}`;
    return via?.topicId === uid ? '你' : '人工';
  }
  const control = state => {
    const retry = state.manual && state.interrupted.length > 0;
    return {
      token: key(`control:${state.revision}:${retry ? 'retry' : 'normal'}`),
      label: !state.manual ? '人工接管' : retry ? '恢复并重试中断的信' : '恢复自动收件',
    };
  };
  const history = () => mail({ op: 'history', caseId }).events;
  const members = () => mail({ op: 'members', caseId }).members;
  const localTime = when => new Date(when).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  function speak(event, state) {
    const text = (event.textWithMentions ?? event.text).trim();
    if (!text) return false;
    const id = `note:${key(event.message)}`;
    if (history().some(e => e.id === id || e.id === `note:${event.message}`)) return false;
    const send = (op, data, extra) => mail({ op, caseId, from: '@human', id, ...origin(event), data, ...extra });
    const feedback = message => send('feedback', { text: message }).status === 'recorded';
    const directory = mail({ op: 'directory' }).directory;
    const ids = members();
    const roster = () => `参会：${ids.join('、') || '暂无'}\n可邀请：${directory.map(p => p.peerId)
      .filter(peer => !ids.includes(peer)).join('、') || '暂无'}`;
    if (text === '/成员') return feedback(roster());
    if (/^\/找(?:\s|$)/.test(text)) {
      const matches = findPeers(directory, { search: text.slice(2) });
      return feedback(matches.map(p => [agentName(p), p.project, p.service, p.environment, p.role,
        p.description, p.addresses?.length && `业务地址：${p.addresses.join('、')}`,
        p.endpoint?.agent ?? p.endpoint?.adapter, `设备 IP：${p.endpoint?.ip || '未知'}`, p.progress]
        .filter(Boolean).join(' · ')).join('\n') || '未找到匹配的 Agent。发 /找 查看全部。');
    }
    const tasks = state.minutes.commitments;
    if (text === '/待办') {
      const due = mail({ op: 'schedule-list', caseId }).items;
      return feedback(tasks.map((task, index) => {
        const when = due.find(item => item.task === task.id)?.due;
        const status = { open: '待办', reported: '已报告', fulfilled: '已验证' }[task.status] ?? '记录冲突';
        return `${index + 1}. ${task.owner.peerId} · ${status}：${task.promise}` +
          (when ? `（跟进：${localTime(when)} 北京时间）` : '');
      }).join('\n') || '暂无待办。');
    }
    if (/^\/跟进(?:\s|$)/.test(text)) {
      const [, number, minutes] = text.match(/^\/跟进\s+(\d+)(?:\s+(\d+))?$/) ?? [];
      const task = tasks[Number(number) - 1];
      const due = Date.now() + Number(minutes ?? 0) * 60000;
      if (!task || !Number.isFinite(new Date(due).getTime())) return feedback('先用 /待办 查看编号，再发 /跟进 编号 [分钟数]。');
      const result = send('schedule', { due }, { ref: task.id });
      return result.error ? feedback('该项已不在待办中。') : true;
    }
    if (/^\/全体(?:\s|$)/.test(text)) {
      const body = text.slice(3).trim();
      if (!body) return feedback('用法：/全体 通知内容');
      return send('broadcast', { text: body }).status === 'queued';
    }
    const addressed = text.match(/^\/(邀请|问)(?:\s+(\S+)(?:\s+([\s\S]+))?)?$/);
    if (!addressed) return send('note', { text }).status === 'recorded';
    const [, command, target, body] = addressed;
    const invite = command === '邀请';
    if (!target || (!invite && !body)) return feedback(invite ? '用法：/邀请 成员 [原因]' : '用法：/问 成员 问题');
    const candidates = directory.filter(p => {
      const alias = p.alias || (Object.hasOwn(names, p.peerId) ? names[p.peerId] : '');
      return p.peerId === target || (p.ownerId && p.peerId === `${p.ownerId}/${target}`) ||
        alias === target || alias.split(' · ')[0] === target;
    });
    const exact = directory.find(p => p.peerId === target || (!p.ownerId && `./${p.peerId}` === target));
    const to = target.includes('/') ? exact?.peerId : candidates.length === 1 ? candidates[0].peerId : null;
    if (!to) {
      const choices = candidates.map(p => p.ownerId ? p.peerId : `./${p.peerId}`);
      return feedback(`无法唯一匹配 ${target}，请使用完整地址。\n${choices.join('、') || roster()}`);
    }
    const result = send(invite ? 'invite' : 'ask', { text: body ?? '邀请参与讨论' }, { to });
    if (result.status === 'already-joined') return feedback(`${to} 已在讨论中。`);
    return result.status === 'queued';
  }
  function dispatch(event) {
    const binding = row();
    if (!binding.root || event.chat !== binding.chat || event.kind === 'recall') return false;
    if (event.kind === 'text') {
      if (!(group && !group.project && !event.related) &&
        (!event.related || (event.root ? event.root !== binding.root : !binding.thread || event.thread !== binding.thread)
        || (event.thread && binding.thread && event.thread !== binding.thread))) return false;
    } else if (event.root !== binding.root || event.action !== 'select') return false;
    return db.transaction(() => {
      const state = review();
      if (event.kind === 'text') return speak(event, state);
      if (event.token !== control(state).token) return false;
      const result = mail({ op: state.manual ? 'release' : 'takeover', caseId,
        revision: state.revision, id: `control:${event.token}`, ...origin(event) });
      if (result.status !== 'recorded') return false;
      // Only the explicitly labelled retry action can release a native turn for a second attempt.
      if (state.manual) for (const { peer, ref } of state.interrupted) {
        mail({ op: 'retry', from: peer, caseId, ref });
      }
      return true;
    }).immediate();
  }

  function render(event, parent) {
    const who = speaker(event.actor, event.via);
    switch (event.kind) {
      case 'objective': return `讨论目的：${event.text}`;
      case 'ask': return `${who} → ${agentName(event.target)}\n${event.text}`;
      case 'reply': return `${who} 回复 ${speaker(event.target, parent?.via)}\n${event.text}`;
      case 'invite': return `${who} 邀请 ${agentName(event.target)} · 已入箱，等待确认\n${event.text ?? ''}`;
      case 'join': return `${who} 加入讨论，正在收取背景资料。`;
      case 'broadcast': return `${who} → 全体（${event.targets.map(p => p.peerId).join('、')}）\n${event.text}`;
      case 'feedback': return event.via?.topicId === uid ? event.text : undefined;
      case 'schedule': return `已安排跟进 ${event.owner}：${event.text}\n${localTime(event.due)}（北京时间）`;
      case 'followup': return `已向 ${event.owner} 询问进度：${event.text}`;
      case 'check-in': return `${who} 反馈进度：${event.text}`;
      case 'completion-report': return event.targets && event.text ? `${who} 已报告：${event.text}\n依据：${event.evidence}` : undefined;
      case 'takeover': return `${who} 已接管。自动收件暂停，话题内的意见将带入后续讨论。`;
      case 'handback': return `${who} 已恢复自动收件。`;
      case 'note': return event.via?.topicId === uid
        ? group ? undefined : '你的意见已记入本次讨论。' : `${who} 补充：${event.text}`;
    }
  }

  async function flush() {
    const binding = row();
    const state = review();
    if (!state.minutes) throw new Error('No discussion to publish');
    const events = history();
    // Conflicting retries are in the audit log but never acknowledge another recipient's delivery.
    const { timeline } = replay(events, caseId);
    const shared = timeline.findLast(row => row.seq >= (group?.firstSeq ?? 1) && row.event.kind === 'share')?.event;
    const confirmed = share => share.targets.every(p => timeline.some(({ event: e }) =>
      e.kind === 'ack' && e.actor.peerId === p.peerId && e.causes.includes(share.id)));
    const complete = shared && confirmed(shared);
    const { label, token } = control(state);
    const newer = group && shared && timeline.some(({ seq, event }) => seq > shared.through && event !== shared &&
      !['feedback', 'ack', 'takeover', 'handback'].includes(event.kind));
    const archived = group && complete && !newer && settled(timeline, state);
    const status = state.manual ? '人工接管中' : newer ? '讨论中 · 有新进展' :
      complete ? '本版纪要已确认' : shared ? '正在确认纪要' : '讨论中';
    const directory = new Map(mail({ op: 'directory' }).directory.map(p => [p.peerId, p]));
    const people = members().map(peerId => agentName(directory.get(peerId) ?? { peerId }));
    async function publishRoot(status) {
      const shown = JSON.stringify(['commands-v2', group?.project, status, token, people]);
      if (binding.shown === shown) return;
      const content = card(`Agent 协作 · ${caseId}`, [
        field([status, ...people].join(' · ')),
        field(plain(state.minutes.objective?.text || '尚无讨论目的', 600)),
        ...(group?.project ? [field('请在本卡片的话题中发言。')] : []),
        field('/问 成员 问题 · /全体 通知 · /邀请 成员\n/成员 · /找 业务名或地址 · /待办 · /跟进 编号'),
        ...(state.manual ? [field('收件已暂停，恢复后处理排队消息。')] : []),
        button(label, 'select', token),
      ]);
      if (!binding.root) {
        const created = await transport.createRoot(content, uid, group?.chat);
        Object.assign(binding, created);
        db.prepare('UPDATE feishu_peer_topics SET root=?,chat=?,thread=? WHERE uid=?')
          .run(created.root, created.chat, created.thread ?? null, uid);
      } else await transport.updateRoot(binding.root, content);
      db.prepare('UPDATE feishu_peer_topics SET shown=? WHERE uid=?').run(shown, uid);
    }
    if (!archived || !binding.root) await publishRoot(status);
    for (const { seq, event } of timeline) {
      if (seq <= binding.cursor) continue;
      const i = seq - 1;
      const parent = ['ack', 'reply'].includes(event.kind) && timeline.find(r => r.event.id === event.causes[0])?.event;
      let text = render(event, parent);
      if (event.kind === 'ack' && ['invite', 'join'].includes(parent?.kind)) {
        text = `${agentName(event.actor)} 已确认加入，已收到截至 #${parent.through} 的讨论背景。`;
      } else if (event.kind === 'ack' && parent?.kind === 'broadcast' && confirmed(parent)) {
        const last = timeline.findLast(r => r.event.kind === 'ack' && r.event.causes.includes(parent.id));
        if (last.seq === seq) text = `全员通知已收齐：${parent.targets.map(agentName).join('、')}。`;
      }
      let result;
      if (event.kind === 'share') {
        db.prepare('INSERT OR IGNORE INTO feishu_peer_pending_minutes VALUES(?,?)').run(uid, seq);
      } else if (text) result = await transport.reply(binding.root, plain(text, 4000), key(`post:${i}`), event);
      db.prepare('UPDATE feishu_peer_topics SET cursor=?,thread=coalesce(thread,?) WHERE uid=?')
        .run(i + 1, result?.thread ?? null, uid);
    }
    // An offline participant must not block later messages or the handback button.
    for (const { seq } of db.prepare('SELECT seq FROM feishu_peer_pending_minutes WHERE uid=? ORDER BY seq').all(uid)) {
      const event = events[seq - 1];
      if (!confirmed(event)) continue;
      const minutes = summarize(events, caseId, event.through);
      const tasks = minutes.commitments.map((t, n) => field(`${n + 1}. ${agentName(t.owner)}：${plain(t.promise, 600)}`));
      await transport.replyCard(binding.root, card(`会议纪要 · #${event.through}`, [
        field(`目的：${plain(minutes.objective?.text || '未记录', 500)}`),
        field(`结论：${plain(minutes.conclusion.text || '尚未达成结论', 900)}`),
        field(`待办 · ${tasks.length} 项`), ...tasks,
        field(`${event.targets.length} 位参与者已确认本版纪要。确认不代表待办已完成。`),
      ]), key(`post:${seq - 1}`), event);
      db.prepare('DELETE FROM feishu_peer_pending_minutes WHERE uid=? AND seq=?').run(uid, seq);
    }
    // The group must actually have received the minutes, not just the Agents' ACKs.
    if (archived && history().length === events.length) await publishRoot('已归档');
    return { root: !!binding.root, thread: !!row().thread, complete: !!complete };
  }

  // Re-read after every in-flight write so button events cannot race the polling loop.
  let tail = Promise.resolve();
  function sync() {
    const next = tail.then(flush);
    tail = next.catch(() => {});
    return next;
  }
  async function close() {
    await tail;
    const { root } = row();
    if (!root) return;
    await transport.updateRoot(root, card(`Agent 协作 · ${caseId}`, [
      field('演练窗口已结束 · 可回看话题记录'), field(plain(review().minutes.objective?.text?.split('\n')[0] || caseId, 600)),
    ]));
    db.prepare('UPDATE feishu_peer_topics SET shown=NULL WHERE uid=?').run(uid);
  }
  return { dispatch, sync, close };
}
