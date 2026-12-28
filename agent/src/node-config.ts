import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_HUB = 'ws://127.0.0.1:8700';
export const nodeAdapterNames = ['dsh', 'codex', 'claude-code', 'hermes', 'antigravity', 'doubao-work'] as const;
export type NodeAdapterName = typeof nodeAdapterNames[number];
export const nodeSettingsFile = 'node-settings.json';

interface NodeConfig {
  deviceId: string;
  token: string;
  deviceName: string;
  hub?: string;
}

export interface NodeOptions {
  hub?: string;
  code?: string;
  configDir?: string;
  pairOnly?: boolean;
}

export function nodeConfigDirectory(configDir?: string, env = process.env) {
  return path.resolve(configDir || env.AGENTHUB_NODE_CONFIG_DIR || path.join(os.homedir(), '.agenthub'));
}

export function readLocalSettings(directory: string, name: string): Record<string, unknown> {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8').replace(/^\uFEFF/, ''));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    throw new Error('Expected a configuration object');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error(`${name} could not be read as a configuration object`);
  }
}

export function saveLocalSettings(directory: string, name: string, settings: unknown) {
  const file = path.join(directory, name);
  const stage = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(stage, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, `${JSON.stringify(settings, null, 2)}\n`); }
    finally { fs.closeSync(fd); }
    fs.renameSync(stage, file);
  } finally {
    fs.rmSync(stage, { force: true });
  }
}

const knownAdapters = new Set<unknown>(nodeAdapterNames);
function isNodeAdapter(name: unknown): name is NodeAdapterName { return knownAdapters.has(name); }

export function adapterSelection(directory: string, env = process.env): {
  names: NodeAdapterName[]; source: 'environment' | 'file' | 'default'; invalid: boolean;
} {
  const configured = env.AGENTHUB_ADAPTERS?.trim();
  if (configured) {
    const names = [...new Set(configured.split(',').map(name => name.trim()).filter(Boolean))];
    return { names: names.filter(isNodeAdapter), source: 'environment',
      invalid: names.some(name => !isNodeAdapter(name)) };
  }
  let invalid = false;
  try {
    const settings = readLocalSettings(directory, nodeSettingsFile);
    if (settings.adapters !== undefined) {
      if (Array.isArray(settings.adapters)) {
        return { names: [...new Set(settings.adapters.filter(isNodeAdapter))], source: 'file',
          invalid: !settings.adapters.length || settings.adapters.some(name => !isNodeAdapter(name)) };
      }
      invalid = true;
    }
  } catch { invalid = true; }
  return { names: ['dsh', 'codex'], source: 'default', invalid };
}

type DshConfig = { protocol: 'apiproxy'; guiUrl: string }
  | { protocol?: undefined; guiUrl: string; bridgeUrl: string; token: string };

export function loadDshConfig(directory: string, env = process.env, warn = console.warn): DshConfig {
  let config: { protocol?: unknown; guiUrl?: unknown; bridgeUrl?: unknown } | undefined;
  try {
    config = JSON.parse(fs.readFileSync(path.join(directory, 'dsh.json'), 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warn('[node] DSH configuration unavailable');
  }
  if (config?.protocol === 'apiproxy') {
    return { protocol: 'apiproxy', guiUrl: typeof config.guiUrl === 'string' ? config.guiUrl : '' };
  }
  return {
    guiUrl: env.DSH_GUI_URL ?? (typeof config?.guiUrl === 'string' ? config.guiUrl : ''),
    bridgeUrl: env.AGENTHUB_DSH_BRIDGE ?? (typeof config?.bridgeUrl === 'string' ? config.bridgeUrl : ''),
    token: env.DSH_LAUNCH_TOKEN ?? '',
  };
}

export function normalizeHub(address: string): string {
  let url: URL;
  try { url = new URL(address); }
  catch { throw new Error('Invalid AgentHub Hub URL'); }
  if (url.protocol === 'http:') url.protocol = 'ws:';
  if (url.protocol === 'https:') url.protocol = 'wss:';
  if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid AgentHub Hub URL');
  }
  return url.href.replace(/\/$/, '');
}

function readConfig(file: string): NodeConfig {
  const text = fs.readFileSync(file, 'utf8');
  try { return JSON.parse(text); }
  catch { throw new Error('Cannot read pairing configuration: node.json contains invalid JSON.'); }
}

function checkBinding(config: NodeConfig, hub: string) {
  if (config.hub && normalizeHub(config.hub) !== hub) {
    throw new Error('Node credentials belong to a different Hub; use another AGENTHUB_NODE_CONFIG_DIR');
  }
}

function bindLegacyConfig(file: string, hub: string): NodeConfig {
  // An exclusive staging file serializes explicit pairing; ordinary runs see an atomic replacement.
  const stage = `${file}.pairing`;
  const fd = fs.openSync(stage, 'wx', 0o600);
  let replaced = false;
  try {
    let config: NodeConfig;
    try {
      config = readConfig(file);
      checkBinding(config, hub);
      if (config.hub) return config;
      config = { ...config, hub };
      fs.writeFileSync(fd, JSON.stringify(config, null, 2));
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(stage, file);
    replaced = true;
    return config;
  } finally {
    if (!replaced) fs.rmSync(stage, { force: true });
  }
}

export async function loadNode(options: NodeOptions, adapters: string[]) {
  const directory = nodeConfigDirectory(options.configDir);
  const file = path.join(directory, 'node.json');
  const existing = fs.existsSync(file) ? readConfig(file) : undefined;
  const hub = normalizeHub(options.hub ?? process.env.AGENTHUB_HUB ?? existing?.hub ?? DEFAULT_HUB);
  if (existing !== undefined) {
    checkBinding(existing, hub);
    const config = options.pairOnly && options.hub !== undefined && !existing.hub ? bindLegacyConfig(file, hub) : existing;
    return { config, hub, directory, paired: false };
  }
  if (!options.code) throw new Error('Node is not paired. Use `agenthub.mjs pair HUB CODE` or `npm run dev:agent -- CODE`.');
  const res = await fetch(`${hub.replace(/^ws/, 'http')}/api/pair/exchange`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: options.code, name: os.hostname(), platform: os.platform(), adapters }),
  });
  if (!res.ok) throw new Error(`Pairing failed (HTTP ${res.status}); check that the code is valid and unused.`);
  const result = await res.json().catch(() => { throw new Error('Hub sent an unreadable pairing response.'); });
  const config: NodeConfig = { deviceId: result.deviceId, token: result.token, deviceName: os.hostname(), hub };
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(config, null, 2), { flag: 'wx', mode: 0o600 });
  return { config, hub, directory, paired: true };
}
