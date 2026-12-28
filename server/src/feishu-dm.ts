import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { HubDB } from './db.ts';
import { button, card, field, plain, type FeishuScope, type FeishuEvent, type FeishuTransport } from './feishu.ts';
import type { FeishuTopics } from './feishu-topics.ts';
import type { Hub } from './hub.ts';
import { addressHelp, invitation } from './pairing.ts';
import { agentName, isHistoryOnlyAgent, isReadOnlySession } from './session-capabilities.ts';

type Project = { deviceId: string; agent: string; cwd: string };
type RecentPage = { kind: 'recent'; index: number; keyword?: string; fromOpen?: true };
type ProjectsPage = { kind: 'projects'; index: number; deviceId: string | null; agent?: string; keyword?: string };
type ProjectPage = { kind: 'project'; index: number; project: Project; includeCreate: boolean };
type NicknamePage = { kind: 'nickname'; index: number; nickname: string | null };
type Page = RecentPage | ProjectsPage | ProjectPage | NicknamePage | { kind: 'devices'; index: number };
type Choice = (
  | { op: 'open'; id: string }
  | { op: 'devices' | 'recent' }
  | { op: 'nickname'; deviceId: string; nickname: string | null }
  | { op: 'cases'; index?: number }
  | { op: 'case'; caseId: string }
  | { op: 'control'; caseId: string; revision: number; action: 'takeover' | 'release' }
  | { op: 'projects'; deviceId: string | null; agent?: string }
  | { op: 'project'; project: Project }
  | { op: 'create'; project: Project; localId?: string }
  | { op: 'page'; page: Page }
) & { label: string };
type Menu = { title: string; summary: string; choices?: Choice[] };
type MenuEvent = Exclude<FeishuEvent, { kind: 'recall' }>;
type MenuHub = Pick<Hub, 'createSession' | 'nodes'> & Partial<Pick<Hub, 'broadcastDevices' | 'canCreateClaude' | 'canCreateHermes' | 'canResumeHermes'>>;
type PeerMailbox = ReturnType<typeof import('./peer-mailbox.mjs').openMailbox>;
const menuTtl = 30 * 60_000;
const maxItems = 8;
const choiceLabelLimit = 80;
const projectName = (cwd: string) => cwd.split(/[\\/]/).filter(Boolean).at(-1) || cwd;
const platformName = (platform: string) => ({ win32: 'Windows', darwin: 'macOS', linux: 'Linux' } as Record<string, string>)[platform] ?? platform;
const hermesLocalId = () => `${new Date().toISOString().slice(0, 19).replaceAll(/[-:]/g, '').replace('T', '_')}_${randomBytes(3).toString('hex')}`;
const commandAliases = new Map([
  ['帮助', 'help'], ['设备', 'devices'], ['会话', 'recent'], ['最近', 'recent'], ['sessions', 'recent'],
  ['配对', 'pair'], ['添加设备', 'pair'],
  ['昵称', 'nickname'], ['恢复原名', 'resetname'],
  ['项目', 'projects'], ['打开', 'open'], ['新建', 'new'], ['create', 'new'], ['协作', 'cases'], ['cases', 'cases'],
]);

export class FeishuDM {
  private scope: string;
  private queued = 0;
  private queue = Promise.resolve();
  private db: HubDB;
  private hub: MenuHub;
  private topics: FeishuTopics;
  private transport: FeishuTransport;
  private peers?: PeerMailbox;
  private pairUrl?: string;
  private authorized: () => boolean;
  private peerOrigin: { ownerId?: string; via: { channel: string; appId: string } };

  constructor(db: HubDB, hub: MenuHub, topics: FeishuTopics, transport: FeishuTransport, cfg: FeishuScope, peers?: PeerMailbox,
    pairUrl?: string, authorized = () => true) {
    this.authorized = authorized;
    this.db = db; this.hub = hub; this.topics = topics; this.transport = transport;
    this.peers = peers;
    this.pairUrl = pairUrl;
    this.peerOrigin = { ownerId: cfg.ownerId, via: { channel: 'feishu', appId: cfg.appId } };
    this.scope = `${cfg.appId}:${cfg.tenant ?? ''}:${cfg.owner}` + (cfg.bindingId ? ':' + cfg.bindingId : '');
    db.db.exec(`CREATE TABLE IF NOT EXISTS feishu_dm_choices (
      scope TEXT NOT NULL, token TEXT NOT NULL, chat TEXT NOT NULL, root TEXT NOT NULL,
      expires_at INTEGER NOT NULL, choice TEXT NOT NULL, PRIMARY KEY(scope,token)
    )`);
  }

