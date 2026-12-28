import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { peerAddress } from './shared/types.ts';
import { adapterSelection, loadDshConfig, nodeAdapterNames, nodeSettingsFile, readLocalSettings, saveLocalSettings as save } from './agent/src/node-config.ts';
import { dshSessionsRoot } from './agent/src/dsh-file.ts';
import { DshHttpClient, guiOrigin } from './agent/src/dsh-http.ts';
import { codexSessionsRoot } from './agent/src/codex-adapter.ts';
import { codexCliAvailable } from './agent/src/codex-cli.ts';
import { codexDesktopPipePath } from './agent/src/codex-desktop.ts';
import { claudeProjectsRoot } from './agent/src/claude-adapter.ts';
import { claudeCliAvailable } from './agent/src/claude-writers.ts';
import { hermesStateFile } from './agent/src/hermes-adapter.ts';
import { hermesCliAvailable } from './agent/src/hermes-writers.ts';
import { antigravityAppHome, antigravityBrainRoot, antigravityIdeHome, antigravitySummariesDb } from './agent/src/antigravity-adapter.ts';
import { antigravitySidecarConfigPath } from './agent/src/antigravity-bridge.ts';
import { doubaoWorkRoot } from './agent/src/doubao-work-adapter.ts';
import { doubaoDesktopStatus } from './agent/src/doubao-work-writer.ts';
import { configureDoubaoCli } from './agent/src/doubao-work-cli.ts';
import { feishuExportRoot, realFeishuDirectory } from './agent/src/feishu-export.ts';

export { nodeConfigDirectory } from './agent/src/node-config.ts';

export async function initPeer(directory, args) {
  const fields = ['as', 'owner', 'agent', 'cwd', 'model', 'context', 'project', 'service', 'description', 'environment', 'role', 'alias', 'session'];
  const { values } = parseArgs({ args, options: {
    ...Object.fromEntries(fields.map(name => [name, { type: 'string' }])),
    address: { type: 'string', multiple: true },
    pages: { type: 'boolean' }, 'per-case': { type: 'boolean' },
  } });
  const { as, owner, agent, cwd, model, context, session, 'per-case': perCase, address: addresses, ...profile } = values;
  if (!as || !cwd || !agent) throw new Error('Usage: peer-init --as PEER [--owner OWNER] --agent claude-code|codex --cwd DIR');
  const address = peerAddress(as, owner);
  const { peerId } = address;
  const file = 'peers.json';
  const settings = readLocalSettings(directory, file);
  const samePeer = p => peerAddress(p.peerId, p.ownerId).peerId === peerId;
  const previous = settings.peers?.find(samePeer);
  if (previous) {
    const updated = { ...previous, ...profile, ...(addresses && { addresses }) };
    if (JSON.stringify(previous) === JSON.stringify(updated)) return { status: 'existing', peer: previous };
    save(directory, file, { ...settings, peers: settings.peers.map(p => p === previous ? updated : p) });
    return { status: 'updated', peer: updated };
  }
  const project = path.resolve(cwd);
  let id = session;
  if (!id && perCase) id = `case:${randomUUID()}`;
  if (!id) {
    const { initPeerSession } = await import('./agent/src/peer-turn.mjs');
    ({ id } = await initPeerSession({ from: peerId, agent, cwd: project, model }, context));
  }
  const peer = { ...address, agent, session: id, cwd: project, model, addresses, ...profile,
    ...(perCase && !session && { perCase: true, context }) };
  // Another initialization may have finished while the CLI was running.
  const latest = readLocalSettings(directory, file);
  const existing = latest.peers?.find(samePeer);
  if (existing) return { status: 'existing', peer: existing };
  fs.mkdirSync(directory, { recursive: true });
  save(directory, file, { ...latest, peers: [...(latest.peers ?? []), peer] });
  return { status: 'created', peer };
}

