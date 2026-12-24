import { setTimeout as delay } from 'node:timers/promises';
import { addressHelp, hubAddresses, invitation } from './pairing.ts';

async function manage(command: string) {
  const { local, remote } = hubAddresses();
  const headers = { Authorization: `Bearer ${process.env.AGENTHUB_USER_TOKEN ?? 'dev-token'}` };
  async function request(path: string, method = 'GET') {
    const response = await fetch(local + path, { method, headers, redirect: 'error', signal: AbortSignal.timeout(10_000) })
      .catch(() => { throw new Error(`无法连接 ${local}，请核对 Hub 进程和启动环境。`); });
    if (!response.ok) throw new Error(`Hub HTTP ${response.status}，请使用与 Hub 相同的环境文件和访问令牌。`);
    return response.json();
  }

  if (command === 'devices') {
    const { devices } = await request('/api/devices');
    console.log(JSON.stringify(devices, null, 2));
  } else if (command === 'wait-new') {
    // Compare with the snapshot taken before sending the invitation, even if pairing was fast.
    const known = new Set(process.argv.slice(3));
    const deadline = Date.now() + 10 * 60_000;
    do {
      const { devices } = await request('/api/devices');
      const added = devices.filter((device: { id: string; online: boolean }) => device.online && !known.has(device.id));
      if (added.length) {
        console.log(JSON.stringify(added, null, 2));
        return;
      }
      await delay(3000);
    } while (Date.now() < deadline);
    throw new Error('尚未看到新设备上线。请用 devices 检查是否已配对但未启动。');
  } else if (command === 'pair-local') {
    const { code } = await request('/api/pair/code', 'POST');
    console.log(`node agenthub.mjs pair ${local} ${code}`);
  } else if (command === 'pair') {
    if (!remote) throw new Error(addressHelp);
    const { code } = await request('/api/pair/code', 'POST');
    console.log(invitation(remote, code));
  } else {
    console.log('Usage: node server/src/manage.ts devices | pair | pair-local | wait-new [KNOWN_DEVICE_ID ...]');
  }
}

manage(process.argv[2]).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