  dispatch(event: FeishuEvent): Promise<void> | undefined {
    if (event.kind === 'recall') return this.topics.dispatch(event);
    if (event.kind === 'text' ? event.related : event.action !== 'select') return this.topics.dispatch(event);
    if (event.kind === 'text' && event.attachments?.length) { this.topics.claim(event.eventId); return; }
    if (!this.topics.claim(event.eventId) || this.queued >= 32) return;
    const id = event.kind === 'text' ? this.topics.trackDm(event) : undefined;
    if (event.kind === 'text' && id === undefined) return;
    const isCurrent = () => this.authorized() && (id === undefined || this.topics.isInboundCurrent(id));
    this.queued++;
    this.queue = this.queue.then(async () => {
      if (!isCurrent()) return;
      const menu = event.kind === 'text' ? await this.command(event.text, id) : await this.select(event);
      if (menu && isCurrent()) await this.sendMenu(event, menu, isCurrent);
    }).catch(() => { console.error('[feishu] DM command could not complete'); })
      .finally(() => { this.queued--; });
    return this.queue;
  }

  private async command(text: string, inbound?: number): Promise<Menu> {
    const [, rawName, arg] = text.trim().match(/^\/?([^\s/]+)(?:\s+([\s\S]+))?$/) ?? [];
    const name = rawName?.toLowerCase() ?? '';
    switch (commandAliases.get(name) ?? name) {
      case 'devices': return this.devices();
      case 'pair':
        if (!this.pairUrl) return { title: '添加设备', summary: addressHelp };
        return { title: '仅将正文发给自己新设备上的 Agent', summary: invitation(this.pairUrl, this.db.createPairCode()),
          choices: [{ op: 'devices', label: '查看设备' }] };
      case 'nickname': {
        const nickname = plain((arg ?? '').replace(/\s+/g, ' '), choiceLabelLimit).replace(/[\ud800-\udbff]$/, '').trim();
        if (!nickname) return { title: '设备昵称', summary: '发送 /昵称 办公室 Mac，再选择设备。发送 /恢复原名 可清除昵称。' };
        return this.nicknameMenu({ kind: 'nickname', index: 0, nickname });
      }
      case 'resetname': return this.nicknameMenu({ kind: 'nickname', index: 0, nickname: null });
      case 'recent': return this.recentMenu({ kind: 'recent', index: 0, keyword: arg?.trim() });
      case 'projects': return this.projects({ kind: 'projects', index: 0, deviceId: null, keyword: arg?.trim() });
      case 'cases': return arg ? this.peerCase(arg.trim()) : this.cases();
      case 'new': return this.projects({ kind: 'projects', index: 0, deviceId: null });
      case 'open':
        if (arg?.trim()) return this.open(arg.trim(), inbound);
        return this.recentMenu({ kind: 'recent', index: 0, fromOpen: true });
      default:
        return { title: 'AgentHub', summary: '使用 /devices 查看设备和 Agent、/recent 或 /open 打开会话、/projects 或 /new 选择项目。\n'
          + '发送 /配对、/添加设备 或 /pair 获取新设备安装邀请。使用 /昵称 新名字 设置设备昵称，/恢复原名 清除昵称。\n'
          + (this.peers ? '使用 /cases 查看 Agent 协作。\n' : '') + '支持续聊的会话可在话题内回复 Agent。支持文件导出的会话可使用 /file 文件名。',
          choices: [
            { op: 'devices', label: '查看设备' }, { op: 'recent', label: '打开最近会话' },
            { op: 'projects', deviceId: null, label: '查看项目' }, ...(this.peers ? [{ op: 'cases' as const, label: '查看协作 case' }] : []),
          ] };
    }
  }