export function configure(directory, args) {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        adapters: { type: 'string' },
        'doubao-cli': { type: 'string' },
        'dsh-bridge': { type: 'string' },
        'dsh-apiproxy': { type: 'string' },
        'enable-feishu-exports': { type: 'boolean' },
        'install-antigravity-sidecar': { type: 'boolean' },
        'uninstall-antigravity-sidecar': { type: 'boolean' },
      },
    }));
  } catch { throw new Error('Invalid configure options. Run agenthub.mjs help for usage.'); }

  const {
    adapters,
    'doubao-cli': doubaoCli,
    'dsh-bridge': bridge,
    'dsh-apiproxy': proxy,
    'enable-feishu-exports': exports,
    'install-antigravity-sidecar': installAgSidecar,
    'uninstall-antigravity-sidecar': uninstallAgSidecar,
  } = values;
  if (adapters === undefined && doubaoCli === undefined && bridge === undefined && proxy === undefined && !exports && !installAgSidecar && !uninstallAgSidecar) {
    throw new Error('Specify at least one setting to configure. Run agenthub.mjs help for usage.');
  }
  if (bridge !== undefined && proxy !== undefined) throw new Error('Select one DSH connection mode.');
  if (installAgSidecar && uninstallAgSidecar) throw new Error('Choose either install or uninstall for Antigravity Sidecar.');

  let settings, dsh;
  if (adapters !== undefined) {
    const names = [...new Set(adapters.split(',').map(name => name.trim()))];
    if (names.some(name => !nodeAdapterNames.includes(name))) {
      throw new Error(`Specify a comma-separated subset of: ${nodeAdapterNames.join(', ')}.`);
    }
    settings = { ...readLocalSettings(directory, nodeSettingsFile), adapters: names };
  }
  if (doubaoCli !== undefined) {
    settings ??= readLocalSettings(directory, nodeSettingsFile);
    if (doubaoCli === 'off') delete settings.doubaoCli;
    else settings.doubaoCli = configureDoubaoCli(path.resolve(doubaoCli));
  }
  if (bridge !== undefined || proxy !== undefined) {
    dsh = readLocalSettings(directory, 'dsh.json');
    try {
      if (bridge !== undefined) {
        new DshHttpClient('', '', bridge);
        dsh.bridgeUrl = new URL(bridge).origin;
        delete dsh.protocol;
      } else {
        dsh.protocol = 'apiproxy';
        dsh.guiUrl = guiOrigin(proxy);
      }
    } catch { throw new Error('Invalid DSH loopback URL for the selected mode.'); }
  }
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (exports) {
      const folder = path.join(directory, 'feishu-exports');
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      if (!fs.lstatSync(folder).isDirectory()) throw new Error('Not an export directory');
    }
    if (dsh) save(directory, 'dsh.json', dsh);
    if (settings) save(directory, nodeSettingsFile, settings);
    if (installAgSidecar) {
      const targetConfig = antigravitySidecarConfigPath();
      const targetDir = path.dirname(targetConfig);
      const sourceDir = path.join(import.meta.dirname, 'antigravity-sidecar');
      const sourceBridge = path.join(sourceDir, 'bridge.mjs');
      if (!fs.existsSync(sourceBridge)) throw new Error('Antigravity Sidecar bridge.mjs not found in package');
      const manifest = JSON.parse(fs.readFileSync(path.join(sourceDir, 'sidecar.json'), 'utf8'));
      manifest.command = process.execPath;
      fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
      fs.copyFileSync(sourceBridge, path.join(targetDir, 'bridge.mjs'));
      fs.writeFileSync(targetConfig, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    }
    if (uninstallAgSidecar) {
      const targetConfig = antigravitySidecarConfigPath();
      fs.rmSync(targetConfig, { force: true });
      fs.rmSync(path.join(path.dirname(targetConfig), 'bridge.mjs'), { force: true });
    }
  } catch (err) { throw new Error(err instanceof Error && err.message.includes('Antigravity') ? err.message : 'Could not save local settings. Check the configuration directory and its permissions.'); }
  console.log('AgentHub Node settings saved. Run doctor to check local discovery.');
}

function present(file, directory = false) {
  try {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    return Boolean(directory ? stat?.isDirectory() : stat?.isFile());
  } catch { return false; }
}

function dshMode(config) {
  try {
    if (config.protocol === 'apiproxy') {
      guiOrigin(config.guiUrl);
      return 'apiproxy';
    }
    if (config.bridgeUrl || (config.guiUrl && config.token.trim())) {
      new DshHttpClient(config.guiUrl, config.token, config.bridgeUrl);
      return config.bridgeUrl ? 'bridge' : 'launch-token';
    }
  } catch { return 'invalid'; }
  return 'read-only';
}

async function exportStatus(directory) {
  const override = process.env.AGENTHUB_FEISHU_EXPORT_DIR;
  const root = await feishuExportRoot(directory, override);
  if (!root) return override === undefined ? 'disabled' : 'invalid';
  try { await realFeishuDirectory(root); return 'present'; }
  catch { return 'unavailable'; }
}

export async function doctor(directory, all = false) {
  const adapters = adapterSelection(directory);
  const agents = {};
  for (const name of all ? nodeAdapterNames : adapters.names) {
    if (name === 'dsh') {
      let configFileInvalid = false;
      const config = loadDshConfig(directory, process.env, () => { configFileInvalid = true; });
      agents.dsh = { sessionsPresent: present(dshSessionsRoot(), true), mode: dshMode(config), configFileInvalid };
    }
    else if (name === 'codex') agents.codex = {
      sessionsPresent: present(codexSessionsRoot(), true),
      cliFound: codexCliAvailable(),
      desktopConnectionDiscovered: Boolean(codexDesktopPipePath()),
    };
    else if (name === 'claude-code') agents[name] = {
      projectsPresent: present(claudeProjectsRoot(), true), cliFound: claudeCliAvailable(),
    };
    else if (name === 'hermes') {
      const stateFilePresent = present(hermesStateFile());
      const cliFound = hermesCliAvailable();
      agents.hermes = { stateFilePresent, cliFound, mode: stateFilePresent && cliFound ? 'existing-cli-feishu-text' : 'read-only' };
    }
    else if (name === 'doubao-work') {
      const cli = readLocalSettings(directory, nodeSettingsFile).doubaoCli;
      if (cli) {
        let accountMatches = false;
        try { accountMatches = configureDoubaoCli(cli.executable).account === cli.account; } catch { /* Report below. */ }
        agents[name] = { mode: 'cli', cliFound: fs.existsSync(cli.executable), accountMatches };
      } else agents[name] = { mode: 'desktop', sessionsPresent: present(doubaoWorkRoot(), true), ...await doubaoDesktopStatus() };
    }
    else if (name === 'antigravity') {
      const appHistoryPresent = present(antigravitySummariesDb(antigravityAppHome())) || present(antigravityBrainRoot(antigravityAppHome()), true);
      const ideHistoryPresent = present(antigravityBrainRoot(antigravityIdeHome()), true);
      const sidecarConfigured = present(antigravitySidecarConfigPath());
      agents.antigravity = {
        appHistoryPresent,
        ideHistoryPresent,
        sidecarConfigured,
        mode: sidecarConfigured ? 'sidecar-bridge-configured' : 'read-only',
      };
    }
  }
  return {
    platform: process.platform,
    architecture: process.arch,
    pairingFilePresent: present(path.join(directory, 'node.json')),
    adapters,
    agents,
    feishuExports: await exportStatus(directory),
  };
}
