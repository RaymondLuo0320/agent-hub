import fs from 'node:fs';
import path from 'node:path';

/** Resolve an executable directly. Windows npm .cmd wrappers require a shell. */
export function codexCommand(args: string[], platform = process.platform, searchPath = process.env.PATH ?? '') {
  if (platform !== 'win32') return { cmd: 'codex', args };
  for (const item of searchPath.split(';')) {
    const dir = item.replace(/^"|"$/g, '');
    if (!path.win32.isAbsolute(dir)) continue;
    const exe = path.join(dir, 'codex.exe');
    if (fs.statSync(exe, { throwIfNoEntry: false })?.isFile()) return { cmd: exe, args };
    const entry = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (fs.statSync(entry, { throwIfNoEntry: false })?.isFile()) return { cmd: process.execPath, args: [entry, ...args] };
  }
  throw new Error('缺少 Codex 官方 npm 入口或 codex.exe');
}

export function codexCliAvailable() {
  if (process.platform === 'win32') {
    try { codexCommand([]); return true; } catch { return false; }
  }
  return (process.env.PATH ?? '').split(path.delimiter).some(dir => {
    if (!path.isAbsolute(dir)) return false;
    try {
      const file = path.join(dir, 'codex');
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch { return false; }
  });
}