  private devices(index = 0): Menu {
    const devices = this.db.listDevices().sort((a, b) => a.id.localeCompare(b.id));
    const counts = this.db.deviceSessionCounts();
    const rows = devices.flatMap(device => {
      const agents = device.adapters.length ? [...new Set(device.adapters)] : this.db.listSessionAgents(device.id);
      return (agents.length ? agents : ['']).map(agent => ({ device, agent }));
    });
    const start = index * maxItems;
    const summaries = new Map<string, string>();
    const choices: Choice[] = [];
    for (const { device, agent } of rows.slice(start, start + maxItems)) {
      const status = this.hub.nodes.has(device.id) ? '在线' : '离线';
      summaries.set(device.id, `${plain(device.name, 36)} · ${platformName(device.platform)} · ${device.id.slice(0, 8)} · ${status} · ${counts.get(device.id) ?? 0} 个会话${agent ? '' : ' · 未登记 Agent'}`);
      if (!agent) continue;
      const capability = !isHistoryOnlyAgent(agent) ? ''
        : (agent === 'claude-code' && this.hub.canCreateClaude?.(device.id))
          || (agent === 'hermes' && this.hub.canCreateHermes?.(device.id)) ? ' · 可新建'
        : agent === 'hermes' && this.hub.canResumeHermes?.(device.id) ? ' · 可续聊' : ' · 只读';
      const suffix = ` - ${agentName(agent)} · ${status}${capability}`;
      choices.push({ op: 'projects', deviceId: device.id, agent, label: `${plain(device.name, choiceLabelLimit - suffix.length)}${suffix}` });
    }
    const summary = [...summaries.values(), devices.length ? '选择 Agent 查看项目。发送 /昵称 新名字 改名，/配对 添加设备。'
      : '没有已配对的设备。发送 /配对 获取安装邀请。'].join('\n');
    return { title: '设备 - Agent', summary,
      choices: [...choices, ...this.navigation({ kind: 'devices', index }, rows.length > start + maxItems)] };
  }

  private nicknameMenu(page: NicknamePage): Menu {
    const { index, nickname } = page;
    const devices = this.db.listDevices().filter(d => nickname !== null || d.reportedName !== undefined)
      .sort((a, b) => a.id.localeCompare(b.id));
    const start = index * maxItems;
    const choices: Choice[] = devices.slice(start, start + maxItems).map(d => {
      const platform = platformName(d.platform);
      const label = `${platform} · ${d.id.slice(0, 8)} · ${plain(d.name, 28)}` +
        (d.reportedName === undefined ? '' : `（${plain(d.reportedName, 28)}）`);
      return { op: 'nickname', deviceId: d.id, nickname, label };
    });
    return { title: nickname === null ? '恢复设备原名' : '设置设备昵称',
      summary: !choices.length ? (nickname === null ? '没有设置昵称的设备。' : '没有已配对的设备。')
        : nickname === null ? '选择要恢复原名的设备。' : `选择要改名为「${nickname}」的设备。`,
      choices: [...choices, ...this.navigation(page, devices.length > start + maxItems)] };
  }

  private navigation(page: Page, hasNext: boolean): Choice[] {
    const choices: Choice[] = [];
    if (page.index > 0) choices.push({ op: 'page', page: { ...page, index: page.index - 1 }, label: '上一页' });
    if (hasNext) choices.push({ op: 'page', page: { ...page, index: page.index + 1 }, label: '下一页' });
    return choices;
  }

  private sessionChoices(sessions: ReturnType<HubDB['listSessions']>): Choice[] {
    const names = new Map(this.db.listDevices().map(d => [d.id, d.name]));
    return sessions.map(s => {
      const label = `${s.title || '未命名会话'} · ${names.get(s.deviceId) ?? s.deviceId} · ${agentName(s.agent, true)} · ${projectName(s.cwd)}`;
      const suffix = isReadOnlySession(s) ? ' · 只读' : '';
      return { op: 'open', id: s.id,
        label: suffix ? `${plain(label, choiceLabelLimit - suffix.length).replace(/[\ud800-\udbff]$/, '')}${suffix}` : label };
    });
  }

