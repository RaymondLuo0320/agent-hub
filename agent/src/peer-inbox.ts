import { randomUUID } from 'node:crypto';
import { envelope, peerAddress, type Envelope, type PeerBinding } from '../../shared/types.ts';
import { readLocalSettings, saveLocalSettings } from './node-config.ts';
import { answerPeer, nativeTurn } from './peer-turn.mjs';

type Profile = PeerBinding & { cwd: string; model?: string; context?: string; directory?: string };
interface Slot {
  profile: Profile;
  requestId: string;
  sent?: boolean;
  running?: boolean;
  finish?: Awaited<ReturnType<typeof answerPeer>>;
  lastStatus?: string;
}

export function loadPeers(directory: string): Profile[] | undefined {
  try {
    const { peers = [] } = readLocalSettings(directory, 'peers.json');
    if (Array.isArray(peers)) return peers.map(peer => ({ ...peer, directory }));
  } catch { /* Keep the normal session connection available. */ }
  console.warn('[peer] Could not load peers.json; keeping previous bindings');
}

// Slots outlive a WebSocket. A disconnect only invalidates the transport, not the model turn.
export class PeerInbox {
  private slots = new Map<string, Slot>();
  private send?: (message: Envelope) => void;
  private timer?: ReturnType<typeof setInterval>;
  private answer: typeof answerPeer;

  constructor(profiles: Profile[], answer = answerPeer) {
    this.answer = answer;
    this.update(profiles);
  }

  update(profiles: Profile[]) {
    const previous = this.slots;
    this.disconnect();
    this.slots = new Map();
    for (const profile of profiles) {
      if (!profile?.peerId) continue;
      const address = peerAddress(profile.peerId, profile.ownerId);
      const prior = previous.get(address.peerId);
      const next = { ...profile, ...address };
      // A card edit must not lose a running model turn or an unconfirmed reply.
      if (prior && prior.profile.session === profile.session && prior.profile.agent === profile.agent &&
          prior.profile.pages === profile.pages) {
        prior.profile = next;
        this.slots.set(address.peerId, prior);
      } else {
        this.slots.set(address.peerId, { profile: next, requestId: randomUUID() });
      }
    }
  }

  bindings(): PeerBinding[] {
    return Array.from(this.slots.values(), ({ profile }) => {
      const { peerId, ownerId, agent, session, project, service, addresses, description, environment, role, alias, pages, perCase } = profile;
      return { peerId, ownerId, agent, session, project, service, addresses, description, environment, role, alias, pages, perCase };
    });
  }

  connect(send: (message: Envelope) => void, peers?: string[]) {
    this.disconnect();
    this.send = send;
    const active = [...this.slots.values()].filter(slot => !peers || peers.includes(slot.profile.peerId));
    const poll = () => { for (const slot of active) this.sync(slot); };
    this.timer = setInterval(poll, 5000);
    this.timer.unref();
    poll();
  }

  disconnect() {
    clearInterval(this.timer);
    this.send = undefined;
    for (const slot of this.slots.values()) slot.sent = false;
  }

  private sync(slot: Slot) {
    if (!this.send || slot.sent || slot.running || this.slots.get(slot.profile.peerId) !== slot) return;
    slot.sent = true;
    this.send(envelope('peer.sync', { peerId: slot.profile.peerId, requestId: slot.requestId, finish: slot.finish }));
  }

  private async answerCase(profile: Profile, job: any) {
    const directory = profile.directory!;
    const file = 'peer-sessions.json';
    const { peerId: from, agent, cwd, model, context } = profile;
    const key = JSON.stringify([from, profile.session, job.message.caseId]);
    const session = readLocalSettings(directory, file)[key] as string | undefined;
    return this.answer(job, { from, agent, cwd, model, session }, async options => {
      const prompt = !session && context ? `${context}\n${options.prompt}` : options.prompt;
      const turn = await nativeTurn({ ...options, prompt });
      // Bind before parsing the answer. Other profiles may have finished while this one ran.
      if (!session) saveLocalSettings(directory, file, { ...readLocalSettings(directory, file), [key]: turn.id });
      return turn;
    });
  }

  async receive({ peerId, requestId, result }: { peerId: string; requestId: string; result: any }) {
    const slot = this.slots.get(peerId);
    if (!slot?.sent || slot.requestId !== requestId) return;
    slot.sent = false;
    if (result.status === 'unavailable') return;
    slot.requestId = randomUUID();
    slot.finish = undefined;
    if (result.status !== slot.lastStatus && result.status !== 'idle') console.log(`[peer] ${peerId}: ${result.status}`);
    slot.lastStatus = result.status;
    if (result.status === 'reserved') {
      slot.running = true;
      const { agent, session, cwd, model } = slot.profile;
      try {
        slot.finish = slot.profile.perCase ? await this.answerCase(slot.profile, result)
          : await this.answer(result, { from: peerId, agent, session, cwd, model });
      } catch {
        console.warn(`[peer] ${peerId}: inspect ${result.message.caseId} / ${result.message.id} before retry`);
      } finally {
        slot.running = false;
      }
    }
    if (slot.finish || result.status === 'processed') this.sync(slot);
  }
}
