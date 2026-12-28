import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  fetchDevices, fetchSessions, sendMessage, connectWs,
  createSession, selectModel, fetchModelCatalog, cancelSession,
  type Device, type Session, type Message, type HubEvent, type LiveState, type ModelCatalog,
} from './api.ts';

import { acceptsLiveState, deliveryNotice, rewindReadMarks, sessionBadge, terminalStatus, type Notice } from './conversation.ts';
import { SessionHistory, type HistoryView } from './sessionHistory.ts';
import { DeviceControls, TopicControls } from './SessionTools.tsx';

const EMPTY_MESSAGES: Message[] = [];

interface ProjectGroup {
  cwd: string;
  projectName: string;
  sessions: Session[];
  canCreate: boolean;
}
interface AgentGroup {
  agent: string;
  projects: ProjectGroup[];
  total: number;
}
interface DeviceGroup {
  device: Device | null;
  deviceId: string;
  agents: AgentGroup[];
  total: number;
}

type SessionChange =
  | { type: 'upsert'; session: Session }
  | { type: 'status'; id: string; status: string }
  | { type: 'prune'; deviceId: string; agent: string };

function applySessionChanges(rows: Map<string, Session>, changes: SessionChange[]) {
  for (const change of changes) {
    if (change.type === 'upsert') rows.set(change.session.id, change.session);
    else if (change.type === 'status') {
      const session = rows.get(change.id);
      if (session && session.status !== change.status) rows.set(change.id, { ...session, status: change.status });
    } else {
      for (const [id, session] of rows) {
        if (session.deviceId === change.deviceId && session.agent === change.agent) rows.delete(id);
      }
    }
  }
}

