export function hubAddresses(env: NodeJS.ProcessEnv = process.env, port = Number(env.AGENTHUB_PORT ?? 8700)) {
  const host = env.AGENTHUB_HOST ?? '127.0.0.1';
  const localHost = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host;
  const local = new URL(`http://${localHost.includes(':') ? `[${localHost}]` : localHost}:${port}`);
  // The advertised address is for the other device, never for authenticated management requests.
  const advertised = env.AGENTHUB_PUBLIC_URL?.trim();
  const url = advertised ? URL.parse(advertised) : local;
  const remote = url && !/^(?:localhost\.?|127\..*|0\.0\.0\.0|\[::1?\])$/.test(url.hostname)
    && url.origin !== 'null' ? url.origin : undefined;
  return { local: local.origin, remote };
}

export const addressHelp = '还缺少其他设备可访问的 Hub 地址。请让首台设备的 Agent 核对 AGENTHUB_HOST 和端口；使用通配监听或反向代理时，设置 AGENTHUB_PUBLIC_URL 为实际可达的完整地址，重启原 Hub 后再配对。同机接入用 manage.ts pair-local。';

export function invitation(url: string, code: string) {
  return [
    '我已有个人 Agent Hub。请只接入这台设备，不要启动第二个 Hub 或配置飞书机器人。',
    `Hub 地址：${url}`,
    `一次性配对码：${code}（生成后 10 分钟有效，过期请向我索取新码）`,
    '优先使用已有设备包；否则克隆 https://github.com/RaymondLuo0320/agent-hub.git ，按 AGENTS.md 和安装 Skill 的新增设备流程构建。',
    '先检查已有配对和服务，用 doctor --all 发现本机 Agent，确认接入范围。仅新设备执行配对，启动同步后报告设备名、平台、适配器和连接结果。已有配对不要覆盖，登录自启先征得我同意。不要回显配对码或令牌。',
  ].join('\n');
}
