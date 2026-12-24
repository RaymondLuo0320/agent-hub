import { randomUUID } from 'node:crypto';
import { peerTopic } from './feishu-peer-topic.mjs';
import { declaredObjective, replay } from './peer-replay.mjs';

function prepareGroups(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS feishu_peer_groups (
    case_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, host TEXT NOT NULL, guest TEXT NOT NULL,
    first_seq INTEGER NOT NULL, chat TEXT
  );
  CREATE TABLE IF NOT EXISTS feishu_peer_rooms (
    project TEXT NOT NULL, owner_a TEXT NOT NULL, owner_b TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE,
    PRIMARY KEY(project,owner_a,owner_b)
  );
  CREATE INDEX IF NOT EXISTS feishu_peer_group_request ON feishu_peer_groups(request_id);
  CREATE TABLE IF NOT EXISTS feishu_peer_group_posts (
    case_id TEXT NOT NULL, event_id TEXT NOT NULL, app_id TEXT NOT NULL, posted_at INTEGER NOT NULL,
    PRIMARY KEY(case_id,event_id)
  )`);
  const row = db.prepare(`SELECT g.*,r.project FROM feishu_peer_groups g
    LEFT JOIN feishu_peer_rooms r USING(request_id) WHERE g.case_id=?`);
  const room = db.prepare(`SELECT g.* FROM feishu_peer_rooms r JOIN feishu_peer_groups g USING(request_id)
    WHERE project=? AND owner_a=? AND owner_b=? LIMIT 1`);
  const bind = db.transaction((caseId, first, project) => {
    const existing = row.get(caseId);
    if (existing) return existing;
    const { actor, target } = first.event;
    const pair = [actor.ownerId, target.ownerId].sort();
    const prior = project && room.get(project, ...pair);
    const uuid = prior?.request_id ?? randomUUID();
    if (project && !prior) db.prepare('INSERT INTO feishu_peer_rooms VALUES(?,?,?,?)').run(project, ...pair, uuid);
    // Pin the original creator even when the other Owner initiates the next case.
    db.prepare('INSERT INTO feishu_peer_groups(case_id,request_id,host,guest,first_seq,chat) VALUES(?,?,?,?,?,?)')
      .run(caseId, uuid, prior?.host ?? actor.ownerId, prior?.guest ?? target.ownerId, first.seq, prior?.chat ?? null);
    return row.get(caseId);
  });
  return { row, bind };
}

function plan(tables, mail, caseId, project, routes) {
  const existing = tables.row.get(caseId);
  if (existing) return existing.project === (project ?? null) &&
    (!project || (routes.has(existing.host) && routes.has(existing.guest))) ? existing : undefined;
  const history = replay(mail({ op: 'history', caseId }).events, caseId);
  if (declaredObjective(history)?.room !== project) return;
  const first = history.timeline.find(({ event: e }) =>
    ['ask', 'invite'].includes(e.kind) && e.actor.ownerId && e.target?.ownerId && e.actor.ownerId !== e.target.ownerId);
  if (!first) return;
  if (project && (!routes.has(first.event.actor.ownerId) || !routes.has(first.event.target.ownerId))) return;
  return tables.bind.immediate(caseId, first, project);
}

// Bot credentials stay in the adapters, not in the directory, invitations or event log.
async function connectGroup(db, binding, routes, idType) {
  const { host, guest, request_id: uuid, case_id: caseId, project } = binding;
  const primary = routes.get(host), secondary = routes.get(guest);
  if (!primary || !secondary) return { status: 'missing-route', host, guest };
  const owners = new Map([[primary.userId, host], [secondary.userId, guest]]);
  const bots = new Map([[primary.appId, primary.transport], [secondary.appId, secondary.transport]]);
  const api = primary.transport;
  let { chat } = binding;
  if (!chat) {
    const others = [...bots.keys()].filter(app => app !== primary.appId);
    const created = await api.createPeerGroup(`AgentHub · ${project ?? caseId}`.slice(0, 60), [...owners.keys()], others, idType, uuid);
    db.prepare('UPDATE feishu_peer_groups SET chat=? WHERE request_id=? AND chat IS NULL').run(created, uuid);
    chat = db.prepare('SELECT chat FROM feishu_peer_groups WHERE case_id=?').get(caseId).chat;
  }
  const users = await api.peerGroupUsers(chat, idType);
  const missingOwners = [...owners].filter(([id]) => !users.has(id)).map(([, owner]) => owner);
  const missingBots = [];
  for (const [app, adapter] of bots) if (!await adapter.inPeerGroup(chat)) missingBots.push(app);
  if (missingOwners.length || missingBots.length) return { status: 'pending-members', chat, missingOwners, missingBots };

  const cfg = { appId: primary.appId, peerGroup: { chat, owners, idType, project } };
  return { status: 'ready', host, chat, cfg };
}

function groupTopic(db, mail, routes, binding, group) {
  const { case_id: caseId, first_seq: firstSeq } = binding;
  const primary = routes.get(group.host), api = primary.transport;
  const record = db.prepare('INSERT OR IGNORE INTO feishu_peer_group_posts VALUES(?,?,?,?)');
  const transport = {
    createRoot: api.createRoot.bind(api), updateRoot: api.updateRoot.bind(api),
    async reply(root, text, key, { actor, id }) {
      const sender = actor.peerId === '@human' || !actor.ownerId ? primary : routes.get(actor.ownerId);
      const result = await sender.transport.reply(root, text, key);
      record.run(caseId, id, sender.appId, Date.now());
      return result;
    },
    async replyCard(root, content, key, event) {
      const result = await api.replyCard(root, content, key);
      record.run(caseId, event.id, primary.appId, Date.now());
      return result;
    },
  };
  const cfg = { ...group.cfg, peerGroup: { ...group.cfg.peerGroup, firstSeq } };
  return peerTopic(db, mail, transport, cfg, caseId);
}

export function peerGroup(db, mail, caseId, routes, idType = 'user_id') {
  const tables = prepareGroups(db);
  async function connect() {
    const binding = plan(tables, mail, caseId, undefined, routes);
    if (!binding) return { status: 'waiting' };
    const group = await connectGroup(db, binding, routes, idType);
    if (group.status !== 'ready') return group;
    return { ...group, topic: groupTopic(db, mail, routes, binding, group) };
  }

  let pending;
  return () => pending ??= connect().finally(() => { pending = undefined; });
}

// One connection per project and Owner pair. Only cases with new log entries need replay.
export function peerRoom(db, mail, project, routes, idType = 'user_id') {
  const tables = prepareGroups(db);
  const changes = db.prepare(`SELECT case_id, max(seq) AS latest FROM peer_log
    WHERE seq > ? GROUP BY case_id ORDER BY min(seq)`);
  const tagged = db.prepare(`SELECT 1 FROM peer_log WHERE case_id=? AND json_extract(body,'$.kind')='objective'
    AND json_extract(body,'$.room')=? LIMIT 1`);
  const topics = new Map(), dirty = new Set(), retries = new Map();
  let cursor = 0, group, pending, lookup;
  function discover() {
    for (const { case_id: caseId, latest } of changes.all(cursor)) {
      cursor = Math.max(cursor, latest);
      if (topics.has(caseId) || tagged.get(caseId, project)) dirty.add(caseId);
    }
  }
  function dispatch(event) {
    if (!lookup || (!event.root && !event.thread)) return false;
    const binding = lookup.get({ scope: `group:${group.chat}`, root: event.root ?? null, thread: event.thread ?? null });
    return topics.get(binding?.case_id)?.dispatch(event) ?? false;
  }
  async function refresh() {
    discover();
    for (const caseId of dirty) {
      if (topics.has(caseId)) continue;
      const binding = plan(tables, mail, caseId, project, routes);
      if (!binding) {
        dirty.delete(caseId);
        continue;
      }
      if (!group) {
        const result = await connectGroup(db, binding, routes, idType);
        if (result.status !== 'ready') return result;
        group = result;
      }
      topics.set(caseId, groupTopic(db, mail, routes, binding, group));
      lookup ??= db.prepare(`SELECT case_id FROM feishu_peer_topics WHERE scope=@scope
        AND ((@root IS NOT NULL AND root=@root) OR (@root IS NULL AND thread=@thread))`);
    }
    return group;
  }
  async function sync() {
    await refresh();
    for (const caseId of dirty) {
      const retry = retries.get(caseId);
      if (retry?.after > Date.now()) continue;
      try {
        await topics.get(caseId).sync();
        retries.delete(caseId);
        dirty.delete(caseId);
      } catch {
        // Do not lose the cursor of a failed thread or delay publication of the others.
        const delay = Math.min((retry?.delay ?? 500) * 2, 30000);
        retries.set(caseId, { delay, after: Date.now() + delay });
      }
    }
    return { topics: topics.size, pending: [...retries.keys()] };
  }
  const topic = { dispatch, sync };
  async function connect() {
    const result = await refresh();
    return result?.status === 'ready' ? { ...result, topic } : result ?? { status: 'waiting' };
  }
  return () => pending ??= connect().finally(() => { pending = undefined; });
}
