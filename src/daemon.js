import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { loadState, saveState, counts, log } from './store.js';
import { prepareRepo, deleteConflictBranches, mergeStatus, mergeIntoOwnerBranch, mainWorktreePath } from './git.js';
import { createPreview, staticFile } from './preview.js';
import { createOrchestrator } from './orchestrator.js';
import { ROLES } from './roles.js';
import { registerProject } from './projects.js';
import { defaultProviders, loadProviders, providerEnv, providerList } from './providers.js';
import { spawn } from 'node:child_process';
import { watchCode } from './selfupdate.js';

const folder = path.resolve(process.argv[2] ?? '');
const daemonFile = path.join(folder, '.agentherd', 'daemon.json');
const startingFile = path.join(folder, '.agentherd', 'daemon.starting');
const clearStarting = () => { try { fs.rmSync(startingFile, { force: true }); } catch {} };
try {
  fs.mkdirSync(path.dirname(startingFile), { recursive: true });
  fs.writeFileSync(startingFile, JSON.stringify({ pid: process.pid }));
} catch {}
process.on('exit', clearStarting);

const state = loadState(folder);
if (!state) {
  console.error(`agentherd: no state in ${folder}/.agentherd/state.json`);
  process.exit(1);
}
if (state.status === 'stopped') state.status = 'running';
prepareRepo(folder);

const clients = new Set();
let providers;
try { providers = loadProviders(folder); } catch (e) {
  providers = defaultProviders();
  log(state, 'agentHerd', `provider config ignored: ${e.message}`);
  saveState(state);
}
state.provider ??= 'antigravity';
if (!Object.hasOwn(providers, state.provider)) {
  log(state, 'agentHerd', `provider "${state.provider}" is not configured; using antigravity`);
  state.provider = 'antigravity';
}
try { providerEnv(providers[state.provider]); } catch (e) {
  log(state, 'agentHerd', `provider "${state.provider}" is not usable (${e.message}); using antigravity`);
  state.provider = 'antigravity';
}
let timer = null;
// is the team's work in the owner's branch yet? (git only; not saved in state.json)
let merge = null;
const preview = createPreview({ dir: () => mainWorktreePath(folder), onChange: () => push() });
const payload = () => {
  const { root, ...pv } = preview.get();
  return JSON.stringify({
    ...state, counts: counts(state), providers: providerList(providers), providerLabel: providers[state.provider]?.label, merge, preview: pv,
  });
};
const push = () => { // throttle SSE to 4/s, trailing edge
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    const msg = `data: ${payload()}\n\n`;
    for (const res of clients) res.write(msg);
  }, 250);
};
const orch = createOrchestrator(state, { onChange: push, providers });
function refreshMerge() {
  let m;
  try { m = mergeStatus(folder); } catch { m = null; }
  if (JSON.stringify(m) !== JSON.stringify(merge)) { merge = m; push(); }
}

const send = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
};
const MAX_BODY = 64 * 1024;
const readJson = (req) => new Promise((resolve, reject) => {
  let b = '';
  req.on('data', (c) => {
    b += c;
    if (b.length > MAX_BODY) { reject(Object.assign(new Error('body too large'), { status: 413 })); b = ''; }
  });
  req.on('end', () => {
    try {
      const v = b ? JSON.parse(b) : {};
      if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error();
      resolve(v);
    } catch { reject(Object.assign(new Error('bad json'), { status: 400 })); }
  });
});

// Hand over to a fresh process on the same port; dashboards and the terminal view reconnect by themselves.
function restartOnNewCode() {
  log(state, 'agentHerd', 'agentHerd was updated; restarting on the new code');
  preview.stop();
  saveState(state);
  const port = server.address().port;
  server.close();
  for (const res of clients) res.destroy();
  fs.rmSync(daemonFile, { force: true });
  process.off('exit', clearStarting); // the starting file below belongs to the new process
  const fd = fs.openSync(path.join(folder, '.agentherd', 'daemon.log'), 'a');
  const child = spawn(process.execPath, process.argv.slice(1), {
    detached: true, stdio: ['ignore', fd, fd], env: { ...process.env, AGENTHERD_PORT: String(port) },
  });
  fs.writeFileSync(startingFile, JSON.stringify({ pid: child.pid })); // so `agentherd` waits instead of spawning a second one
  child.unref();
  process.exit(0);
}

