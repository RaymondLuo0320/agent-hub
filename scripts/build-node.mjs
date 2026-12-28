import fs from 'node:fs';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const publishDelays = [25, 50, 100, 200, 400, 800];
const retryableWindowsRenameErrors = new Set(['EPERM', 'EBUSY', 'EACCES']);

function requireAbsentOutput(dest) {
  if (fs.lstatSync(dest, { throwIfNoEntry: false })) {
    throw new Error(`Output already exists: ${dest}. Use a different --out directory.`);
  }
}

/**
 * @param {string} staging
 * @param {string} dest
 * @param {{ platform?: NodeJS.Platform, rename?: (from: string, to: string) => void, wait?: (delay: number) => Promise<void> }} [options]
 */
export async function publishPackage(staging, dest, {
  platform = process.platform, rename = fs.renameSync, wait = setTimeout,
} = {}) {
  for (let attempt = 0; ; attempt++) {
    requireAbsentOutput(dest);
    try {
      rename(staging, dest);
      return;
    } catch (error) {
      const delay = publishDelays[attempt];
      if (platform !== 'win32' || !retryableWindowsRenameErrors.has(error?.code) || delay === undefined) throw error;
      await wait(delay);
    }
  }
}

function runtimeSpec(values) {
  const native = `${process.platform}-${process.arch}`;
  const target = values.target ?? native;
  if (!/^(linux|darwin|win32)-(x64|arm64)$/.test(target)) throw new Error(`Unsupported target: ${target}`);
  if (target !== native && !values.runtime) throw new Error('Cross-platform builds require --runtime for the target.');
  const runtime = path.resolve(values.runtime ?? process.execPath);
  const license = values.license ?? [
    path.join(path.dirname(runtime), 'LICENSE'),
    path.join(path.dirname(runtime), '..', 'LICENSE'),
  ].find(file => fs.existsSync(file));
  if (!license) throw new Error('Node runtime LICENSE not found. Supply --license FILE from its official distribution.');
  return { target, runtime, license };
}

async function build() {
  const { values } = parseArgs({
    options: { target: { type: 'string' }, runtime: { type: 'string' }, license: { type: 'string' },
      lite: { type: 'boolean' }, out: { type: 'string' }, help: { type: 'boolean' } },
  });
  if (values.help) {
    console.log(`npm run build:node -- [--target OS-ARCH] [--runtime FILE] [--license FILE] [--out DIR]
npm run build:node -- --lite [--out DIR]`);
    return;
  }
  if (values.lite && [values.target, values.runtime, values.license].some(value => value !== undefined)) {
    throw new Error('--lite does not use --target, --runtime, or --license.');
  }
  const bundle = values.lite ? undefined : runtimeSpec(values);
  const requestedOut = path.resolve(values.out ?? path.join(root, 'dist'));
  fs.mkdirSync(requestedOut, { recursive: true });
  const out = fs.realpathSync(requestedOut);
  const dest = path.join(out, `agenthub-node-${bundle?.target ?? 'lite'}`);
  requireAbsentOutput(dest);
  const staging = fs.mkdtempSync(path.join(out, '.agenthub-node-'));
  try {
    const copy = (from, to = from) => {
      fs.mkdirSync(path.dirname(path.join(staging, to)), { recursive: true });
      fs.cpSync(path.join(root, from), path.join(staging, to), { recursive: true });
    };
    if (bundle) {
      const windows = bundle.target.startsWith('win32-');
      const exe = path.join(staging, windows ? 'node.exe' : 'node');
      fs.copyFileSync(bundle.runtime, exe);
      if (!windows) fs.chmodSync(exe, 0o755);
      fs.copyFileSync(bundle.license, path.join(staging, 'LICENSE-node'));
    }
    fs.mkdirSync(path.join(staging, 'agent', 'src'), { recursive: true });
    for (const file of fs.readdirSync(path.join(root, 'agent', 'src'), { withFileTypes: true })) {
      if (file.isFile() && file.name.endsWith('.ts')) copy(`agent/src/${file.name}`);
    }
    for (const file of ['shared/types.ts', 'shared/feishu-export.ts']) copy(file);
    copy('agent/src/peer-turn.mjs');
    copy('agent/src/peer-answer.mjs');
    copy('agent/src/doubao-work-windows.cs');
    // Build once on Windows so portable clients need not compile executables
    // in their configuration directory. Cross-builds keep the source fallback.
    if (process.platform === 'win32' && (!bundle || bundle.target.startsWith('win32-'))) {
      const { prepareDoubaoDesktop } = await import('../agent/src/doubao-work-writer.ts');
      try {
        const helper = await prepareDoubaoDesktop(path.join(staging, 'agent'));
        fs.renameSync(helper, path.join(staging, 'agent', 'bin', 'doubao-work.exe'));
      } catch {
        console.warn('Doubao Work helper not bundled. The device can compile it on first use.');
      }
    }
    copy('scripts/check-hermes-live.mjs');
    const ws = 'node_modules/ws';
    const wsFiles = ['package.json', 'index.js', 'wrapper.mjs', 'browser.js', 'lib', 'LICENSE'];
    for (const file of wsFiles) copy(`${ws}/${file}`);
    for (const file of ['package.json', 'dist/index.js', 'LICENSE', 'THIRD-PARTY-NOTICES.txt']) {
      copy(`node_modules/@hpcc-js/wasm-zstd/${file}`);
    }
    for (const file of ['agenthub.mjs', 'service.mjs', 'setup.mjs', 'README.md']) copy(`agent/package/${file}`, file);
    for (const file of ['package.json', 'index.js', 'cordis.patch.yml', 'icon.svg', 'docs/DETAIL.md',
      'locale/en.json', 'locale/zh.json']) {
      copy(`integration/dsh-connector/${file}`, `dsh-connector/${file}`);
    }
    for (const file of ['bridge.mjs', 'sidecar.json', 'README.md']) {
      copy(`integration/antigravity-sidecar/${file}`, `antigravity-sidecar/${file}`);
    }
    const manifest = { private: true, type: 'module', ...(values.lite ? { agenthubLite: true } : {}) };
    fs.writeFileSync(path.join(staging, 'package.json'), JSON.stringify(manifest) + '\n');
    await publishPackage(staging, dest);
    console.log(dest);
  } catch (error) {
    try {
      if (fs.existsSync(staging) && path.dirname(fs.realpathSync(staging)) === out) {
        fs.rmSync(staging, { force: true, recursive: true, maxRetries: process.platform === 'win32' ? 5 : 0 });
      }
    } catch (cleanupError) {
      console.error(`Could not clean up the staging directory: ${cleanupError.message}`);
    }
    throw error;
  }
}

if (import.meta.main) {
  try {
    await build();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
