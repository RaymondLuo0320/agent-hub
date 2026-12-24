import { useEffect, useRef, useState } from 'react';
import { createPairCode, fetchFeishuTopic, setAccessToken, setFeishuTopic, type FeishuTopic } from './api.ts';

const labels: Record<FeishuTopic['state'], string> = {
  disabled: '未启用', unbound: '未绑定', paused: '已暂停', pending: '创建中',
  retrying: '等待重试', syncing: '同步中', active: '已同步', needs_attention: '创建结果未确认',
};

export function TopicControls({ sessionId }: { sessionId: string }) {
  const [topic, setTopic] = useState<FeishuTopic>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef(0);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    const poll = async () => {
      const current = request.current;
      try {
        const next = await fetchFeishuTopic(sessionId, controller.signal);
        if (!controller.signal.aborted && current === request.current) setTopic(next);
        if (next.state === 'disabled') return;
      } catch (err) {
        if (!controller.signal.aborted && current === request.current) setError((err as Error).message);
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 3000);
    };
    void poll();
    return () => { request.current++; controller.abort(); clearTimeout(timer); };
  }, [sessionId]);

  async function change(mode: 'active' | 'paused' | 'unbound') {
    if (mode === 'active' && topic?.state === 'unbound' && !confirm('将此会话状态和后续回复同步到飞书所有者与机器人的私聊？')) return;
    const current = ++request.current;
    setBusy(true);
    setError('');
    try {
      const next = await setFeishuTopic(sessionId, mode);
      if (current === request.current) setTopic(next);
    } catch (err) {
      if (current === request.current) setError((err as Error).message);
    } finally {
      if (current === request.current) setBusy(false);
    }
  }
  if (topic?.state === 'disabled' || (!topic && !error)) return null;
  const state = topic?.state ?? 'disabled';
  const hasBinding = !['unbound', 'disabled'].includes(state);
  const canActivate = state === 'unbound' || state === 'paused';
  return (
    <div className="session-tools">
      <span role="status">飞书 · {labels[state]}</span>
      {canActivate && <button disabled={busy} onClick={() => change('active')}>{state === 'paused' ? '恢复' : '绑定'}</button>}
      {hasBinding && state !== 'paused' && <button disabled={busy} onClick={() => change('paused')}>暂停</button>}
      {hasBinding && <button disabled={busy} onClick={() => change('unbound')}>解绑</button>}
      {error && <span role="alert" className="error">{error}</span>}
    </div>
  );
}

export function DeviceControls() {
  const [open, setOpen] = useState(false);
  const [credential, setCredential] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function pair() {
    setBusy(true); setError(''); setCode('');
    try { setCode((await createPairCode()).code); }
    catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }
  return <>
    <button className="device-tools-button" aria-expanded={open} onClick={() => setOpen(v => !v)}>设备</button>
    {open && (
      <div className="session-tools device-tools-panel">
        <form onSubmit={event => {
          event.preventDefault(); setAccessToken(credential); location.reload();
        }}>
          <input type="password" aria-label="访问令牌" placeholder="访问令牌" value={credential} onChange={event => setCredential(event.target.value)} />
          <button disabled={!credential.trim()}>连接</button>
        </form>
        <button disabled={busy} onClick={pair}>生成配对码</button>
        {code && <output aria-label="配对码"><code>{code}</code></output>}
        {error && <span role="alert" className="error">{error}</span>}
      </div>
    )}
  </>;
}