function shutdown() {
  preview.stop();
  orch.stopAll();
  saveState(state);
  fs.rmSync(daemonFile, { force: true });
  process.exit(0);
}

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  try {
    // DNS rebinding / CSRF: only our own origin, and only JSON posts (forms can't send that cross-site)
    const port = server.address().port;
    if (![`localhost:${port}`, `127.0.0.1:${port}`].includes(req.headers.host)) return send(res, 403, { error: 'forbidden host' });
    if (req.method === 'POST' && (req.headers['content-type'] ?? '').split(';')[0].trim() !== 'application/json') return send(res, 415, { error: 'expected application/json' });
    if (req.method === 'GET' && pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(new URL('../web/index.html', import.meta.url)));
    }
    // task screenshots; the strict pattern keeps the path inside .agentherd/shots
    const shot = req.method === 'GET' && pathname.match(/^\/shots\/(T\d+)\/([\w.-]+\.png)$/i);
    if (shot) {
      const file = path.join(folder, '.agentherd', 'shots', shot[1], shot[2]);
      if (!fs.existsSync(file)) return send(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-cache' });
      return fs.createReadStream(file).pipe(res);
    }
    // a static app (index.html) served from the team's branch
    if (req.method === 'GET' && pathname.startsWith('/preview')) {
      const { root } = preview.get();
      const hit = root && staticFile(root, pathname);
      if (!hit) return send(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': hit.type, 'Cache-Control': 'no-cache' });
      return fs.createReadStream(hit.file).pipe(res);
    }
    // the team's planning docs (brief, design, acceptance, assets) as they are on its branch
    const doc = req.method === 'GET' && pathname.match(/^\/doc\/([A-Z][A-Z_]*\.md)$/);
    if (doc) {
      const file = path.join(mainWorktreePath(folder), 'docs', doc[1]);
      if (!fs.existsSync(file)) return send(res, 404, { error: `docs/${doc[1]} does not exist yet` });
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' });
      return fs.createReadStream(file).pipe(res);
    }
    if (req.method === 'GET' && pathname === '/api/state') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(payload());
    }
    if (req.method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(`data: ${payload()}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (req.method === 'POST' && (pathname === '/api/message' || pathname === '/api/control')) {
      let body;
      try { body = await readJson(req); } catch (e) {
        if (e.status === 413) { res.setHeader('Connection', 'close'); req.resume(); }
        return send(res, e.status ?? 400, { error: e.message });
      }
      if (pathname === '/api/message') {
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (!text) return send(res, 400, { error: 'empty text' });
        const targetRole = body.role;
        if (targetRole !== undefined && (typeof targetRole !== 'string' || !(targetRole === 'lead' || ROLES[targetRole]?.kind === 'worker'))) {
          return send(res, 400, { error: 'unknown target role' });
        }
        const routed = orch.sendMessage(text, targetRole);
        if (!routed) return send(res, 400, { error: 'empty text' });
        push();
        return send(res, 200, routed.taskId ? { ok: true, routed: routed.routed, taskId: routed.taskId } : { ok: true });
      }
      const { action, maxAgents, provider, taskId, definitionOfDone, role, model, runBudgetUsd, globalModel } = body;
      if (globalModel !== undefined) {
        if (typeof globalModel !== 'string' || !/^[\w.:@/[\]-]{0,100}$/.test(globalModel)) return send(res, 400, { error: 'globalModel must be a model name (or empty for automatic)' });
        orch.setGlobalModel(globalModel);
        push();
        return send(res, 200, { ok: true });
      }
      if (runBudgetUsd !== undefined) {
        if (runBudgetUsd !== null && (typeof runBudgetUsd !== 'number' || !Number.isFinite(runBudgetUsd) || runBudgetUsd < 0 || runBudgetUsd > 100)) {
          return send(res, 400, { error: 'runBudgetUsd must be a number between 0 and 100 (or null to clear)' });
        }
        orch.setRunBudget(runBudgetUsd || 0);
        push();
        return send(res, 200, { ok: true });
      }
      if (definitionOfDone !== undefined) {
        if (typeof definitionOfDone !== 'string' || definitionOfDone.length > 2000) return send(res, 400, { error: 'definitionOfDone must be text up to 2000 characters' });
        orch.setDefinitionOfDone(definitionOfDone.trim());
        push();
        return send(res, 200, { ok: true });
      }
      if (role !== undefined) {
        if (!Object.hasOwn(ROLES, role)) return send(res, 400, { error: 'unknown role' });
        if (typeof model !== 'string' || !/^[\w.:@/[\]-]{0,100}$/.test(model)) return send(res, 400, { error: 'model must be a model name like sonnet, opus or haiku' });
        orch.setModel(role, model);
        push();
        return send(res, 200, { ok: true });
      }
      if (action !== undefined && !['pause', 'resume', 'stop', 'clearBacklog', 'restart', 'mergeToBranch', 'preview', 'previewStop'].includes(action)) return send(res, 400, { error: 'unknown action' });
      if (action === 'mergeToBranch') {
        const r = mergeIntoOwnerBranch(folder);
        log(state, 'agentHerd', r.ok ? (r.commit ? `merged agentherd into ${r.branch} (${r.commit})` : `nothing to merge into ${r.branch}`) : `merge into your branch failed: ${r.error}`);
        saveState(state);
        refreshMerge();
        push();
        return send(res, r.ok ? 200 : 409, r.ok ? r : { error: r.error });
      }
      if (action === 'preview') { const { root, ...pv } = preview.start(); push(); return send(res, 200, { ok: true, preview: pv }); }
      if (action === 'previewStop') { preview.stop(); return send(res, 200, { ok: true }); }
      if (action === 'clearBacklog') { const n = orch.clearBacklog(); push(); return send(res, 200, { ok: true, cleared: n }); }
      if (action === 'restart') {
        if (!Number.isInteger(taskId)) return send(res, 400, { error: 'taskId must be a number' });
        if (!orch.restartTask(taskId)) return send(res, 400, { error: `T${taskId} not found or already done` });
        push();
        return send(res, 200, { ok: true });
      }
      const roleCount = Object.keys(ROLES).length;
      if (maxAgents !== undefined && !(Number.isInteger(maxAgents) && maxAgents >= 1 && maxAgents <= roleCount)) return send(res, 400, { error: `maxAgents must be 1..${roleCount}` });
      if (provider !== undefined && (typeof provider !== 'string' || !Object.hasOwn(providers, provider))) return send(res, 400, { error: 'unknown provider' });
      if (provider !== undefined) {
        try { providerEnv(providers[provider]); } catch (e) { return send(res, 400, { error: e.message }); }
      }
      if (action === undefined && maxAgents === undefined && provider === undefined) return send(res, 400, { error: 'nothing to do' });
      if (action === 'pause') { state.status = 'paused'; orch.stopAll(); }
      if (action === 'resume') { state.status = 'running'; state.goalReached = false; }
      if (action === 'stop') state.status = 'stopped';
      if (provider !== undefined) {
        const cliOf = (name) => (providers[name]?.cli === 'agy' ? 'agy' : 'claude');
        const cliChanged = cliOf(state.provider) !== cliOf(provider);
        state.provider = provider;
        log(state, 'agentHerd', `provider switched to ${providers[provider].label || provider}`);
        orch.providerChanged(cliChanged);
      }
      saveState(state);
      if (maxAgents !== undefined) orch.setMaxAgents(maxAgents);
      push();
      if (action === 'stop') { res.on('finish', shutdown); return send(res, 200, { ok: true }); }
      send(res, 200, { ok: true });
      return orch.tick();
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    if (!res.headersSent) send(res, 500, { error: String(e.message) });
  }
});

let port = Number(process.env.AGENTHERD_PORT) || 4321; // a self-restart keeps its port so dashboards reconnect
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE' && port < 4340) server.listen(++port, '127.0.0.1');
  else { console.error(e); process.exit(1); }
});
server.on('listening', () => {
  fs.mkdirSync(path.dirname(daemonFile), { recursive: true });
  fs.writeFileSync(daemonFile, JSON.stringify({ pid: process.pid, port: server.address().port }));
  clearStarting();
  try { registerProject(folder); } catch (e) { log(state, 'agentHerd', `could not add this folder to the project list: ${e.message}`); }
  // side branches of tasks that got merged since are dead weight
  try { deleteConflictBranches(folder, state.tasks.filter((t) => t.status === 'done').map((t) => t.id)); } catch {}
  orch.recover();
  orch.tick();
  refreshMerge();
  const checkCode = watchCode({
    canRestart: orch.idleNow,
    hold: (on) => { orch.hold(on); if (on && !orch.idleNow()) { log(state, 'agentHerd', 'agentHerd was updated; restarting once the running agents finish'); saveState(state); push(); } },
    restart: restartOnNewCode,
    log: (text) => { log(state, 'agentHerd', text); saveState(state); push(); },
  });
  setInterval(() => { orch.tick(); refreshMerge(); checkCode(); }, 5000);
});
// stderr goes to .agentherd/daemon.log; the activity feed is what the owner actually sees
const report = (kind) => (e) => {
  console.error(`${new Date().toISOString()} ${kind}:`, e);
  try { log(state, 'agentHerd', `internal error: ${e?.message ?? e}`); saveState(state); } catch {}
};
process.on('unhandledRejection', report('unhandledRejection'));
process.on('uncaughtException', (e) => { report('uncaughtException')(e); shutdown(); });
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
server.listen(port, '127.0.0.1');
