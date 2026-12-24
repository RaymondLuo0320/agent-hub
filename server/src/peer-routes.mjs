// A service address, machine IP or model change does not identify a new conversation.
export function sameEndpoint(a, b) {
  if (!a || !b || a.deviceId !== b.deviceId) return false;
  if (a.kind === 'orca' || b.kind === 'orca') {
    return a.kind === b.kind && a.botId === b.botId && a.chatId === b.chatId;
  }
  return a.agent === b.agent && a.nativeSessionId === b.nativeSessionId;
}

export const routable = endpoint => endpoint?.kind === 'orca'
  ? Boolean(endpoint.botId && endpoint.chatId) : Boolean(endpoint?.nativeSessionId);

export function recipientEndpoint(message, peerId) {
  return (message.target?.peerId === peerId ? message.target :
    message.targets?.find?.(peer => peer.peerId === peerId))?.endpoint;
}

export function caseRoutes(db) {
  // Create and backfill together. Only the original event was ever delivered, not conflicting retries.
  db.transaction(() => {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='peer_case_route'").get()) return;
    db.exec(`CREATE TABLE peer_case_route (
      case_id TEXT NOT NULL, peer TEXT NOT NULL, endpoint TEXT NOT NULL, handoff INTEGER REFERENCES peer_log(seq),
      received INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(case_id, peer)
    )`);
    const save = db.prepare('INSERT OR REPLACE INTO peer_case_route(case_id,peer,endpoint) VALUES (?, ?, ?)');
    const originals = db.prepare(`SELECT seq,body FROM peer_log l WHERE seq>? AND NOT EXISTS (
      SELECT 1 FROM peer_log prev WHERE prev.case_id=l.case_id AND prev.event_id=l.event_id AND prev.seq<l.seq
    ) ORDER BY seq LIMIT 256`);
    // For pre-upgrade cases, continue at the last concrete destination recorded for each participant.
    for (let cursor = 0; ; ) {
      const page = originals.all(cursor);
      if (!page.length) break;
      for (const { body } of page) {
        const event = JSON.parse(body);
        const peers = [event.actor];
        if (['ask', 'reply', 'invite', 'join', 'followup'].includes(event.kind)) peers.push(event.target);
        if (['share', 'notify', 'broadcast', 'completion-report'].includes(event.kind) &&
            Array.isArray(event.targets)) peers.push(...event.targets);
        for (const peer of peers) {
          if (routable(peer?.endpoint)) save.run(event.caseId, peer.peerId, JSON.stringify(peer.endpoint));
        }
      }
      cursor = page.at(-1).seq;
    }
    // A later directory change may have left older queued mail pointing elsewhere.
    const oldest = db.prepare(`SELECT i.peer, l.case_id, l.body, min(i.seq) FROM peer_inbox i
      JOIN peer_log l USING(seq) WHERE i.ack IS NULL GROUP BY l.case_id,i.peer`);
    for (const row of oldest.all()) {
      const endpoint = recipientEndpoint(JSON.parse(row.body), row.peer);
      if (routable(endpoint)) save.run(row.case_id, row.peer, JSON.stringify(endpoint));
    }
  }).immediate();
  const find = db.prepare('SELECT endpoint FROM peer_case_route WHERE case_id=? AND peer=?');
  const list = db.prepare('SELECT peer,endpoint FROM peer_case_route WHERE case_id=? ORDER BY peer');
  const pin = db.prepare('INSERT OR IGNORE INTO peer_case_route(case_id,peer,endpoint) VALUES (?, ?, ?)');
  const move = db.prepare('UPDATE peer_case_route SET endpoint=?,handoff=?,received=0 WHERE case_id=? AND peer=?');
  const handoff = db.prepare(`SELECT l.body FROM peer_case_route r JOIN peer_log l ON l.seq=r.handoff
    WHERE r.case_id=? AND r.peer=? AND r.received=0`);
  const received = db.prepare('UPDATE peer_case_route SET received=1 WHERE case_id=? AND peer=? AND handoff IS NOT NULL AND received=0');
  const interrupt = db.prepare(`UPDATE peer_turn SET revision=-1 WHERE peer=?
    AND seq IN (SELECT seq FROM peer_log WHERE case_id=?)`);
  return {
    get(caseId, peerId) {
      const row = find.get(caseId, peerId);
      return row && JSON.parse(row.endpoint);
    },
    list(caseId) {
      return list.all(caseId).map(row => ({ peerId: row.peer, endpoint: JSON.parse(row.endpoint) }));
    },
    pin(caseId, { peerId, endpoint }) {
      if (routable(endpoint)) pin.run(caseId, peerId, JSON.stringify(endpoint));
    },
    handoff(caseId, peerId) {
      const row = handoff.get(caseId, peerId);
      return row && JSON.parse(row.body);
    },
    received(caseId, peerId) {
      received.run(caseId, peerId);
    },
    move(caseId, peerId, endpoint, seq) {
      move.run(JSON.stringify(endpoint), seq, caseId, peerId);
      // The previous model may have acted already. Keep its reservation for explicit review/retry.
      interrupt.run(peerId, caseId);
    },
  };
}
