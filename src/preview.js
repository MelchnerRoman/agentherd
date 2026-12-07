// "Open preview": run the team's current app (the agentherd branch) so the owner can try it before merging.
// A package.json dev/start script runs as a dev server; a plain index.html is served by the daemon itself.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const STATIC_ROOTS = ['dist', 'build', 'public', 'web', 'site', '.'];
const URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d+)[^\s'"]*/;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.wasm': 'application/wasm',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav',
};

export function detect(dir) {
  try {
    const scripts = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).scripts ?? {};
    const script = ['dev', 'start', 'preview'].find((s) => scripts[s]);
    if (script) return { kind: 'npm', script };
  } catch {}
  for (const r of STATIC_ROOTS) if (fs.existsSync(path.join(dir, r, 'index.html'))) return { kind: 'static', root: path.join(dir, r) };
  return null;
}

// a file under root for a /preview/... URL path, or null; never escapes root
export function staticFile(root, urlPath) {
  let rel;
  try { rel = decodeURIComponent(urlPath.replace(/^\/preview\/?/, '')); } catch { return null; }
  const file = path.resolve(root, rel || 'index.html');
  if (file !== root && !file.startsWith(root + path.sep)) return null;
  const f = fs.existsSync(file) && fs.statSync(file).isDirectory() ? path.join(file, 'index.html') : file;
  return fs.existsSync(f) && fs.statSync(f).isFile() ? { file: f, type: TYPES[path.extname(f).toLowerCase()] ?? 'application/octet-stream' } : null;
}

export function createPreview({ dir, onChange = () => {} }) {
  let info = { status: 'off' }; // off | starting | running | failed
  let child = null;
  const set = (v) => { info = v; onChange(); };

  function stop() {
    if (child) try { process.kill(-child.pid, 'SIGTERM'); } catch {}
    child = null;
    set({ status: 'off' });
  }

  function start() {
    if (info.status === 'starting' || info.status === 'running') return info;
    const how = detect(dir());
    if (!how) return set({ status: 'failed', note: 'nothing to preview yet: no dev/start script in package.json and no index.html' }), info;
    if (how.kind === 'static') return set({ status: 'running', url: '/preview/', root: how.root }), info;
    // ponytail: npm only; other stacks (python, cargo) add their command here when one needs a preview
    // the team's checkout must stay clean for merges: never rewrite the lockfile
    const lock = fs.existsSync(path.join(dir(), 'package-lock.json'));
    const install = fs.existsSync(path.join(dir(), 'node_modules')) ? '' : `${lock ? 'npm ci' : 'npm install --package-lock=false'} --no-audit --no-fund && `;
    child = spawn('sh', ['-c', `${install}npm run ${how.script}`], {
      cwd: dir(), detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, BROWSER: 'none', CI: '' },
    });
    set({ status: 'starting', note: `${install ? 'installing packages, then ' : ''}npm run ${how.script}` });
    let out = '';
    const read = (d) => {
      out = (out + d).slice(-4000);
      const m = info.status === 'starting' && URL_RE.exec(out.replace(/\x1b\[[0-9;]*m/g, ''));
      if (m) set({ status: 'running', url: m[0].replace('0.0.0.0', 'localhost') });
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    const me = child;
    child.on('exit', (code) => {
      if (child !== me) return;
      child = null;
      set({ status: 'failed', note: `npm run ${how.script} exited (${code}): ${out.trim().split('\n').slice(-3).join(' / ')}` });
    });
    return info;
  }

  return { start, stop, get: () => info };
}
