import { isIP } from 'node:net';
import { declaredObjective, notificationStatus, recoveryEvidence, replay, trustedIncidentAlarm } from './peer-replay.mjs';

const inquiryFields = ['ownerId', 'project', 'service', 'environment', 'role', 'alias'];
const normalize = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
const hasText = value => normalize(value) !== '';
const sameScope = (a, b) => hasText(a?.service) && hasText(a?.environment) &&
  a.service === b?.service && a.environment === b?.environment;
const sameBuild = (a, b) => sameScope(a, b) && hasText(a.build) && a.build === b?.build;
const atRecording = { atRecording: true };

// Parse only the authority. A bare IP means any service port; a supplied port must match exactly.
function address(value) {
  const raw = normalize(value);
  if (!raw) return;
  const qualified = raw.includes('://');
  const authority = isIP(raw) === 6 ? `[${raw}]` : raw;
  const url = URL.parse(qualified ? raw : `tcp://${authority}`);
  if (!url?.hostname) return;
  const port = url.port || (url.protocol === 'https:' ? '443' : url.protocol === 'http:' ? '80' : '');
  return { host: url.hostname, port };
}

export function findPeers(directory, query = {}) {
  const filters = { ...query, ownerId: query.ownerId ?? query.owner };
  const matchers = inquiryFields.map(key => [key, normalize(filters[key])]).filter(([, value]) => value);
  const words = [], locations = [];
  for (const word of normalize(query.search).split(/\s+/).filter(Boolean)) {
    if (isIP(word) || word.includes('://') || /:\d+$/.test(word) || word.startsWith('[')) locations.push(address(word));
    else words.push(word);
  }
  if (query.address) locations.push(...[query.address].flat().map(address));
  const results = [], devices = [];
  for (const peer of directory) {
    if (!matchers.every(([key, value]) => normalize(peer[key]) === value)) continue;
    const fields = ['peerId', ...inquiryFields, 'progress', 'description', 'botPlatform', 'botId', 'botName']
      .map(key => normalize(peer[key]));
    const services = (peer.addresses ?? []).map(address).filter(Boolean);
    if (!words.every(word => fields.some(field => field.includes(word)) || services.some(s => s.host.includes(word)))) continue;
    if (locations.every(loc => loc && services.some(s => s.host === loc.host && (!loc.port || loc.port === s.port)))) {
      results.push(peer);
    } else if (!query.address && locations.every(loc => loc && !loc.port && loc.host === address(peer.endpoint?.ip)?.host)) {
      devices.push(peer);
    }
  }
  return results.length ? results : devices;
}

function ownerCommitments({ timeline, trace }, byId, disputed, objective, recovery) {
  const follows = (row, ref) => byId.get(ref)?.seq < row.seq;
  const attempts = new Map();
  const commitments = timeline.filter(({ event }) => event.kind === 'commitment');
  for (const row of timeline.filter(({ event }) => ['commitment-result', 'completion-report'].includes(event.kind))) {
    const { event } = row;
    const target = attempts.get(event.commitmentId) ?? [];
    target.push(row);
    attempts.set(event.commitmentId, target);
  }
  return commitments.map(row => {
    const { event } = row;
    const actor = event.actor;
    const checks = (attempts.get(event.id) ?? []).map(result => {
      const message = result.event;
      const proof = byId.get(message.proof);
      let verdict = 'verified';
      if ([event.id, message.id, message.proof, objective?.id].some(id => disputed.has(id))) verdict = 'conflicting-record';
      else if (!hasText(actor?.peerId) || message.actor?.peerId !== actor.peerId || (proof && proof.event.actor?.peerId !== actor.peerId)) {
        verdict = 'wrong-owner';
      } else if (!follows(result, event.id) || !message.causes?.includes(event.id)) {
        verdict = 'missing-evidence';
      } else if (message.kind === 'completion-report') {
        // A business owner's report is not a substitute for a required fix or production verification.
        const reported = !event.requires && hasText(message.evidence) &&
          !trace(message.id, result.seq, atRecording).unknown.length;
        return { eventId: message.id, proof: message.evidence, verdict: reported ? 'reported' : 'unverified-outcome' };
      } else if (!message.causes.includes(message.proof) || !proof || !hasText(proof.event.evidence)) {
        verdict = 'missing-evidence';
      } else if (!follows(result, message.proof) || proof.seq <= row.seq) {
        verdict = 'out-of-order';
      } else if (!sameBuild(event.subject, proof.event.subject) || event.subject.service !== objective?.subject?.service) {
        verdict = 'wrong-scope';
      } else if (trace(message.id, result.seq, atRecording).unknown.length || !objective ||
                 !trace(proof.event.id, proof.seq, atRecording).evidence.some(record => record.event.id === objective.id)) {
        verdict = 'missing-evidence';
      } else if (!(event.requires === 'development-fix' && proof.event.kind === 'fix' && event.subject.environment === 'dev') &&
                 !(event.requires === 'production-verification' && recovery?.verification === message.proof)) {
        verdict = 'unverified-outcome';
      }
      return { eventId: message.id, proof: message.proof, verdict };
    });
    const evidence = checks.find(check => check.verdict === 'verified') ??
      checks.findLast(check => check.verdict === 'reported') ?? null;
    return {
      id: event.id,
      owner: actor,
      promise: event.text,
      subject: event.subject,
      status: evidence?.verdict === 'reported' ? 'reported' : evidence ? 'fulfilled' :
        disputed.has(event.id) ? 'conflicting-record' : 'open',
      evidence,
      attempts: checks,
    };
  });
}