  private recentMenu(page: RecentPage): Menu {
    const sessions = this.db.listSessions(maxItems + 1, page.index * maxItems, page.keyword);
    const summary = page.fromOpen ? '选择一个最近会话。' : sessions.length ? '选择会话以打开对应的话题。'
      : page.keyword ? '没有匹配的会话。' : '没有登记的会话。';
    return { title: page.fromOpen ? '打开会话' : '最近会话', summary,
      choices: [...this.sessionChoices(sessions.slice(0, maxItems)), ...this.navigation(page, sessions.length > maxItems)] };
  }

  private projects(page: ProjectsPage): Menu {
    const devices = new Map(this.db.listDevices().map(d => [d.id, d.name]));
    const projects = this.db.listProjects(page.deviceId, maxItems + 1, page.agent, page.index * maxItems, page.keyword);
    const choices: Choice[] = projects.slice(0, maxItems).map(project => ({ op: 'project', project,
      label: `${projectName(project.cwd)} · ${devices.get(project.deviceId) ?? project.deviceId} · ${agentName(project.agent, true)}` }));
    return { title: '项目', summary: projects.length ? '选择已登记项目以查看会话。'
      : page.keyword ? '没有匹配的项目。' : '此处没有已登记的项目。',
      choices: [...choices, ...this.navigation(page, projects.length > maxItems)] };
  }

  private cases(index = 0): Menu {
    if (!this.peers) return { title: 'Agent 协作', summary: '协作信箱未启用。' };
    const rows = this.peers({ op: 'cases' }).cases as { caseId: string; manual: number }[];
    const start = index * maxItems;
    const choices: Choice[] = rows.slice(start, start + maxItems).map(row => ({
      op: 'case', caseId: row.caseId,
      label: `${row.caseId} · ${row.manual ? '人工接管' : '自动收件'}`,
    }));
    if (index) choices.push({ op: 'cases', label: '上一页', index: index - 1 });
    if (rows.length > start + maxItems) choices.push({ op: 'cases', label: '下一页', index: index + 1 });
    return { title: 'Agent 协作', summary: rows.length ? `共 ${rows.length} 场讨论，按最近更新排序。` : '暂无协作记录。', choices };
  }

  private peerCase(caseId: string, stale = false): Menu {
    if (!this.peers) return this.cases();
    const { minutes, manual, revision, interrupted } = this.peers({ op: 'review', caseId });
    if (!minutes) return { title: 'Agent 协作', summary: '没有找到这场讨论。' };
    const labels: Record<string, string> = {
      'verified-recovery': '已验证恢复', 'recovery-unverified': '生产恢复未经验证',
      'maintenance-recovery-recorded': '维护恢复已记录', 'maintenance-notified': '已发维护通知',
    };
    const lines = [
      ...(stale ? ['卡片状态已变更，本次未操作。'] : []),
      `${manual ? '人工接管' : '自动收件'} · 记录 #${minutes.asOfSeq}`,
      ...(interrupted.length ? [`${interrupted.length} 封信处理结果待核对，未自动重发。`] : []),
      ...(minutes.conflicts.length ? [`${minutes.conflicts.length} 条记录存在冲突。`] : []),
      `目的：${plain(minutes.objective?.text || '未记录', 140)}`,
      `结论：${plain(minutes.conclusion.text || labels[minutes.conclusion.status] || '尚未确定', 170)}`,
    ];
    for (const task of minutes.commitments.slice(-3)) {
      const status = task.status === 'reported' ? '本人已报告' : task.status === 'fulfilled' ? '已验证' : '待办';
      lines.push(`${status} · ${task.owner.peerId}：${plain(task.promise || task.id, 110)}`);
    }
    for (const item of minutes.discussion.slice(-2)) {
      const who = item.from === '@human' ? `人工${item.fromOwnerId ? ` · ${item.fromOwnerId}` : ''}` : item.from;
      lines.push(`${who}：${plain(item.text || item.id, 160)}`);
    }
    return {
      title: `Agent 协作 · ${caseId}`, summary: lines.join('\n'),
      choices: [{ op: 'control', caseId, revision, action: manual ? 'release' : 'takeover',
        label: manual ? '恢复自动收件' : '人工接管' }, { op: 'cases', label: '全部讨论' }],
    };
  }