export default function App() {
  const [devices, setDevices] = useState<Device[]>([]);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const watch = useRef<SessionHistory>(null);
  const pendingById = useRef(new Map<string, ReturnType<SessionHistory['pending']>>());
  const socketOpen = useRef(false);
  const [connected, setConnected] = useState(false);
  const [currentHistory, setCurrentHistory] = useState<{ id: string; view: HistoryView } | null>(null);
  const history = currentHistory?.id === activeId ? currentHistory.view : undefined;
  const [drafts, setDrafts] = useState(new Map<string, string>());
  const [notices, setNotices] = useState(new Map<string, Notice>());
  const sends = useRef(new Map<string, number>());
  const nextSend = useRef(0);
  const messages = history?.messages ?? EMPTY_MESSAGES;
  const input = (activeId && drafts.get(activeId)) || '';
  const notice = activeId && notices.get(activeId);
  const [collapsed, setCollapsed] = useState<Map<string, boolean>>(new Map());
  const [liveState, setLiveState] = useState<{ id: string; state: LiveState } | null>(null);
  const [readMarks, setReadMarks] = useState<Map<string, number>>(loadReadMarks);
  const [showNewSession, setShowNewSession] = useState<string | null>(null); // "deviceId:agent:cwd"
  const [newSessionPrompt, setNewSessionPrompt] = useState('');
  const [modelCatalog, setModelCatalog] = useState<{ id: string; catalog: ModelCatalog } | null>(null);
  const [pickerId, setPickerId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const saved = localStorage.getItem('agenthub_sidebar_width');
    return saved ? Math.max(240, Math.min(600, Number(saved))) : 340;
  });
  const messagesRef = useRef<HTMLDivElement>(null);
  const scroll = useRef<{ id: string; anchor?: { node: HTMLElement; top: number } }>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const dragging = useRef(false);
  const active = sessions.find(s => s.id === activeId);
  const activeOnline = devices.some(d => d.id === active?.deviceId && d.online);
  const activeReadOnly = active ? isReadOnly(active) : false;
  const canSend = connected && activeOnline && !activeReadOnly;
  const activeLive = connected && activeOnline && liveState?.id === activeId ? liveState.state : undefined;

  const onDragStart = useCallback((e: React.MouseEvent | React.TouchEvent) => {
    e.preventDefault();
    dragging.current = true;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMove = (ev: MouseEvent | TouchEvent) => {
      if (!dragging.current) return;
      const clientX = 'touches' in ev ? ev.touches[0].clientX : ev.clientX;
      const width = Math.max(240, Math.min(600, clientX));
      setSidebarWidth(width);
    };
    const onUp = () => {
      dragging.current = false;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      document.removeEventListener('touchmove', onMove);
      document.removeEventListener('touchend', onUp);
      setSidebarWidth(w => { localStorage.setItem('agenthub_sidebar_width', String(w)); return w; });
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    document.addEventListener('touchmove', onMove);
    document.addEventListener('touchend', onUp);
  }, []);

  useEffect(() => {
    let snapshot: AbortController;
    let snapshotChanges: SessionChange[] | undefined;
    let pending: SessionChange[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let deviceRevision = 0;
    let deviceRows: Device[] = [];
    let metadata = new Map<string, Session>();
    function clearLive(id: string) {
      setLiveState(prev => prev?.id === id ? null : prev);
    }
    function updateDevices(rows: Device[]) {
      deviceRows = rows;
      setDevices(rows);
      const id = watch.current?.id;
      if (id && !acceptsLiveState(id, metadata.get(id), rows)) clearLive(id);
    }
    function commitSessions(rows: Map<string, Session>, changed?: Session[]) {
      const previous = metadata;
      metadata = rows;
      const id = watch.current?.id;
      const oldActive = id ? previous.get(id) : undefined;
      const newActive = id ? metadata.get(id) : undefined;
      if (id && (!newActive || (terminalStatus(newActive.status) && (
        changed?.some(s => s.id === id) || oldActive?.status !== newActive.status ||
        oldActive.lastSeq !== newActive.lastSeq || oldActive.outcome !== newActive.outcome
      )))) clearLive(id);
      const list = [...rows.values()];
      setReadMarks(prev => {
        const next = rewindReadMarks(prev, previous, changed ?? list, id);
        if (next !== prev) saveReadMarks(next);
        return next;
      });
      setSessions(list);
    }
    function takePending() {
      clearTimeout(timer);
      timer = undefined;
      const changes = pending;
      pending = [];
      return changes;
    }
    function flush() {
      const changes = takePending();
      if (!changes.length) return;
      const rows = new Map(metadata);
      applySessionChanges(rows, changes);
      commitSessions(rows, changes.flatMap(change => change.type === 'upsert' ? [change.session] : []));
    }
    function changeSessions(change: SessionChange) {
      snapshotChanges?.push(change);
      pending.push(change);
      // Node baselines arrive as individual socket frames; publish one list per burst.
      timer ??= setTimeout(flush, 50);
    }
    function refresh() {
      flush();
      snapshot?.abort();
      snapshot = new AbortController();
      const { signal } = snapshot;
      const revision = deviceRevision;
      snapshotChanges = [];
      fetchDevices().then(rows => {
        if (!signal.aborted && revision === deviceRevision) updateDevices(rows);
      }).catch(console.error);
      fetchSessions(signal).then(sessions => {
        if (signal.aborted) return;
        takePending();
        const rows = new Map(sessions.map(session => [session.id, session]));
        applySessionChanges(rows, snapshotChanges ?? []);
        commitSessions(rows);
      }).catch(err => { if (!signal.aborted) console.error(err); }).finally(() => {
        if (!signal.aborted) snapshotChanges = undefined;
      });
    }
    refresh();
    const disconnect = connectWs((e: HubEvent) => {
      if (e.name === 'device.list') {
        deviceRevision++;
        updateDevices(e.payload.devices);
      }
      if (e.name === 'session.upsert') {
        changeSessions({ type: 'upsert', session: e.payload.session });
      }
      if (e.name === 'session.append') {
        const session = watch.current;
        const id = e.payload.sessionId ?? e.payload.messages[0]?.sessionId;
        if (session && id === session.id) session.receive(e.payload.messages, e.payload.replace === true, e.payload.throughSeq);
      }
      if (e.name === 'session.pruned') {
        const { deviceId, agent } = e.payload;
        changeSessions({ type: 'prune', deviceId, agent });
      }
      if (e.name === 'session.status') {
        changeSessions({ type: 'status', id: e.payload.sessionId, status: e.payload.status });
        if (terminalStatus(e.payload.status)) clearLive(e.payload.sessionId);
      }
      if (e.name === 'session.liveState') {
        const id = e.payload.sessionId;
        if (watch.current?.id === id) flush();
        if (acceptsLiveState(watch.current?.id, metadata.get(id), deviceRows)) {
          setLiveState({ id, state: e.payload.state });
        }
      }
    }, () => {
      socketOpen.current = true;
      setConnected(true);
      refresh();
      setLiveState(null);
      watch.current?.connect();
    }, () => {
      socketOpen.current = false;
      setConnected(false);
      setLiveState(null);
      watch.current?.disconnect();
    });
    return () => { snapshot.abort(); takePending(); socketOpen.current = false; disconnect(); };
  }, []);

  useLayoutEffect(() => {
    setLiveState(null);
    if (!activeId) return;
    const previous = pendingById.current.get(activeId);
    const session = new SessionHistory(activeId, previous?.messages ?? [], (view, change) => {
      if (watch.current !== session) return;
      const pane = messagesRef.current;
      if (change === 'older') {
        const node = pane?.querySelector<HTMLElement>('.msg');
        if (node) scroll.current = { id: activeId, anchor: { node, top: node.getBoundingClientRect().top } };
      } else if (change === 'latest' || change === 'send' || change === 'reset' ||
        (change === 'live' && pane && !scroll.current?.anchor && pane.scrollHeight - pane.clientHeight - pane.scrollTop < 48)) {
        scroll.current = { id: activeId };
      }
      if (change === 'reset') {
        setReadMarks(prev => {
          if (!prev.has(activeId)) return prev;
          const next = new Map(prev);
          next.delete(activeId);
          saveReadMarks(next);
          return next;
        });
      }
      const pending = session.pending();
      if (pending.messages.length) pendingById.current.set(activeId, pending);
      else pendingById.current.delete(activeId);
      setCurrentHistory({ id: activeId, view });
    }, undefined, previous?.echoes);
    scroll.current = { id: activeId };
    watch.current = session;
    setCurrentHistory({ id: activeId, view: session.snapshot() });
    if (socketOpen.current) session.connect();
    return () => {
      watch.current = null;
      scroll.current = null;
      session.close();
    };
  }, [activeId]);

  const deviceState = useRef<{ id: string | null; online: boolean }>(null);
  useEffect(() => {
    const before = deviceState.current;
    deviceState.current = { id: activeId, online: activeOnline };
    if (before && before.id === activeId && before.online !== activeOnline) void watch.current?.refresh();
  }, [activeId, activeOnline]);

  // 新消息到达时更新已读（如果正在查看）
  useEffect(() => {
    if (!activeId || !history) return;
    const maxSeq = messages.reduce((max, m) => Math.max(max, m.seq), history.throughSeq);
    setReadMarks(prev => {
      if ((prev.get(activeId) ?? 0) >= maxSeq) return prev;
      const next = new Map(prev).set(activeId, maxSeq);
      saveReadMarks(next);
      return next;
    });
  }, [messages, history?.throughSeq, activeId]);

  useLayoutEffect(() => {
    const pane = messagesRef.current;
    const next = scroll.current;
    if (!pane || !next || next.id !== activeId) return;
    scroll.current = null;
    if (next.anchor) {
      const { node, top } = next.anchor;
      if (pane.contains(node)) pane.scrollTop += node.getBoundingClientRect().top - top;
    } else pane.scrollTop = pane.scrollHeight;
  }, [active?.id, activeId, history]);

  const onSend = useCallback(async () => {
    if (!activeId || !canSend || !input.trim() || watch.current?.id !== activeId) return;
    const id = activeId;
    const text = input.trim();
    const seq = --nextSend.current;
    sends.current.set(id, seq);
    setNotices(prev => { const next = new Map(prev); next.delete(id); return next; });
    const optimistic: Message = { sessionId: id, seq, kind: 'user', role: 'user', text, time: Date.now() };
    watch.current.addPending(optimistic);
    setDrafts(prev => new Map(prev).set(id, ''));
    try {
      const { delivery } = await sendMessage(id, text);
      if (sends.current.get(id) === seq) {
        setNotices(prev => new Map(prev).set(id, deliveryNotice(delivery, prev.get(id))));
      }
    } catch (err) {
      if (watch.current?.id === id) watch.current.removePending(seq);
      else {
        const pending = pendingById.current.get(id);
        const messages = pending?.messages.filter(m => m.seq !== seq);
        if (pending && messages?.length) pendingById.current.set(id, { ...pending, messages });
        else pendingById.current.delete(id);
      }
      setDrafts(prev => prev.get(id) ? prev : new Map(prev).set(id, text));
      if (sends.current.get(id) === seq) {
        setNotices(prev => new Map(prev).set(id, { kind: 'error', text: (err as Error).message }));
      }
    }
  }, [activeId, canSend, input]);

  const onCreateSession = useCallback(async (deviceId: string, group: string, cwd: string) => {
    if (creating) return; // 防重复点击
    const prompt = newSessionPrompt.trim();
    setCreating(true);
    try {
      const agent = group === 'codex-cli' ? 'codex' : group;
      const result = await createSession(deviceId, agent, cwd, prompt || undefined, group);
      setShowNewSession(null);
      setNewSessionPrompt('');
      const id = result.sessionId ?? `${deviceId}:${result.localId}`;
      setActiveId(id);
      if (agent === 'dsh' && prompt) {
        // session.create 的 upsert 先于 ack 到达 Hub，无需猜测固定延时。
        const { delivery } = await sendMessage(id, prompt);
        setNotices(prev => new Map(prev).set(id, deliveryNotice(delivery, prev.get(id))));
      }
    } catch (err) {
      alert(`创建失败: ${(err as Error).message}`);
    } finally {
      setCreating(false);
    }
  }, [newSessionPrompt, creating]);

  const onCancel = useCallback(async (sessionId: string) => {
    if (cancelling) return;
    setCancelling(true);
    try {
      await cancelSession(sessionId);
    } catch (err) {
      alert(`取消失败: ${(err as Error).message}`);
    } finally {
      setCancelling(false);
    }
  }, [cancelling]);

  const onSelectModel = useCallback(async (provider: string, model: string, effort?: string) => {
    if (!activeId) return;
    try {
      await selectModel(activeId, provider, model, effort);
      setPickerId(null);
    } catch (err) {
      alert(`切换失败: ${(err as Error).message}`);
    }
  }, [activeId]);

  const isCollapsed = (key: string, fallback = false) => collapsed.get(key) ?? fallback;
  const toggle = (key: string, fallback = false) =>
    setCollapsed(prev => new Map(prev).set(key, !(prev.get(key) ?? fallback)));

  const groups = useMemo<DeviceGroup[]>(() => {
    const deviceById = new Map(devices.map(device => [device.id, device]));
    const byDevice = new Map<string, Session[]>(devices.map(device => [device.id, []]));
    for (const s of sessions) {
      const list = byDevice.get(s.deviceId) ?? [];
      list.push(s);
      byDevice.set(s.deviceId, list);
    }
    const result: DeviceGroup[] = [];
    for (const [deviceId, deviceSessions] of byDevice) {
      const device = deviceById.get(deviceId) ?? null;
      const byAgent = new Map<string, Session[]>();
      for (const s of deviceSessions) {
        // 优先用 createdVia（创建时选择的目标分组），否则按 originator 分
        const groupAgent = isHistoryOnlyAgent(s.agent) ? s.agent : s.createdVia
          ?? (s.agent === 'codex' && (s.originator === 'codex_exec' || s.originator === 'codex-tui')
            ? 'codex-cli'
            : s.agent);
        const list = byAgent.get(groupAgent) ?? [];
        list.push(s);
        byAgent.set(groupAgent, list);
      }
      const agents: AgentGroup[] = [];
      for (const [agent, agentSessions] of byAgent) {
        const byCwd = new Map<string, Session[]>();
        for (const s of agentSessions) {
          const list = byCwd.get(s.cwd) ?? [];
          list.push(s);
          byCwd.set(s.cwd, list);
        }
        const projects: ProjectGroup[] = [...byCwd.entries()].map(([cwd, ss]) => ({
          cwd,
          projectName: projectNameOf(cwd),
          sessions: ss.sort((a, b) => b.updatedAt - a.updatedAt),
          canCreate: agent === 'codex' || agent === 'codex-cli' || (agent === 'dsh' && ss.some(s => !isReadOnly(s))),
        })).sort((a, b) => (b.sessions[0]?.updatedAt ?? 0) - (a.sessions[0]?.updatedAt ?? 0));
        agents.push({ agent, projects, total: agentSessions.length });
      }
      agents.sort((a, b) => b.total - a.total);
      result.push({ device, deviceId, agents, total: deviceSessions.length });
    }
    return result.sort((a, b) => {
      const aOn = a.device?.online ? 1 : 0;
      const bOn = b.device?.online ? 1 : 0;
      if (aOn !== bOn) return bOn - aOn;
      return b.total - a.total;
    });
  }, [sessions, devices]);

  return (
    <div className="layout">
      <aside
        ref={sidebarRef}
        className={`sidebar ${activeId ? 'hidden-mobile' : ''}`}
        style={{ width: sidebarWidth, minWidth: sidebarWidth }}
      >
        <header className="brand">
          <span className="logo">🐋</span>
          <h1>AgentHub</h1>
          <span className="session-count">{sessions.length}</span>
        </header>
        <DeviceControls />
        <div className="tree">
          {groups.map(g => (
            <div key={g.deviceId} className="tree-device">
              <button className="tree-row device-row" onClick={() => toggle(g.deviceId)}>
                <span className="chevron">{isCollapsed(g.deviceId) ? '▸' : '▾'}</span>
                <span className={`dot ${g.device?.online ? 'on' : ''}`} />
                <span className="row-label">{g.device?.name ?? g.deviceId.slice(0, 8)}</span>
                <span className="row-meta">{g.device?.platform}</span>
                <span className="row-count">{g.total}</span>
              </button>
              {!isCollapsed(g.deviceId) && g.agents.map(a => {
                const agentKey = `${g.deviceId}:${a.agent}`;
                const historyOnly = isHistoryOnlyAgent(a.agent);
                const agentCollapsed = isCollapsed(agentKey, historyOnly);
                return (
                <div key={`${g.deviceId}:${a.agent}`} className="tree-agent">
                  <button className="tree-row agent-row" onClick={() => toggle(agentKey, historyOnly)} aria-expanded={!agentCollapsed}>
                    <span className="chevron">{agentCollapsed ? '▸' : '▾'}</span>
                    <span className="agent-icon">{agentIcon(a.agent)}</span>
                    <span className="row-label">{agentLabel(a.agent)}</span>
                    {historyOnly && <span className="row-meta">只读</span>}
                    <span className="row-count">{a.total}</span>
                  </button>
                  {!agentCollapsed && a.projects.map(p => (
                    <div key={`${g.deviceId}:${a.agent}:${p.cwd}`} className="tree-project">
                      <div className="project-header">
                        <button className="tree-row project-row" onClick={() => toggle(`${g.deviceId}:${a.agent}:${p.cwd}`)} title={p.cwd}>
                          <span className="chevron">{isCollapsed(`${g.deviceId}:${a.agent}:${p.cwd}`) ? '▸' : '▾'}</span>
                          <span className="project-icon">📁</span>
                          <span className="row-label">{p.projectName}</span>
                          {!p.canCreate && <span className="row-meta">{p.sessions.some(s => !isReadOnly(s)) ? '可续聊' : '只读'}</span>}
                          <span className="row-count">{p.sessions.length}</span>
                        </button>
                        {p.canCreate && <button
                          className="new-session-btn"
                          title="在此项目新建会话"
                          onClick={() => setShowNewSession(showNewSession === `${g.deviceId}:${a.agent}:${p.cwd}` ? null : `${g.deviceId}:${a.agent}:${p.cwd}`)}
                        >＋</button>}
                      </div>
                      {p.canCreate && showNewSession === `${g.deviceId}:${a.agent}:${p.cwd}` && (
                        <div className="new-session-form">
                          <textarea
                            placeholder="第一条消息（可选，留空则创建空会话）"
                            value={newSessionPrompt}
                            onChange={e => setNewSessionPrompt(e.target.value)}
                          />
                          <button onClick={() => onCreateSession(g.deviceId, a.agent, p.cwd)} disabled={creating}>
                            {creating ? '创建中…' : '创建会话'}
                          </button>
                        </div>
                      )}
                      {!isCollapsed(`${g.deviceId}:${a.agent}:${p.cwd}`) && p.sessions.map(s => {
                        const badge = sessionBadge(s, readMarks.get(s.id) ?? 0, activeId === s.id ? activeLive : undefined);
                        return (
                          <button
                            key={s.id}
                            className={`tree-row session-row ${activeId === s.id ? 'active' : ''}`}
                            onClick={() => setActiveId(s.id)}
                          >
                            <span className={`badge ${badge.cls}`} title={badge.label}>{badge.icon}</span>
                            <span className="session-title">{s.title || s.localId.slice(0, 12)}</span>
                            <span className="session-time">{timeAgo(s.updatedAt)}</span>
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </div>
              ); })}
            </div>
          ))}
          {groups.length === 0 && <p className="empty">暂无会话。在设备上启动 agent 后自动出现。</p>}
        </div>
        <div
          className="resize-handle"
          onMouseDown={onDragStart}
          onTouchStart={onDragStart}
          title="拖拽调整宽度"
        />
      </aside>

      <main className={`chat ${activeId ? '' : 'hidden-mobile'}`}>
        {active ? (
          <>
            <header className="chat-header">
              <button className="back" onClick={() => setActiveId(null)}>←</button>
              <div className="chat-title">
                <h2>{active.title || active.localId}</h2>
                <p>{agentLabel(active.agent)}{activeReadOnly ? ' · 只读' : ''} · {active.cwd}</p>
              </div>
              {!isHistoryOnlyAgent(active.agent) && active.agent !== 'doubao-work' && <button className="model-btn" disabled={!activeOnline || active.agent !== 'dsh' || active.controls?.model === false} onClick={() => {
                setPickerId(pickerId === active.id ? null : active.id);
                if (modelCatalog?.id !== active.id) fetchModelCatalog(active.deviceId, active.agent)
                  .then(catalog => setModelCatalog({ id: active.id, catalog })).catch(console.error);
              }}>⚙️ 模型</button>}
              {(() => {
                const isRunning = activeLive?.running || active.status === 'running';
                return !isHistoryOnlyAgent(active.agent) && isRunning && activeOnline && active.originator !== 'Codex Desktop' && active.controls?.stop !== false ? (
                  <button
                    className="cancel-btn"
                    onClick={() => onCancel(active.id)}
                    disabled={cancelling}
                    title="取消当前 turn"
                  >{cancelling ? '取消中…' : '⏹ 取消'}</button>
                ) : null;
              })()}
              {(() => { const b = sessionBadge(active, readMarks.get(active.id) ?? 0, activeLive); return <span className={`badge ${b.cls}`} title={b.label}>{b.icon}</span>; })()}
            </header>
            <TopicControls key={active.id} sessionId={active.id} />
            {active.agent === 'dsh' && active.controls?.model !== false && pickerId === active.id && modelCatalog?.id === active.id && (
              <div className="model-picker">
                {modelCatalog.catalog.groups.map(g => (
                  <div key={g.id} className="model-group">
                    <h4>{g.name}</h4>
                    {g.models.map(m => (
                      <div key={m.id} className="model-item">
                        <span className="model-name">{m.name}</span>
                        {m.reasoning?.efforts.map(e => (
                          <button
                            key={e.id}
                            className={`effort-btn ${modelCatalog.catalog.default.model === m.id && modelCatalog.catalog.default.reasoningEffort === e.id ? 'current' : ''}`}
                            onClick={() => onSelectModel(g.id, m.id, e.id)}
                          >{e.name}</button>
                        ))}
                        {!m.reasoning && (
                          <button className="effort-btn" onClick={() => onSelectModel(g.id, m.id)}>使用</button>
                        )}
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            )}
            {(!history || history.status === 'disconnected') && <p className="history-availability" role="status">正在连接 Hub…</p>}
            {history?.offline && (
              <p className="history-availability" role="status">
                {history.cached ? '设备离线，显示缓存消息。' : '设备离线，暂无缓存消息。'}
              </p>
            )}
            {history?.error === 'latest' && (
              <div className="history-availability history-state" role="status">
                最近消息加载失败。 <button onClick={() => void watch.current?.refresh()}>重试</button>
              </div>
            )}
            <div className="messages" ref={messagesRef}>
              {history?.status === 'latest' && <p className="history-state" role="status">正在加载最近消息…</p>}
              {history?.beforeSeq !== undefined && history.status !== 'disconnected' && !history.offline && history.error !== 'latest' && (
                <div className="history-state">
                  <button
                    disabled={history.status !== 'ready'}
                    onClick={() => void watch.current?.older()}
                  >{history.status === 'older' ? '加载中…' : history.error === 'older' ? '重试加载更早消息' : '加载更早消息'}</button>
                  {history.error === 'older' && <span role="status"> 更早的消息加载失败。</span>}
                </div>
              )}
              {messages.map(m => (
                <div key={m.seq} className={`msg ${m.role}`}>
                  <div className="msg-role">{m.role === 'user' ? '👤' : m.role === 'tool' ? '🔧' : m.role === 'system' ? 'ℹ️' : '🤖'}</div>
                  <div className="msg-body"><pre>{m.text}</pre></div>
                </div>
              ))}
            </div>
            {!activeReadOnly && <footer className="composer">
              {notice && <div role={notice.kind === 'error' ? 'alert' : 'status'} className={notice.kind === 'error' ? 'error' : 'delivery'}>{notice.text}</div>}
              <textarea
                value={input}
                disabled={!canSend}
                placeholder={canSend ? (active.agent === 'doubao-work' && active.cwd === '本地电脑' ? '发送时会切换到豆包工作桌面窗口…' : '继续这个会话…') : !connected ? '正在连接 Hub…' : '设备离线'}
                onChange={e => { const text = e.target.value; setDrafts(prev => new Map(prev).set(active.id, text)); }}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); onSend(); }
                }}
              />
              <button className="send" onClick={onSend} disabled={!canSend || !input.trim()}>发送</button>
            </footer>}
          </>
        ) : (
          <div className="placeholder">
            <span>🐋</span>
            <p>选择一个会话</p>
          </div>
        )}
      </main>
    </div>
  );
}

function agentIcon(agent: string): string {
  return { dsh: '🐋', codex: '🤖', 'codex-cli': '🖥️', 'claude-code': '🟣', antigravity: '🚀', 'doubao-work': '🫛' }[agent] ?? '🧩';
}
function agentLabel(agent: string): string {
  return { dsh: 'DSH', codex: 'Codex 桌面版', 'codex-cli': 'Codex CLI', 'claude-code': 'Claude Code', hermes: 'Hermes', antigravity: 'Antigravity', 'doubao-work': '豆包工作' }[agent] ?? agent;
}
function isHistoryOnlyAgent(agent: string): boolean {
  return agent === 'claude-code' || agent === 'hermes';
}
function isReadOnly(session: Session): boolean {
  return isHistoryOnlyAgent(session.agent) || session.controls?.send === false;
}
function projectNameOf(cwd: string): string {
  if (!cwd) return '(未知项目)';
  const parts = cwd.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] ?? cwd;
}
function timeAgo(ts: number): string {
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

const READ_MARKS_KEY = 'agenthub_read_marks';
function loadReadMarks(): Map<string, number> {
  try {
    const raw = localStorage.getItem(READ_MARKS_KEY);
    if (raw) return new Map(Object.entries(JSON.parse(raw)));
  } catch { /* ignore */ }
  return new Map();
}
function saveReadMarks(marks: Map<string, number>) {
  try {
    localStorage.setItem(READ_MARKS_KEY, JSON.stringify(Object.fromEntries(marks)));
  } catch { /* ignore */ }
}