export function caseMinutes(events, caseId, { throughSeq = Infinity } = {}) {
  if (throughSeq !== Infinity && (!Number.isSafeInteger(throughSeq) || throughSeq < 0)) {
    throw new TypeError('throughSeq must be a non-negative case event sequence');
  }
  const history = replay(events, caseId, throughSeq);
  const { asOfSeq, timeline, conflicts, trace } = history;
  const byId = new Map(timeline.map(row => [row.event.id, row]));
  const disputed = new Set(conflicts.map(({ event }) => event.id));
  const alarm = timeline.find(({ event }) => event.kind === 'alarm')?.event;
  const declared = declaredObjective(history);
  const trustedAlarm = trustedIncidentAlarm(history);
  const recovery = recoveryEvidence(history, trustedAlarm);
  const decisions = timeline.filter(({ event }) => event.kind === 'decision').map(({ seq, event }) => {
    const rationale = trace(event.id, seq, atRecording);
    return {
      id: event.id, seq, actor: event.actor, claimedConclusion: event.conclusion, why: event.why,
      corrects: (event.causes ?? []).filter(id => byId.get(id)?.event.kind === 'decision' && byId.get(id).seq < seq),
      evidence: rationale.evidence.filter(row => row.seq < seq).map(row => row.event.id),
      unknown: rationale.unknown,
      disputed: disputed.has(event.id),
    };
  });

  const notices = timeline.filter(({ event }) => event.kind === 'notify').map(({ seq, event }) => {
    const earlier = (event.causes ?? []).map(id => byId.get(id)?.event)
      .filter(cause => cause && byId.get(cause.id).seq < seq && !disputed.has(cause.id) && sameScope(event.subject, cause.subject));
    const original = earlier.find(cause => cause.kind === 'notify');
    const outcome = earlier.find(cause => cause.kind === 'outcome' && original &&
      cause.causes?.includes(original.id) && byId.get(original.id).seq < byId.get(cause.id).seq &&
      cause.passed === true && hasText(cause.evidence));
    return {
      id: event.id, text: event.text, subject: event.subject, recoveryOf: original?.id ?? null,
      outcome: disputed.has(event.id) ? null : outcome?.id ?? null,
      recipients: notificationStatus(history, event.id),
    };
  });
  const maintenanceRecovery = notices.find(notice => notice.outcome);
  const lastDecision = decisions.at(-1);
  const recordedDecision = lastDecision && !lastDecision.disputed && !lastDecision.unknown.length &&
    hasText(lastDecision.claimedConclusion) && !lastDecision.evidence.some(id => disputed.has(id));
  const alarmText = [alarm?.objective, alarm?.text].find(hasText);
  const objective = declared ? {
    id: declared.id, subject: declared.subject, text: declared.text,
  } : alarm ? {
    id: alarm.id, subject: alarm.subject,
    text: alarmText ?? 'Investigate and verify production recovery.',
  } : notices[0] ? { id: notices[0].id, subject: notices[0].subject, text: notices[0].text } : null;
  return {
    caseId, asOfSeq, objective,
    conclusion: recovery ? { status: 'verified-recovery', evidence: recovery }
      : alarm ? { status: 'recovery-unverified' }
        : maintenanceRecovery ? { status: 'maintenance-recovery-recorded', evidence: maintenanceRecovery.outcome }
          : notices.length ? { status: 'maintenance-notified' }
            : recordedDecision ? { status: 'decision-recorded', decision: lastDecision.id,
              text: lastDecision.claimedConclusion } : { status: 'unknown' },
    decisions, conflicts, notices,
    commitments: ownerCommitments(history, byId, disputed, trustedAlarm, recovery),
    timeline,
  };
}

export function summarize(events, caseId, throughSeq, peerId) {
  const { timeline, ...minutes } = caseMinutes(events, caseId, { throughSeq });
  const discussion = timeline.filter(({ event }) => ['ask', 'reply', 'note', 'broadcast', 'check-in'].includes(event.kind))
    .map(({ event }) => ({ id: event.id, kind: event.kind, from: event.actor.peerId, to: event.target?.peerId,
      ...(event.actor.ownerId && { fromOwnerId: event.actor.ownerId }),
      ...(event.target?.ownerId && { toOwnerId: event.target.ownerId }),
      text: event.text, evidence: event.evidence }));
  const mine = minutes.commitments.filter(item =>
    item.owner.peerId === peerId && !['fulfilled', 'reported'].includes(item.status));
  return { ...minutes, discussion, mine };
}
