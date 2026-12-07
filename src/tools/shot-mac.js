#!/usr/bin/env node
// Launch a macOS app, screenshot only its own window, quit it.
// usage: node shot-mac.js <out.png> [--wait <seconds>] -- <path/To.app | command that opens a window> [args...]
// An .app bundle goes through `open`: sandboxed apps are killed when their binary is started directly.
// Needs Screen Recording permission for the terminal that started agentHerd, else the picture is empty.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LIST = fileURLToPath(new URL('./windows.swift', import.meta.url));
const TIMEOUT = 45_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function parseArgs(argv) {
  const sep = argv.indexOf('--');
  const head = sep < 0 ? argv : argv.slice(0, sep);
  const cmd = sep < 0 ? [] : argv.slice(sep + 1);
  const out = head.find((a) => a.endsWith('.png'));
  const w = head.indexOf('--wait');
  const wait = w >= 0 ? Number(head[w + 1]) : 2;
  if (!out || !cmd.length || !(wait >= 0)) return { error: 'usage: node shot-mac.js <out.png> [--wait <seconds>] -- <command> [args...]' };
  return { out, wait, cmd };
}

// the launched process and everything it started (an app bundle's binary, a python GUI, …)
function family(root) {
  const kids = new Map();
  for (const line of execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!kids.has(ppid)) kids.set(ppid, []);
    kids.get(ppid).push(pid);
  }
  const all = new Set([root]);
  for (const p of all) for (const k of kids.get(p) ?? []) all.add(k);
  return all;
}

// processes running from inside an .app bundle
function bundlePids(app) {
  const dir = fs.realpathSync(app) + '/Contents/';
  const pids = new Set();
  for (const line of execFileSync('ps', ['-A', '-o', 'pid=,comm='], { encoding: 'utf8' }).trim().split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(.*)$/);
    if (m && m[2].startsWith(dir)) pids.add(Number(m[1]));
  }
  return pids;
}

// the largest window owned by the app; menus and tooltips are small
function findWindow(pids) {
  let best = null;
  for (const line of execFileSync('swift', [LIST], { encoding: 'utf8' }).trim().split('\n')) {
    const [id, pid, size] = line.split(' ');
    const [w, h] = size.split('x').map(Number);
    if (pids.has(Number(pid)) && w * h > (best?.area ?? 2500)) best = { id, area: w * h };
  }
  return best?.id;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.error) { console.error(a.error); process.exit(2); }
  if (process.platform !== 'darwin') { console.error('shot-mac.js only runs on macOS'); process.exit(2); }
  fs.mkdirSync(path.dirname(path.resolve(a.out)), { recursive: true });
  const bundle = /\.app\/?$/.test(a.cmd[0]);
  const argv = bundle ? ['open', '-n', '-W', a.cmd[0], ...(a.cmd.length > 1 ? ['--args', ...a.cmd.slice(1)] : [])] : a.cmd;
  const app = spawn(argv[0], argv.slice(1), { detached: true, stdio: 'ignore' });
  let exited = false;
  app.on('exit', () => { exited = true; });
  app.on('error', (e) => { console.error(`could not start ${a.cmd[0]}: ${e.message}`); process.exit(1); });
  const pids = () => (bundle ? bundlePids(a.cmd[0]) : family(app.pid));
  const quit = () => {
    if (bundle) for (const p of bundlePids(a.cmd[0])) try { process.kill(p, 'SIGTERM'); } catch {}
    try { process.kill(-app.pid, 'SIGTERM'); } catch {}
  };
  try {
    const end = Date.now() + TIMEOUT;
    let id;
    while (!id && Date.now() < end) {
      await sleep(1000);
      if (exited) throw new Error('the app exited before it showed a window');
      id = findWindow(pids());
    }
    if (!id) throw new Error(`no window appeared within ${TIMEOUT / 1000}s`);
    await sleep(a.wait * 1000); // let it finish drawing
    execFileSync('screencapture', ['-x', '-o', `-l${id}`, a.out]);
    console.log(`saved ${a.out} (window ${id})`);
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  } finally {
    quit();
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
