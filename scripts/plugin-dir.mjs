import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function snapInstalled({ exists = fs.existsSync, run = spawnSync } = {}) {
  if (exists('/snap/bin/figma-linux-next')) return true;
  try {
    return run('snap', ['list', 'figma-linux-next'], { stdio: 'ignore' }).status === 0;
  } catch {
    return false;
  }
}

const hiddenUnderHome = (dir, home) => {
  const rel = path.relative(home, dir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return rel.split(path.sep).some(seg => seg.startsWith('.'));
};

const isPluginBuild = (dir, readFile) => {
  try { return JSON.parse(readFile(path.join(dir, 'manifest.json'), 'utf8')).id === 'fig-bridge-mcp'; } catch { return false; }
};

// The snap "home" interface only exposes non-hidden files in $HOME, so Figma cannot load code.js from ~/.fig-bridge.
export function choosePluginDir({ home, dest, override, snap, exists = fs.existsSync, readdir = fs.readdirSync, readFile = fs.readFileSync }) {
  const dir = path.resolve(override || (snap && hiddenUnderHome(path.join(dest, 'plugin'), home) ? path.join(home, 'fig-bridge-plugin') : path.join(dest, 'plugin')));
  if (snap && hiddenUnderHome(dir, home)) {
    throw new Error(`${dir} is inside a hidden folder. figma-linux-next is a snap, and the snap "home" interface cannot read hidden folders in your home, so Figma would fail with "Unable to load code". Choose a folder without a dot-prefixed part.`);
  }
  if (dir !== path.resolve(dest, 'plugin') && exists(dir)) {
    const entries = readdir(dir);
    if (entries.length && !isPluginBuild(dir, readFile)) {
      throw new Error(`${dir} is not empty and is not a fig-bridge plugin build; refusing to replace it. Choose an empty folder or a previous plugin build.`);
    }
  }
  return dir;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const dir = choosePluginDir({
      home: os.homedir(),
      dest: process.env.FIG_BRIDGE_HOME || path.join(os.homedir(), '.fig-bridge'),
      override: process.argv[2] || '',
      snap: process.platform === 'linux' && snapInstalled(),
    });
    console.log(dir);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
