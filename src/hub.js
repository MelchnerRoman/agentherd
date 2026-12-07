// The home page: every project agentHerd has run in, with start/stop/open.
// One small always-on server; the teams themselves stay one daemon per folder.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadState, createState, counts } from './store.js';
import { keyStatus, saveKeys } from './keys.js';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { watchCode } from './selfupdate.js';
import { readDaemon, ensureDaemon, stopOtherTeams, api, HUB_PORT } from './client.js';
import { listProjects, registerProject, forgetProject } from './projects.js';
import { mergeStatus, mergeIntoOwnerBranch } from './git.js';

// git takes 0.1-0.3 s per project (more while agents use it) and blocks the server: reuse it for a while
const MERGE_TTL = 30_000;
const mergeCache = new Map();
function cachedMerge(folder) {
  const hit = mergeCache.get(folder);
  if (hit && Date.now() - hit.t < MERGE_TTL) return hit.v;
  let v = null;
  try { v = mergeStatus(folder); } catch {}
  mergeCache.set(folder, { t: Date.now(), v });
  return v;
}

function describe({ folder, lastUsed }) {
  const exists = fs.existsSync(folder);
  let state = null;
  try { state = exists ? loadState(folder) : null; } catch {}
  const d = exists ? readDaemon(folder) : null;
  const merge = state ? cachedMerge(folder) : null;
  const status = !state ? 'new' : !d ? 'stopped' : state.goalReached ? 'goal reached' : state.status;
  return {
    folder, name: path.basename(folder), lastUsed, exists, status, port: d?.port ?? null,
    goal: state?.goal ?? '', definitionOfDone: state?.definitionOfDone ?? '', question: state?.question?.text ?? '', phase: state?.phase ?? 'build',
    dodChanged: !!state?.dodChanged,
    counts: state ? counts(state) : null,
    tokens: state ? Object.values(state.usage ?? {}).reduce((a, b) => a + b, 0) : 0,
    merge,
  };
}

const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
const readJson = (req) => new Promise((resolve, reject) => {
  let b = '';
  req.on('data', (c) => { b += c; if (b.length > 64 * 1024) req.destroy(); });
  req.on('end', () => { try { const v = JSON.parse(b || '{}'); if (!v || typeof v !== 'object' || Array.isArray(v)) throw 0; resolve(v); } catch { reject(new Error('bad json')); } });
});

// a folder the owner typed or picked: absolute, an existing directory, and not the home folder or /
function checkFolder(folder) {
  if (typeof folder !== 'string' || !path.isAbsolute(folder)) return 'folder must be an absolute path';
  const f = path.resolve(folder);
  if (f === path.parse(f).root || f === os.homedir()) return 'pick a project folder, not your home folder or /';
  if (!fs.existsSync(f) || !fs.statSync(f).isDirectory()) return `${f} is not a folder`;
  return null;
}

export function createHub() {
  const server = http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    try {
      const port = server.address().port;
      if (![`localhost:${port}`, `127.0.0.1:${port}`].includes(req.headers.host)) return send(res, 403, { error: 'forbidden host' });
      if (req.method === 'POST' && (req.headers['content-type'] ?? '').split(';')[0].trim() !== 'application/json') return send(res, 415, { error: 'expected application/json' });
      if (req.method === 'GET' && pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(fs.readFileSync(new URL('../web/hub.html', import.meta.url)));
      }
      if (req.method === 'GET' && pathname === '/api/projects') return send(res, 200, listProjects().map(describe));
      if (req.method === 'GET' && pathname === '/api/keys') return send(res, 200, keyStatus());
      if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
      let body;
      try { body = await readJson(req); } catch (e) { return send(res, 400, { error: e.message }); }
      if (pathname === '/api/keys') {
        const err = saveKeys(body.keys);
        return err ? send(res, 400, { error: err }) : send(res, 200, keyStatus());
      }
      const bad = checkFolder(body.folder);
      if (bad) return send(res, 400, { error: bad });
      const folder = path.resolve(body.folder);
      if (pathname === '/api/start') {
        if (!loadState(folder)) {
          const goal = typeof body.goal === 'string' ? body.goal.trim() : '';
          const existingCode = fs.readdirSync(folder).some((f) => !['.git', '.agentherd', '.DS_Store'].includes(f));
          if (!goal && !existingCode) return send(res, 400, { error: 'an empty folder needs a goal: what should the team build?' });
          const dod = typeof body.definitionOfDone === 'string' ? body.definitionOfDone.trim().slice(0, 2000) : '';
          createState(folder, { goal: goal || 'Understand this codebase and improve it', existingCode, definitionOfDone: dod, brief: !!goal && body.brief !== false });
        }
        registerProject(folder);
        const stopped = await stopOtherTeams(folder);
        const { port: p } = await ensureDaemon(folder);
        return send(res, 200, { ok: true, port: p, stopped });
      }
      if (pathname === '/api/stop') {
        const d = readDaemon(folder);
        if (d) await api(d.port, 'POST', '/api/control', { action: 'stop' }).catch(() => {});
        return send(res, 200, { ok: true });
      }
      if (pathname === '/api/merge') {
        if (!loadState(folder)) return send(res, 400, { error: 'not an agentHerd project' });
        const r = mergeIntoOwnerBranch(folder);
        mergeCache.delete(folder);
        return send(res, r.ok ? 200 : 409, r.ok ? r : { error: r.error });
      }
      if (pathname === '/api/forget') { forgetProject(folder); return send(res, 200, { ok: true }); }
      send(res, 404, { error: 'not found' });
    } catch (e) {
      if (!res.headersSent) send(res, 500, { error: String(e.message) });
    }
  });
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createHub().listen(HUB_PORT, '127.0.0.1');
  // nothing runs here between requests, so restart on new code as soon as it has settled and loads
  const checkCode = watchCode({
    restart: () => {
      server.close();
      server.closeAllConnections?.();
      spawn(process.execPath, process.argv.slice(1), { detached: true, stdio: 'ignore', env: process.env }).unref();
      process.exit(0);
    },
  });
  setInterval(checkCode, 5000).unref?.();
}