  async pushPeerCase(caseId: string, eventId: string) {
    const menu = this.peerCase(caseId);
    if (!menu.choices) throw new Error('No peer discussion to send');
    return this.sendMenu({ eventId }, menu, () => true);
  }

  private project(page: ProjectPage): Menu {
    const { project, index, includeCreate } = page;
    const writable = this.canCreate(project);
    // Reserve the first-page create slot consistently even if project capabilities change while paging.
    const firstPage = index === 0;
    const limit = firstPage && includeCreate ? maxItems - 1 : maxItems;
    const offset = firstPage ? 0 : index * maxItems - Number(includeCreate);
    const sessions = this.db.listProjectSessions(project.deviceId, project.agent, project.cwd, limit + 1, offset);
    const choices = this.sessionChoices(sessions.slice(0, limit));
    if (firstPage && includeCreate && writable) choices.unshift({
      op: 'create', project, label: '在此设备和项目新建会话',
      ...(project.agent === 'hermes' && { localId: hermesLocalId() }),
    });
    const resumeOnly = project.agent === 'hermes' && this.hub.canResumeHermes?.(project.deviceId, project.cwd)
      || project.agent === 'doubao-work' && this.db.projectHasSendableSession(project.deviceId, project.agent, project.cwd);
    const summary = writable ? project.cwd : `${project.cwd}\n${resumeOnly ? '可续聊 · 请选择支持续聊的已有会话。' : '只读 · 可打开已有会话。'}`;
    return { title: projectName(project.cwd), summary,
      choices: [...choices, ...this.navigation(page, sessions.length > limit)] };
  }

  private async open(id: string, inbound?: number): Promise<Menu> {
    const session = this.db.getSession(id);
    if (!session) return { title: '会话未找到', summary: '请使用 /recent 重新选择。' };
    const guidance = isReadOnlySession(session) ? '此会话只读，可在话题内查看最近对话。' : '请在话题内续聊。';
    const shortcut: Menu = { title: session.title || '会话已打开', summary: guidance,
      choices: [{ op: 'open', id, label: '进入原话题' }] };
    // A menu issued before the first open still has a callback instead of a direct link.
    if (inbound === undefined && this.topics.threadLink(id)) return shortcut;
    const info = await this.topics.open(id, true, inbound);
    if (!info || info.state === 'unbound' || info.state === 'paused') {
      return { title: '未打开会话', summary: '会话绑定已变更。请使用 /recent 重新选择。' };
    }
    if (info.rootMessageId && this.topics.threadLink(id)) return shortcut;
    return { title: '正在打开会话', summary: `会话卡将发送到这里。${guidance}` };
  }

  private canCreate({ deviceId, agent, cwd }: Project): boolean {
    return agent === 'codex' || (agent === 'dsh' && this.db.projectHasSendableSession(deviceId, agent, cwd))
      || (agent === 'claude-code' && this.hub.canCreateClaude?.(deviceId, cwd) === true)
      || (agent === 'hermes' && this.hub.canCreateHermes?.(deviceId, cwd) === true);
  }

