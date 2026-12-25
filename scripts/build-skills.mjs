import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { build } from 'vite';
import { publishPackage } from './build-node.mjs';

const root = path.resolve(import.meta.dirname, '..');
const { values } = parseArgs({ options: { out: { type: 'string' } } });
const dest = path.resolve(values.out ?? path.join(root, 'dist', 'skills'));
fs.mkdirSync(path.dirname(dest), { recursive: true });
const parent = fs.realpathSync(path.dirname(dest));
const stage = fs.mkdtempSync(path.join(parent, '.skills-'));
const copy = (file, target) => fs.cpSync(path.join(root, file), path.join(stage, target));

try {
  const setup = path.join(stage, 'agenthub-setup');
  copy('skills/agenthub-setup/SKILL.md', 'agenthub-setup/SKILL.md');
  copy('skills/agenthub-setup/INSTALL.md', 'agenthub-setup/INSTALL.md');
  copy('docs/FEISHU-SHARED.md', 'agenthub-setup/FEISHU-SHARED.md');
  copy('docs/FEISHU.md', 'agenthub-setup/FEISHU.md');
  execFileSync(process.execPath, ['scripts/build-node.mjs', '--lite', '--out', setup], { cwd: root });
  const hub = path.join(setup, 'hub');
  for (const file of ['shared/types.ts', 'shared/feishu-export.ts']) copy(file, `agenthub-setup/hub/${file}`);
  for (const file of fs.readdirSync(path.join(root, 'server/src'))) {
    if (!/\.(ts|mjs)$/.test(file) || file === 'feishu-defaults.ts') continue;
    copy(`server/src/${file}`, `agenthub-setup/hub/server/src/${file}`);
  }
  fs.writeFileSync(path.join(hub, 'server/src/feishu-defaults.ts'), "export const defaultCliApp = '';\n");
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  const { name, version, dependencies } = lock.packages[''];
  lock.packages[''] = { name, version, dependencies };
  for (const [key, pkg] of Object.entries(lock.packages)) if (pkg.dev) delete lock.packages[key];
  const manifest = { name, version, dependencies, private: true, type: 'module', scripts: { start: 'node server/src/index.ts' } };
  fs.writeFileSync(path.join(hub, 'package.json'), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(hub, 'package-lock.json'), JSON.stringify(lock, null, 2));
  await build({ root: path.join(root, 'web'), envDir: false, build: { outDir: path.join(hub, 'web/dist'), emptyOutDir: false } });
  await publishPackage(stage, dest);
  console.log(dest);
} finally {
  if (fs.existsSync(stage) && path.dirname(fs.realpathSync(stage)) === parent) {
    fs.rmSync(stage, { recursive: true, force: true, maxRetries: 5 });
  }
}
