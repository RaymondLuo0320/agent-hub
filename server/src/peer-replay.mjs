import { isDeepStrictEqual } from 'node:util';

const immutable = value => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(immutable);
    Object.freeze(value);
  }
  return value;
};

const hasValue = value => typeof value === 'string' && value.trim() !== '';

export function replay(events, caseId, throughSeq = Infinity) {
  if (!hasValue(caseId)) throw new TypeError('A case ID is required for replay');
  const records = new Map();
  const conflicts = [];
  let seq = 0;
  for (const input of events) {
    if (input?.caseId !== caseId) continue;
    if (seq === throughSeq) break;
    seq++;
    const event = immutable(structuredClone(input));
    const original = records.get(event.id);
    if (!original) records.set(event.id, Object.freeze({ seq, event }));
    else if (!isDeepStrictEqual(original.event, event)) conflicts.push(Object.freeze({ seq, event }));
  }
  return Object.freeze({
    asOfSeq: seq,
    timeline: Object.freeze([...records.values()]),
    conflicts: Object.freeze(conflicts),
    trace(id, throughSeq = Infinity, { atRecording = false } = {}) {
      const seen = new Set();
      const evidence = [];
      const unknown = new Set();
      function visit(ref, limit) {
        const record = records.get(ref);
        if (!record || record.seq > limit) return void unknown.add(ref);
        if (seen.has(ref)) return;
        seen.add(ref);
        evidence.push(record);
        for (const cause of record.event.causes ?? []) visit(cause, atRecording ? record.seq - 1 : limit);
      }
      visit(id, throughSeq);
      return { evidence: evidence.sort((a, b) => a.seq - b.seq), unknown: [...unknown] };
    },
  });
}

const sameEnvironment = (a, b) => a.service === b.service && a.environment === b.environment;
const cites = (event, cause) => event.causes?.includes(cause.id);
const hasBuild = subject => hasValue(subject?.service) && hasValue(subject?.environment) && hasValue(subject?.build);
const atRecording = { atRecording: true };

export function declaredObjective({ timeline }) {
  return timeline.find(({ event }) => event.kind === 'objective' && hasValue(event.text))?.event;
}

export function trustedIncidentAlarm(history) {
  const { timeline, trace, conflicts = [] } = history;
  const row = timeline.find(({ event }) => event.kind === 'alarm');
  const alarm = row?.event;
  const objective = declaredObjective(history);
  if (!hasBuild(alarm?.subject) || alarm.subject.environment !== 'prod' || !hasValue(alarm.evidence) ||
      conflicts.some(({ event }) => event.id === alarm.id || event.id === objective?.id) ||
      trace(alarm.id, row.seq, atRecording).unknown.length) return null;
  if (objective?.subject !== undefined && (!sameEnvironment(alarm.subject, objective.subject ?? {}) ||
      (objective.subject.build !== undefined && alarm.subject.build !== objective.subject.build))) return null;
  return alarm;
}

function latest(rows) {
  const time = rows.reduce((max, { event }) => Math.max(max, event.observedAt), -Infinity);
  return rows.filter(({ event }) => event.observedAt === time);
}

// These predicates only model the acceptance checks for the synthetic incident.
export function recoveryEvidence(history, alarm = trustedIncidentAlarm(history)) {
  if (!alarm) return null;
  const { timeline, trace, conflicts = [] } = history;
  const disputed = new Set(conflicts.map(({ event }) => event.id));
  const reliable = ({ event, seq }) => !disputed.has(event.id) &&
    hasBuild(event.subject) && hasValue(event.evidence) &&
    !trace(event.id, seq, atRecording).unknown.length;
  const deployments = timeline.filter(({ event }) => event.kind === 'release' && event.applied === true &&
    event.subject && sameEnvironment(event.subject, alarm.subject));
  if (!deployments.length || deployments.some(({ event }) => !Number.isFinite(event.observedAt))) return null;
  const current = latest(deployments);
  if (current.length !== 1 || !reliable(current[0])) return null;
  const { event: release, seq: releaseSeq } = current[0];
  const fix = timeline.find(candidate => {
    const { event, seq } = candidate;
    return seq < releaseSeq && event.kind === 'fix' && cites(release, event) && reliable(candidate) &&
      event.subject.environment === 'dev' && event.subject.service === release.subject.service &&
      event.subject.build === release.subject.build &&
      trace(event.id, seq, atRecording).evidence.some(record => record.event.id === alarm.id);
  });
  if (!fix) return null;
  const linked = timeline.filter(({ event, seq }) => seq > releaseSeq && event.kind === 'verification' &&
    cites(event, release) && event.subject && sameEnvironment(event.subject, release.subject) &&
    event.subject.build === release.subject.build);
  if (linked.some(({ event }) => !Number.isFinite(event.observedAt))) return null;
  const checks = latest(linked.filter(({ event }) => event.observedAt > release.observedAt));
  if (!checks.length || checks.some(row => row.event.passed !== true || !reliable(row))) return null;
  return { fix: fix.event.id, release: release.id, verification: checks.at(-1).event.id };
}

export { maintenanceTargets } from './peer-directory.mjs';

export function notificationStatus({ timeline, conflicts = [] }, noticeId) {
  const noticeRow = timeline.find(({ event }) => event.id === noticeId && event.kind === 'notify');
  if (!noticeRow) return [];
  const disputed = new Set(conflicts.map(({ event }) => event.id));
  const { event: notice } = noticeRow;
  const events = disputed.has(noticeId) ? [] : timeline
    .filter(({ seq, event }) => seq > noticeRow.seq && !disputed.has(event.id))
    .map(({ event }) => event);
  const targets = Array.isArray(notice.targets) ? notice.targets : [];
  return targets.filter(peer => hasValue(peer?.peerId)).map(peer => {
    const statuses = events.filter(event => event.kind === 'delivery' &&
      cites(event, notice) && event.recipient === peer.peerId);
    const ack = events.find(event => event.kind === 'ack' && cites(event, notice) &&
      event.actor?.peerId === peer.peerId);
    const latestTime = Math.max(...statuses.map(event => event.observedAt));
    const latestStates = new Set(statuses.filter(event => event.observedAt === latestTime).map(event => event.state));
    return {
      peerId: peer.peerId,
      transport: latestStates.size === 1 ? [...latestStates][0] :
        !statuses.length && !disputed.has(noticeId) && notice.transport === 'queued' ? 'queued' : 'unknown',
      acknowledged: ack?.id ?? null,
    };
  });
}
