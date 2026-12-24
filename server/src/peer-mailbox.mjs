import { createHash, randomUUID } from 'node:crypto';
import { peerAddress } from '../../shared/types.ts';
import { maintenanceTargets } from './peer-directory.mjs';
import { caseMinutes, summarize } from './peer-report.mjs';
import { caseRoutes, recipientEndpoint, routable, sameEndpoint } from './peer-routes.mjs';

// Compare the submitted intent, not timestamps or directory entries resolved at delivery time.
function fingerprint(request) {
  const json = JSON.stringify(request, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  return createHash('sha256').update(json).digest('hex');
}

const decode = row => JSON.parse(row.body);
const identity = ({ peerId, ownerId, endpoint, alias, project, service, environment, role }) => ({
  ...peerAddress(peerId, ownerId), ...(alias && { alias }), ...(endpoint !== undefined && { endpoint }),
  ...(routable(endpoint) && (project || service || environment || role) &&
    { business: { project, service, environment, role } }),
});
const transportKinds = new Set(['ask', 'reply', 'ack', 'notify', 'share', 'delivery', 'takeover', 'handback', 'note',
  'invite', 'join', 'broadcast', 'followup', 'schedule', 'check-in', 'feedback', 'handoff']);
const day = 24 * 60 * 60_000;

function participants(events) {
  const peers = new Set();
  const seen = new Set();
  for (const event of events) {
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    if (!['@human', '@hub'].includes(event.actor.peerId)) peers.add(event.actor.peerId);
    if (['ask', 'reply', 'invite', 'join'].includes(event.kind) && event.target.peerId !== '@human') peers.add(event.target.peerId);
    if (event.kind === 'notify') event.targets.forEach(peer => peers.add(peer.peerId));
  }
  return peers;
}

export function openMailbox(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS peer_directory (peer TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS peer_log (
      seq INTEGER PRIMARY KEY, case_id TEXT NOT NULL, event_id TEXT NOT NULL,
      intent TEXT NOT NULL, body TEXT NOT NULL,
      UNIQUE(case_id, event_id, intent)
    );
    CREATE INDEX IF NOT EXISTS peer_case ON peer_log(case_id, seq);
    CREATE INDEX IF NOT EXISTS peer_commitments ON peer_log(json_extract(body, '$.actor.peerId'), case_id)
      WHERE json_extract(body, '$.kind') = 'commitment';
    CREATE TABLE IF NOT EXISTS peer_inbox (
      peer TEXT NOT NULL, seq INTEGER NOT NULL REFERENCES peer_log(seq),
      ack INTEGER REFERENCES peer_log(seq), PRIMARY KEY(peer, seq)
    );
    CREATE TABLE IF NOT EXISTS peer_control (
      case_id TEXT PRIMARY KEY, manual INTEGER NOT NULL, revision INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS peer_turn (
      peer TEXT PRIMARY KEY, seq INTEGER NOT NULL REFERENCES peer_log(seq),
      turn TEXT UNIQUE NOT NULL, revision INTEGER NOT NULL, session TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS peer_followups (
      case_id TEXT NOT NULL, task TEXT NOT NULL, owner TEXT NOT NULL, due INTEGER, source TEXT NOT NULL,
      PRIMARY KEY(case_id, task)
    );
    CREATE INDEX IF NOT EXISTS peer_due ON peer_followups(owner,due) WHERE due IS NOT NULL;
  `);
  const routes = caseRoutes(db);
  const lookup = db.prepare('SELECT body FROM peer_directory WHERE peer = ?');
  const directory = db.prepare('SELECT body FROM peer_directory ORDER BY peer');
  const register = db.prepare(`INSERT INTO peer_directory VALUES (?, ?)
    ON CONFLICT(peer) DO UPDATE SET body = excluded.body`);
  const progress = db.prepare(`UPDATE peer_directory
    SET body = json_set(body, '$.progress', ?, '$.progressAt', ?) WHERE peer = ? RETURNING body`);
  const owned = db.prepare(`SELECT DISTINCT case_id FROM peer_log
    WHERE json_extract(body, '$.kind') = 'commitment' AND json_extract(body, '$.actor.peerId') = ?
    ORDER BY case_id`);
  const history = db.prepare('SELECT body FROM peer_log WHERE case_id = ? ORDER BY seq');
  const cases = db.prepare(`SELECT l.case_id AS caseId, max(l.seq) AS lastSeq, coalesce(c.manual,0) AS manual
    FROM peer_log l LEFT JOIN peer_control c USING(case_id) GROUP BY l.case_id ORDER BY lastSeq DESC`);
  const control = db.prepare(`INSERT INTO peer_control VALUES (?, ?, ?)
    ON CONFLICT(case_id) DO UPDATE SET manual=excluded.manual, revision=excluded.revision`);
  const state = db.prepare('SELECT manual, revision FROM peer_control WHERE case_id = ?');
  const pending = db.prepare(`SELECT t.peer, l.event_id AS ref FROM peer_turn t JOIN peer_log l USING(seq)
    WHERE l.case_id = ? AND t.revision != ?`);
  const active = db.prepare(`SELECT t.*, l.body FROM peer_turn t JOIN peer_log l USING(seq) WHERE peer=?`);
  const waiting = db.prepare(`SELECT i.seq, l.case_id, l.body, coalesce(c.revision,0) AS revision, r.endpoint, r.handoff
    FROM peer_inbox i JOIN peer_log l USING(seq) LEFT JOIN peer_control c USING(case_id)
    LEFT JOIN peer_case_route r ON r.case_id=l.case_id AND r.peer=i.peer
    WHERE i.peer=? AND i.ack IS NULL AND coalesce(c.manual,0)=0 ORDER BY i.seq`);
  const reserve = db.prepare('INSERT INTO peer_turn VALUES (?, ?, ?, ?, ?)');
  const clear = db.prepare('DELETE FROM peer_turn WHERE peer=? AND seq=?');
  const versions = db.prepare('SELECT * FROM peer_log WHERE case_id = ? AND event_id = ? ORDER BY seq');
  const insert = db.prepare('INSERT INTO peer_log(case_id,event_id,intent,body) VALUES (?,?,?,?)');
  const deliver = db.prepare('INSERT INTO peer_inbox(peer, seq) VALUES (?, ?)');
  const inbox = db.prepare(`SELECT body FROM peer_inbox JOIN peer_log USING(seq)
    WHERE peer = ? AND ack IS NULL ORDER BY seq`);
  const addressed = db.prepare('SELECT ack FROM peer_inbox WHERE peer = ? AND seq = ?');
  const mark = db.prepare('UPDATE peer_inbox SET ack = ? WHERE peer = ? AND seq = ?');
  const schedule = db.prepare(`INSERT INTO peer_followups(case_id,task,owner,due,source) VALUES(?,?,?,?,?)
    ON CONFLICT(case_id,task) DO UPDATE SET due=excluded.due,source=excluded.source`);
  const due = db.prepare('SELECT * FROM peer_followups WHERE owner=? AND due<=? ORDER BY due,task');
  const unschedule = db.prepare('UPDATE peer_followups SET due=NULL WHERE case_id=? AND task=?');
  const tasksFor = caseId => caseMinutes(history.all(caseId).map(decode), caseId).commitments;
  const outstanding = (caseId, task) => tasksFor(caseId).find(t => t.id === task && t.status === 'open');
  const resolve = id => {
    const row = lookup.get(id);
    return row && identity(decode(row));
  };
  const participant = (caseId, id) => {
    const peer = resolve(id);
    const pinned = routes.get(caseId, id);
    if (peer && pinned && !sameEndpoint(pinned, peer.endpoint)) peer.endpoint = pinned;
    return peer;
  };

  const post = request => {
    const { op, from, caseId, id, to, ref, data = {} } = request;
    const human = op === 'takeover' || op === 'release';
    const kind = op === 'record' ? data.kind : op === 'done' ? 'completion-report' : op === 'release' ? 'handback' : op;
    if (!caseId || !id || (!human && !from) || !kind) return { error: 'Expected caseId, id, from and event kind' };
    const existing = versions.all(caseId, id);
    const intent = fingerprint(request);
    const retry = existing.find(row => row.intent === intent);
    if (retry) return { status: retry === existing[0] ? 'duplicate' : 'conflict', event: decode(retry) };

    const actor = human || op === 'note' || from === '@human'
      ? { peerId: '@human', ...(request.ownerId && { ownerId: request.ownerId }) }
      : op === 'followup' ? { peerId: '@hub' } : participant(caseId, from);
    if (!actor) return { error: 'Unknown sender' };
    // An imported business record can describe a message without sending it or implying a receipt.
    const payload = op === 'record' && transportKinds.has(kind) ? { kind: 'record', data } : { ...data, kind };
    const event = { ...payload, actor, caseId, id, recordedAt: Date.now() };
    if (request.via) event.via = request.via;
    let recipients = [];
    let ackFor;
    if (op === 'handoff') {
      event.previous = routes.get(caseId, from);
      event.destination = resolve(from)?.endpoint;
      if (!event.previous || !routable(event.destination)) return { error: 'No case binding or directory destination' };
      if (!existing.length && sameEndpoint(event.previous, event.destination)) {
        let mixed = false;
        for (const row of waiting.iterate(from)) {
          if (row.case_id !== caseId || row.handoff) continue;
          const original = recipientEndpoint(decode(row), from);
          if (routable(original) && !sameEndpoint(original, event.destination)) { mixed = true; break; }
        }
        if (!mixed) return { status: 'unchanged' };
      }
    } else if (human) {
      if (!history.get(caseId)) return { error: 'Unknown case' };
      const current = state.get(caseId) ?? { revision: 0, manual: 0 };
      if (request.revision !== undefined && request.revision !== current.revision) return { status: 'stale' };
      if (Boolean(current.manual) === (op === 'takeover')) return { status: 'unchanged' };
    } else if (op === 'note' || op === 'feedback') {
      if (!history.get(caseId)) return { error: 'Unknown case' };
    } else if (['invite', 'join', 'broadcast'].includes(op)) {
      const events = history.all(caseId).map(decode);
      if (!events.length) return { error: 'Unknown case' };
      const members = participants(events);
      if (op === 'broadcast') {
        recipients = [...members].filter(peer => peer !== from);
      } else {
        const peer = op === 'join' ? from : to;
        if (members.has(peer) && !existing.length) return { status: 'already-joined' };
        recipients = [peer];
        event.through = events.length;
      }
    } else if (op === 'schedule' || op === 'followup') {
      const task = outstanding(caseId, ref);
      if (!task) return { error: 'No open commitment' };
      event.commitmentId = ref;
      event.causes = [ref];
      event.text = task.promise;
      event.owner = task.owner.peerId;
      if (op === 'followup') recipients = [event.owner];
      else event.due = data.due ?? event.recordedAt;
    } else if (op === 'ask') {
      recipients = [to];
      if (ref) event.causes = [...new Set([ref, ...(data.causes ?? [])])];
    } else if (op === 'ack' || op === 'reply') {
      const original = versions.get(caseId, ref);
      const item = original && addressed.get(from, original.seq);
      if (!item) return { error: 'No such message in this case for this recipient' };
      const parent = decode(original);
      event.causes = op === 'ack' ? [ref] : [...new Set([ref, ...(data.causes ?? [])])];
      if (op === 'ack') {
        if (item.ack !== null && !existing.length) return { status: 'already-acknowledged', ref };
        ackFor = original.seq;
      } else {
        if (parent.actor.peerId === '@human') event.target = parent.actor;
        else recipients = [parent.actor.peerId];
      }
    } else if (op === 'notify') {
      if (ref) {
        const original = versions.get(caseId, ref);
        const parent = original && decode(original);
        if (parent?.kind !== 'notify') return { error: 'Unknown original notice' };
        recipients = parent.targets.map(peer => peer.peerId);
        event.causes = [...new Set([ref, ...(data.causes ?? [])])];
        event.subject ??= parent.subject;
      } else if (to) recipients = [to];
      else if (data.subject) recipients = maintenanceTargets(directory.all().map(decode), data.subject).map(p => p.peerId);
      else return { error: 'Specify a recipient, original notice or maintenance subject' };
    } else if (op === 'done') {
      const events = history.all(caseId).map(decode);
      const task = caseMinutes([...events, event], caseId).commitments.find(item => item.id === data.commitmentId);
      if (task?.evidence?.eventId === id && task.status === 'reported') {
        recipients = [...participants(events)].filter(peer => peer !== from);
        event.text = task.promise;
      }
    } else if (op === 'share') {
      const events = history.all(caseId).map(decode);
      if (!events.length) return { error: 'Unknown case' };
      // Both recipients see the same revision, even if someone replies before the second reads it.
      event.through = events.length;
      recipients = [...participants(events).add(from)];
    } else if (op !== 'record' && op !== 'check-in') return { error: 'Unknown peer operation' };

    const targets = recipients.map(peer => participant(caseId, peer));
    if (targets.some(target => !target)) return { error: 'Unknown recipient' };
    if (['ask', 'reply', 'invite', 'join', 'followup'].includes(op) && targets.length) event.target = targets[0];
    if (['notify', 'share', 'done', 'broadcast'].includes(op)) event.targets = targets;
    if (targets.length && !existing.length) event.transport = 'queued';
    const seq = insert.run(caseId, id, intent, JSON.stringify(event)).lastInsertRowid;
    // Conflicting retries are auditable but never create another delivery or acknowledge a message.
    if (existing.length) return { status: 'conflict', event };
    for (const peer of [actor, ...targets]) routes.pin(caseId, peer);
    if (op === 'handoff') routes.move(caseId, from, event.destination, seq);
    if (human) control.run(caseId, Number(op === 'takeover'), seq);
    if (op === 'schedule') schedule.run(caseId, ref, event.owner, event.due, id);
    if (op === 'share') {
      const first = db.prepare('INSERT OR IGNORE INTO peer_followups(case_id,task,owner,due,source) VALUES(?,?,?,?,?)');
      for (const task of tasksFor(caseId)) {
        if (task.status === 'open') first.run(caseId, task.id, task.owner.peerId, event.recordedAt + day, id);
      }
    }
    if (op === 'done' || kind === 'commitment-result') {
      if (data.commitmentId && !outstanding(caseId, data.commitmentId)) unschedule.run(caseId, data.commitmentId);
    }
    if (ackFor) {
      mark.run(seq, from, ackFor);
      clear.run(from, ackFor);
    }
    for (const peer of recipients) deliver.run(peer, seq);
    return { status: ackFor ? 'acknowledged' : recipients.length ? 'queued' : 'recorded', event };
  };

  const delivery = (message, from, turn) => {
    const events = history.all(message.caseId).map(decode);
    const minutes = summarize(events, message.caseId, message.through ?? events.length, from);
    const transfer = routes.handoff(message.caseId, from);
    const result = { status: 'reserved', turn, message, minutes };
    if (transfer) {
      const { objective, conclusion, mine } = message.through === undefined ? minutes :
        summarize(events, message.caseId, events.length, from);
      result.handoff = { reason: transfer.text, objective, conclusion, todos: mine.map(task => task.promise) };
    }
    return result;
  };

  // A native turn may already have written to its transcript when a device disappears.
  // Keep the reservation until ACK or explicit retry; never guess from a timeout.
  const write = db.transaction(request => {
    const { op, from, session, turn, caseId, ref } = request;
    if (op === 'publish') {
      const address = peerAddress(request.peer.peerId, request.peer.ownerId);
      const row = lookup.get(address.peerId);
      // Discovery supplies defaults, not authority to rebind an existing business.
      const peer = { ...request.defaults, ...(row && decode(row)), ...request.peer, ...address };
      register.run(peer.peerId, JSON.stringify(peer));
      return { peer };
    }
    if (request.endpoint && !sameEndpoint(resolve(from)?.endpoint, request.endpoint)) return { status: 'moved' };
    if (op === 'take') {
      const current = active.get(from);
      if (current) {
        const event = decode(current);
        // The same live worker can reconnect before receiving its first delivery.
        if (current.turn === request.claim && current.session === session &&
            (state.get(event.caseId)?.revision ?? 0) === current.revision) {
          return delivery(event, from, current.turn);
        }
        return { status: 'pending', caseId: event.caseId, ref: event.id, session: current.session };
      }
      // A parked case must not block mail for newer cases at the same business address.
      let moved;
      const next = () => {
        const parked = new Set();
        for (const row of waiting.iterate(from)) {
          if (parked.has(row.case_id)) continue;
          if (!request.endpoint) return row;
          const original = !row.handoff && recipientEndpoint(decode(row), from);
          if ((!row.endpoint || sameEndpoint(JSON.parse(row.endpoint), request.endpoint)) &&
              (!routable(original) || sameEndpoint(original, request.endpoint))) return row;
          parked.add(row.case_id);
          moved ??= { status: 'moved', caseId: row.case_id, ref: decode(row).id };
        }
      };
      let row = next();
      for (const item of row ? [] : due.all(from, Date.now())) {
        if (state.get(item.case_id)?.manual) continue;
        if (outstanding(item.case_id, item.task)) {
          const result = post({ op: 'followup', from: '@hub', caseId: item.case_id, ref: item.task,
            id: `followup:${JSON.stringify([item.task, item.source])}`, data: { scheduleId: item.source } });
          if (result.error) continue;
        }
        unschedule.run(item.case_id, item.task);
        row = next();
        if (row) break;
      }
      if (!row) return moved ?? { status: 'idle' };
      const message = decode(row);
      if (!row.endpoint) routes.pin(message.caseId, { peerId: from, endpoint: request.endpoint });
      const key = request.claim ?? randomUUID();
      reserve.run(from, row.seq, key, row.revision, session);
      return delivery(message, from, key);
    }
    if (op === 'retry' || op === 'finish') {
      const current = active.get(from);
      const parent = current && decode(current);
      if (!parent || parent.caseId !== caseId || parent.id !== ref) return { status: 'stale' };
      if (op === 'retry') {
        clear.run(from, current.seq);
        return { status: 'requeued' };
      }
      if (current.turn !== turn || current.session !== session) return { status: 'stale' };
      if ((state.get(caseId)?.revision ?? 0) !== current.revision) return { status: 'interrupted' };
      const emitted = [];
      const append = (operation, data) => {
        const result = post({ op: operation, from, caseId, ref, id: `${turn}:${operation}`, data });
        if (!result.event || result.status === 'conflict') throw new Error('Worker event could not be committed');
        emitted.push(result.event.id);
      };
      if (parent.kind === 'ask') {
        append('reply', { text: request.answer, session });
        if (request.todo) append('record', { kind: 'commitment', text: request.todo, causes: [emitted[0]], session });
      } else if (parent.kind === 'followup') {
        if (!request.answer) return { status: 'pending' };
        append('check-in', { text: request.answer, commitmentId: parent.commitmentId, causes: [parent.id], session });
      }
      append('ack', { session });
      routes.received(caseId, from);
      return { status: 'processed', emitted };
    }
    return post(request);
  });

  return request => {
    switch (request.op) {
      case 'register':
      case 'attach': {
        const peer = { ...request.peer, ...peerAddress(request.peer.peerId, request.peer.ownerId) };
        if (request.op === 'register') {
          register.run(peer.peerId, JSON.stringify(peer));
          return { peer };
        }
        const row = lookup.get(peer.peerId);
        const prior = row && decode(row);
        if (prior?.endpoint?.deviceId && !sameEndpoint(prior.endpoint, peer.endpoint)) return { status: 'moved' };
        const attached = request.defaultsOnly ? { ...peer, ...prior, endpoint: peer.endpoint } : { ...prior, ...peer };
        register.run(peer.peerId, JSON.stringify(attached));
        return { status: 'attached' };
      }
      case 'progress': {
        const updated = progress.get(request.data.text, Date.now(), request.from);
        return updated ? { peer: decode(updated) } : { error: 'Unknown sender' };
      }
      case 'commitment-cases': return { caseIds: owned.all(request.from).map(row => row.case_id) };
      case 'directory': return { directory: directory.all().map(decode) };
      case 'cases': return { cases: cases.all() };
      case 'members': return { members: [...participants(history.all(request.caseId).map(decode))] };
      case 'routes': return { routes: routes.list(request.caseId).map(route => {
        const current = resolve(route.peerId)?.endpoint;
        return { ...route, current, moved: !sameEndpoint(route.endpoint, current) };
      }) };
      case 'schedule-list': return { items: db.prepare(`SELECT task,owner,due FROM peer_followups
        WHERE case_id=? AND due IS NOT NULL ORDER BY due,task`).all(request.caseId) };
      case 'review': {
        const { caseId } = request;
        const events = history.all(caseId).map(decode);
        if (!events.length) return { error: 'Unknown case' };
        const current = state.get(caseId) ?? { revision: 0, manual: 0 };
        return { ...current, minutes: summarize(events, caseId, events.length),
          interrupted: pending.all(caseId, current.revision) };
      }
      case 'inbox': return { messages: inbox.all(request.from).map(decode) };
      case 'history': return { events: history.all(request.caseId).map(decode) };
      default: return write.immediate(request);
    }
  };
}
