import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const nodeService = { name: 'AgentHub Node', unit: 'agenthub-node.service', label: 'com.agenthub.node' };
export const orcaService = { name: 'AgentPages Orca', unit: 'agentpages-orca.service', label: 'com.agentpages.orca', restart: true };

function command(exec, file, args, allowed = [0]) {
  const result = exec(file, args, { encoding: 'utf8', windowsHide: true });
  if (result.error) throw result.error;
  if (!allowed.includes(result.status)) {
    throw new Error(`${path.basename(file)} failed (${result.status ?? result.signal}): ${result.stderr?.trim() || result.stdout?.trim() || 'no diagnostics'}`);
  }
  return result;
}

function serviceArgs({ launcher, configDir, args }) {
  return [launcher, ...(args ?? ['run', '--config-dir', configDir])];
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function systemdQuote(arg) {
  return `"${arg.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')
    .replaceAll('\r', '\\r').replaceAll('\n', '\\n').replaceAll('\t', '\\t')}"`;
}

export function systemdUnit(options) {
  const { name, restart } = options.service ?? nodeService;
  const args = [options.runtime, ...serviceArgs(options)].map(systemdQuote).join(' ');
  const policy = restart ? 'Restart=on-failure\nRestartSec=10\n' : '';
  return `[Unit]\nDescription=${name}\n\n[Service]\nExecStart=:${args}\n${policy}\n[Install]\nWantedBy=default.target\n`;
}

function manageLinux(action, options, exec, emit) {
  const { unit, name } = options.service ?? nodeService;
  const missing = `${name} is not installed.`;
  const config = options.xdgConfig || path.join(options.home, '.config');
  const file = path.join(config, 'systemd', 'user', unit);
  const systemctl = (...args) => command(exec, 'systemctl', ['--user', ...args]);
  if (action === 'install') {
    write(file, systemdUnit(options));
    systemctl('daemon-reload');
    systemctl('enable', unit);
    systemctl('restart', unit);
  } else if (!fs.existsSync(file)) {
    if (action === 'start') throw new Error(missing);
    emit(missing);
  } else if (action === 'start' || action === 'stop') {
    systemctl(action, unit);
  } else if (action === 'status') {
    const state = systemctl('show', '--property=ActiveState', '--value', unit).stdout.trim();
    emit(`${name} service: ${state}`);
  } else if (action === 'uninstall') {
    systemctl('disable', '--now', unit);
    fs.unlinkSync(file);
    systemctl('daemon-reload');
  }
}

function xml(text) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('\r', '&#13;');
}

export function launchAgent(options) {
  const { label, restart } = options.service ?? nodeService;
  const args = [options.runtime, ...serviceArgs(options)].map(arg => `    <string>${xml(arg)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>RunAtLoad</key>
  <true/>${restart ? '\n  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>' : ''}
</dict>
</plist>
`;
}

function manageMac(action, options, exec, emit) {
  const { label, name } = options.service ?? nodeService;
  const missing = `${name} is not installed.`;
  const file = path.join(options.home, 'Library', 'LaunchAgents', `${label}.plist`);
  if (action !== 'install' && !fs.existsSync(file)) {
    if (action === 'start') throw new Error(missing);
    emit(missing);
    return;
  }
  const domain = `gui/${options.uid}`;
  const service = `${domain}/${label}`;
  const launchctl = (...args) => command(exec, '/bin/launchctl', args);
  launchctl('print', domain);
  const result = command(exec, '/bin/launchctl', ['print', service], [0, 113]);
  const loaded = result.status === 0;
  if (action === 'install') {
    if (loaded) launchctl('bootout', service);
    write(file, launchAgent(options));
    launchctl('bootstrap', domain, file);
  } else if (action === 'start') {
    if (loaded) launchctl('kickstart', service);
    else launchctl('bootstrap', domain, file);
  } else if (action === 'status') {
    const running = loaded && /^\s*state = running\s*$/m.test(result.stdout);
    emit(`${name} service: ${running ? 'running' : 'stopped'}`);
  } else if (action === 'stop' || action === 'uninstall') {
    if (loaded) launchctl('bootout', service);
    if (action === 'uninstall') fs.unlinkSync(file);
  }
}

function windowsQuote(arg) {
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&')}"`;
}

const psString = text => `'${text.replaceAll("'", "''")}'`;

export function scheduledTaskScript(action, options) {
  const { name, restart } = options.service ?? nodeService;
  const missing = `${name} is not installed.`;
  const stop = `if ($task -and $task.State -in @('Running', 'Queued')) { Stop-ScheduledTask -InputObject $task }`;
  const actions = {
    install: `${stop}
$start = New-ScheduledTaskAction -Execute ${psString(options.runtime)} -Argument ${psString(serviceArgs(options).map(windowsQuote).join(' '))}
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
$principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries${restart ? ' -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)' : ''}
Register-ScheduledTask -TaskName $name -TaskPath '\\' -Action $start -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $name -TaskPath '\\'`,
    start: `if (-not $task) { throw '${missing}' }
Start-ScheduledTask -InputObject $task`,
    status: `if ($task) { Write-Output "${name} service: $($task.State)" } else { Write-Output '${missing}' }`,
    stop: `if ($task) { ${stop} } else { Write-Output '${missing}' }`,
    uninstall: `if ($task) { ${stop}; Unregister-ScheduledTask -InputObject $task -Confirm:$false } else { Write-Output '${missing}' }`,
  };
  return `$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$name = "${name} $($identity.User.Value)"
$task = Get-ScheduledTask -ErrorAction Stop | Where-Object { $_.TaskPath -eq '\\' -and $_.TaskName -eq $name }
${actions[action]}
`;
}

function manageWindows(action, options, exec, emit) {
  const script = Buffer.from(scheduledTaskScript(action, options), 'utf16le').toString('base64');
  const powershell = options.systemRoot
    ? path.win32.join(options.systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe';
  const result = command(exec, powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', script]);
  if (result.stdout.trim()) emit(result.stdout.trim());
}

/**
 * @param {(file: string, args: string[], options: import('node:child_process').SpawnSyncOptionsWithStringEncoding) =>
 *   { status: number | null, stdout: string, stderr: string, signal?: string | null, error?: Error }} [exec]
 */
export function manageService(action, options, exec = spawnSync, emit = console.log) {
  const platformOptions = {
    xdgConfig: process.env.XDG_CONFIG_HOME,
    uid: process.getuid?.(),
    systemRoot: process.env.SystemRoot,
    ...options,
  };
  switch (options.platform) {
    case 'linux': return manageLinux(action, platformOptions, exec, emit);
    case 'darwin': return manageMac(action, platformOptions, exec, emit);
    case 'win32': return manageWindows(action, platformOptions, exec, emit);
    default: throw new Error(`Service management is unavailable on ${options.platform}.`);
  }
}
