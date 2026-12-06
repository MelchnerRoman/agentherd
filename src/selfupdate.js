// Long-running processes (team daemons, the home page) restart themselves on agentHerd's new code,
// so an update reaches every project without a manual stop/start.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC = path.dirname(fileURLToPath(import.meta.url));
const SETTLE_MS = 10_000; // an edit in progress touches files for a while; wait until it has settled
const RUN_ON_IMPORT = ['daemon.js', 'hub.js'];

// newest change among agentHerd's own source files
export function codeStamp(dir = SRC) {
  let max = 0;
  for (const f of fs.readdirSync(dir)) if (f.endsWith('.js')) max = Math.max(max, fs.statSync(path.join(dir, f)).mtimeMs);
  return max;
}

// null if the code loads, else the error: a half-finished edit must not take a running team down
export function codeLoads(dir = SRC) {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js'));
  const imports = files.filter((f) => !RUN_ON_IMPORT.includes(f))
    .map((f) => `await import(${JSON.stringify(pathToFileURL(path.join(dir, f)).href)});`).join('');
  try {
    for (const f of files.filter((f) => RUN_ON_IMPORT.includes(f))) execFileSync(process.execPath, ['--check', path.join(dir, f)], { stdio: ['ignore', 'ignore', 'pipe'] });
    execFileSync(process.execPath, ['--input-type=module', '-e', imports], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 15_000 });
    return null;
  } catch (e) {
    return (e.stderr?.toString() || e.message).trim().split('\n').filter(Boolean).slice(0, 4).join(' ').slice(0, 300);
  }
}

// Returns a check to call every few seconds. Once new code has settled and loads, hold(true) asks the
// caller to start no new work; restart() runs when canRestart() says nothing is in flight.
export function watchCode({ canRestart = () => true, hold = () => {}, restart, log = () => {}, now = Date.now, stamp = codeStamp, loads = codeLoads }) {
  const started = stamp();
  let seen = started, changedAt = 0, failed = null, ready = false;
  return () => {
    const s = stamp();
    if (s !== seen) { seen = s; changedAt = now(); ready = false; return; }
    if (s === started || s === failed || now() - changedAt < SETTLE_MS) return;
    if (!ready) {
      const err = loads();
      if (err) {
        failed = s;
        hold(false);
        log(`agentHerd's code changed but does not load, so this keeps running the old code: ${err}`);
        return;
      }
      ready = true;
      hold(true);
    }
    if (canRestart()) restart();
  };
}
