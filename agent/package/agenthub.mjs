import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { manageService } from './service.mjs';

const usage = `Usage: node agenthub.mjs <command> [--config-dir DIR]
  configure [--adapters LIST] [--doubao-cli EXE|off] [--dsh-bridge URL | --dsh-apiproxy URL] [--enable-feishu-exports] [--install-antigravity-sidecar | --uninstall-antigravity-sidecar]
  peer-init --as PEER [--owner OWNER] --agent claude-code|codex --cwd DIR [--pages] [--session ID | --per-case] [--model ID] [--project NAME] [--service NAME] [--address HOST:PORT ...] [--description TEXT] [--environment NAME] [--role ROLE] [--alias NAME] [--context TEXT]
  doctor [--all]
  codex-writer NATIVE_THREAD_ID     (one local writer check, no messages)
  pair HUB CODE | run [--hub HUB] | install | start | status | stop | uninstall`;
const [, , command = 'help', ...args] = process.argv;

try {
  if (['help', '--help', '-h'].includes(command)) {
    console.log(usage);
  } else {
    const options = {};
    // A service passes the absolute config dir captured during installation.
    const i = args.indexOf('--config-dir');
    if (i !== -1) {
      if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error(usage);
      [, options.configDir] = args.splice(i, 2);
    }
    if (command === 'codex-writer' && args.length === 1) {
      const { codexWriterStatus } = await import('./agent/src/codex-writer-status.ts');
      console.log(JSON.stringify({ writer: codexWriterStatus(args[0]) }));
    } else if (command === 'peer-init' || command === 'configure' ||
      (command === 'doctor' && (!args.length || (args.length === 1 && args[0] === '--all')))) {
      const { configure, doctor, initPeer, nodeConfigDirectory } = await import('./setup.mjs');
      const directory = nodeConfigDirectory(options.configDir);
      if (command === 'configure') configure(directory, args);
      else if (command === 'peer-init') console.log(JSON.stringify(await initPeer(directory, args)));
      else console.log(JSON.stringify(await doctor(directory, args.includes('--all')), null, 2));
    } else if (command === 'pair' && args.length === 2) {
      [options.hub, options.code] = args;
      options.pairOnly = true;
    } else if (command === 'run' && args.length === 2 && args[0] === '--hub') {
      options.hub = args[1];
    } else if (command === 'run' && args.length === 0) {
      // The paired Hub is used unless overridden.
    } else if (['install', 'start', 'status', 'stop', 'uninstall'].includes(command) && !args.length) {
      const root = path.dirname(fileURLToPath(import.meta.url));
      const home = os.homedir();
      const file = path.join(root, 'package.json');
      const lite = fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).agenthubLite === true;
      manageService(command, {
        platform: process.platform,
        home,
        configDir: path.resolve(options.configDir || process.env.AGENTHUB_NODE_CONFIG_DIR || path.join(home, '.agenthub')),
        runtime: lite ? process.execPath : path.join(root, process.platform === 'win32' ? 'node.exe' : 'node'),
        launcher: fileURLToPath(import.meta.url),
      });
    } else {
      throw new Error(usage);
    }
    if (command === 'pair' || command === 'run') {
      const { main } = await import('./agent/src/index.ts');
      await main(options);
    }
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