  private async select(event: Extract<FeishuEvent, { kind: 'action' }>): Promise<Menu | undefined> {
    if (!event.token) return;
    const row = this.db.db.prepare(`SELECT choice FROM feishu_dm_choices
      WHERE scope=? AND token=? AND chat=? AND root=? AND expires_at>?`)
      .get(this.scope, event.token, event.chat, event.root, Date.now()) as { choice: string } | undefined;
    if (!row) return;
    const choice = JSON.parse(row.choice) as Choice;
    switch (choice.op) {
      case 'nickname': {
        const device = this.db.db.transaction(() => {
          this.db.db.prepare('DELETE FROM feishu_dm_choices WHERE scope=? AND chat=? AND root=?')
            .run(this.scope, event.chat, event.root);
          if (!this.db.setDeviceNickname(choice.deviceId, choice.nickname)) return;
          this.topics.refreshDeviceCards(choice.deviceId);
          return this.db.listDevices().find(d => d.id === choice.deviceId);
        })();
        if (!device) return { title: '未修改昵称', summary: '设备已不存在，请发送 /devices 查看设备。' };
        this.hub.broadcastDevices?.();
        return { title: choice.nickname === null ? '已恢复原名' : '已设置设备昵称',
          summary: `${choice.label} → ${device.name}`,
          choices: [{ op: 'devices', label: '查看设备' }] };
      }
      case 'open': return this.open(choice.id);
      case 'cases': return this.cases(choice.index);
      case 'case': return this.peerCase(choice.caseId);
      case 'control': {
        if (!this.peers) return;
        const result = this.peers({ op: choice.action, caseId: choice.caseId, revision: choice.revision,
          id: `feishu-${event.token}`, ...this.peerOrigin });
        return this.peerCase(choice.caseId, result.status === 'stale');
      }
      case 'devices': return this.devices();
      case 'recent': return this.recentMenu({ kind: 'recent', index: 0 });
      case 'projects': return this.projects({ kind: 'projects', index: 0, deviceId: choice.deviceId, agent: choice.agent });
      case 'project': return this.project({ kind: 'project', index: 0, project: choice.project, includeCreate: this.canCreate(choice.project) });
      case 'page':
        switch (choice.page.kind) {
          case 'devices': return this.devices(choice.page.index);
          case 'nickname': return this.nicknameMenu(choice.page);
          case 'recent': return this.recentMenu(choice.page);
          case 'projects': return this.projects(choice.page);
          case 'project': return this.project(choice.page);
        }
        return;
      case 'create': {
        if (!this.db.db.prepare('DELETE FROM feishu_dm_choices WHERE scope=? AND token=?').run(this.scope, event.token).changes) return;
        if (isHistoryOnlyAgent(choice.project.agent) && (!this.canCreate(choice.project)
          || (choice.project.agent === 'hermes' && !choice.localId))) {
          return { title: '暂不能新建会话', summary: '请在设备在线且项目可用时，从 /projects 重新选择。' };
        }
        try {
          const made = await this.hub.createSession(choice.project,
            choice.project.agent === 'hermes' && choice.localId ? { source: 'feishu', localId: choice.localId }
              : choice.project.agent === 'codex' ? { source: 'feishu' } : undefined);
          if (made.sessionId && await this.topics.open(made.sessionId, false)) {
            return { title: '会话已新建', summary: '会话卡将发送到这里。请在卡片的话题内发送第一条消息。' };
          }
        } catch { /* The device may have started the session even without an acknowledgment. */ }
        return { title: '新建结果未确认', summary: '请先查看该设备或 /recent，避免重复新建。' };
      }
    }
  }

  private async sendMenu(event: Pick<MenuEvent, 'eventId'> & { chat?: string }, menu: Menu, isCurrent: () => boolean) {
    const choices: { choice: Choice; token: string }[] = [];
    const buttons = (menu.choices ?? []).map(choice => {
      const label = plain(choice.label, choiceLabelLimit);
      const url = choice.op === 'open' && this.topics.threadLink(choice.id);
      if (url) return { tag: 'button', type: 'primary', text: { tag: 'plain_text', content: label },
        behaviors: [{ type: 'open_url', default_url: url }] };
      const token = randomUUID();
      choices.push({ choice, token });
      return button(label, 'select', token);
    });
    const uuid = createHash('sha256').update(this.scope).update('\0').update(event.eventId).digest('hex').slice(0, 36);
    const root = await this.transport.createRoot(card(menu.title, [field(plain(menu.summary, 1200)), ...buttons]), uuid);
    if ((event.chat && root.chat !== event.chat) || !isCurrent()) return;
    this.db.db.transaction(() => {
      const now = Date.now();
      this.db.db.prepare('DELETE FROM feishu_dm_choices WHERE expires_at<=?').run(now);
      const insert = this.db.db.prepare('INSERT INTO feishu_dm_choices(scope,token,chat,root,expires_at,choice) VALUES (?,?,?,?,?,?)');
      for (const { choice, token } of choices) insert.run(this.scope, token, root.chat, root.root, now + menuTtl, JSON.stringify(choice));
    })();
    return root;
  }
}
