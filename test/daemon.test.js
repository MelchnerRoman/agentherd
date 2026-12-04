import { execFileSync } from 'node:child_process';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createState, saveState, loadState, addTask } from '../src/store.js';
import { readDaemon, ensureDaemon, api, subscribe, stopOtherTeams } from '../src/client.js';
process.env.AGENTHERD_HOME ??= fs.mkdtempSync(path.join(os.tmpdir(), 'ah-home-')); // never touch the real project list

process.env.AGENTHERD_CLAUDE = new URL('./fake-claude', import.meta.url).pathname;
process.env.AGENTHERD_AGY = process.env.AGENTHERD_CLAUDE;
const folders = [];
function mk() {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-d-'));
  const s = createState(folder, { goal: 'g', existingCode: false });
  s.status = 'paused';
  saveState(s);
  folders.push(folder);
  return folder;
}
after(() => {
  for (const f of folders) { const d = readDaemon(f); if (d) try { process.kill(d.pid, 'SIGTERM'); } catch {} }
});
const gone = async (pid) => { for (let i = 0; i < 50; i++) { try { process.kill(pid, 0); } catch { return true; } await new Promise((r) => setTimeout(r, 100)); } return false; };

test('ensureDaemon starts once (even when called concurrently) and clears daemon.starting', async () => {
  const f = mk();
  const [a, b] = await Promise.all([ensureDaemon(f), ensureDaemon(f)]);
  assert.equal(a.port, b.port);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f, '.agentherd/daemon.json'))).pid, readDaemon(f).pid);
  assert.equal(fs.existsSync(path.join(f, '.agentherd/daemon.starting')), false);
});

test('stale daemon.json is replaced', async () => {
  const f = mk();
  fs.writeFileSync(path.join(f, '.agentherd/daemon.json'), JSON.stringify({ pid: 999999, port: 1 }));
  const { port } = await ensureDaemon(f);
  assert.notEqual(port, 1);
  assert.notEqual(readDaemon(f).pid, 999999);
});

test('message + control', async () => {
  const f = mk();
  const { port } = await ensureDaemon(f);
  assert.equal((await api(port, 'POST', '/api/message', { text: 'hi' }))._status, 200);
  assert.equal((await api(port, 'POST', '/api/message', { text: ' ' }))._status, 400);
  let s = await api(port, 'GET', '/api/state');
  assert.equal(s.messages.length, 1);
  assert.ok(s.counts);
  await api(port, 'POST', '/api/control', { maxAgents: 3 });
  s = await api(port, 'GET', '/api/state');
  assert.equal(s.maxAgents, 3);
  assert.equal((await api(port, 'POST', '/api/control', { maxAgents: 9 }))._status, 400);
  assert.equal((await api(port, 'POST', '/api/control', { action: 'nope' }))._status, 400);
  assert.equal((await api(port, 'GET', '/nothing'))._status, 404);
});

test('subscribe receives state', async () => {
  const f = mk();
  const { port } = await ensureDaemon(f);
  const st = await new Promise((resolve) => { const un = subscribe(port, (s) => { un(); resolve(s); }); });
  assert.ok(Array.isArray(st.tasks));
});

test('stop exits and removes daemon.json', async () => {
  const f = mk();
  const { port } = await ensureDaemon(f);
  const { pid } = readDaemon(f);
  assert.equal((await api(port, 'POST', '/api/control', { action: 'stop' }))._status, 200);
  assert.ok(await gone(pid));
  assert.equal(fs.existsSync(path.join(f, '.agentherd/daemon.json')), false);
});

const raw = (port, { method = 'GET', path: p = '/api/state', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
  req.on('error', reject);
  req.end(body);
});

test('rejects foreign Host headers and non-JSON posts', async () => {
  const f = mk();
  const { port } = await ensureDaemon(f);
  assert.equal(await raw(port, { headers: { Host: `evil.example:${port}` } }), 403);
  assert.equal(await raw(port, { headers: { Host: `localhost:${port}` } }), 200);
  assert.equal(await raw(port, { method: 'POST', path: '/api/message', headers: { 'Content-Type': 'text/plain' }, body: '{"text":"hi"}' }), 415);
  assert.equal(await raw(port, { method: 'POST', path: '/api/message', headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: '{"text":"hi"}' }), 200);
});

test('malformed, oversized and non-object bodies get 4xx; daemon survives', async () => {
  const f = mk();
  const { port } = await ensureDaemon(f);
  const h = { 'Content-Type': 'application/json' };
  for (const path of ['/api/message', '/api/control']) {
    for (const body of ['{oops', 'null', '[1]', '"x"']) assert.equal(await raw(port, { method: 'POST', path, headers: h, body }), 400, path + body);
  }
  assert.equal(await raw(port, { method: 'POST', path: '/api/control', headers: h, body: '{"action":"explode"}' }), 400);
  assert.equal(await raw(port, { method: 'POST', path: '/api/message', headers: h, body: JSON.stringify({ text: 'x'.repeat(70 * 1024) }) }), 413);
  assert.equal((await api(port, 'GET', '/api/state'))._status, 200);
});

test('GET / serves the dashboard and /api/state returns the payload', async () => {
  const f = mk();
  const { port } = await ensureDaemon(f);
  const res = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assert.equal(await res.text(), fs.readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'));
  const s = await (await fetch(`http://127.0.0.1:${port}/api/state`)).json();
  assert.equal(s.goal, 'g');
  assert.ok(Array.isArray(s.tasks) && s.counts);
});

test('daemon output goes to daemon.log and a failed start reports it', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-d-'));
  fs.mkdirSync(path.join(folder, '.agentherd'));
  fs.writeFileSync(path.join(folder, '.agentherd', 'state.json'), '{not json');
  await assert.rejects(ensureDaemon(folder), /daemon did not start[\s\S]*JSON/);
  assert.match(fs.readFileSync(path.join(folder, '.agentherd', 'daemon.log'), 'utf8'), /JSON/);
});

test('GET / serves the dashboard', async () => {
  const { port } = await ensureDaemon(mk());
  const res = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assert.equal(await res.text(), fs.readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'));
});

test('subscribe reports connection status', async () => {
  const f = mk();
  const { port } = await ensureDaemon(f);
  const seen = [];
  await new Promise((resolve) => { const un = subscribe(port, () => { un(); resolve(); }, (s) => seen.push(s)); });
  assert.deepEqual(seen, ['connected']);
  const down = [];
  const un = subscribe(1, () => {}, (s) => { down.push(s); });
  await new Promise((r) => setTimeout(r, 100));
  un();
  assert.deepEqual(down, ['disconnected']);
});

test('stopOtherTeams stops teams in other folders only', async () => {
  const a = mk(), b = mk();
  const ports = [(await ensureDaemon(a)).port, (await ensureDaemon(b)).port]; // never touch the user's real teams
  const pidA = readDaemon(a).pid;
  const stopped = await stopOtherTeams(b, ports);
  assert.ok(stopped.includes(a));
  assert.ok(!stopped.includes(b));
  assert.ok(await gone(pidA));
  assert.ok(readDaemon(b));
});

test('control: clearBacklog and restart', async () => {
  const f = mk();
  const st = loadState(f);
  for (const role of ['frontend', 'backend', 'qa']) addTask(st, { title: `${role} job`, description: 'd', role, createdBy: 't' });
  Object.assign(st.tasks[2], { status: 'blocked', attempts: 2 });
  saveState(st);
  const { port } = await ensureDaemon(f);
  const r = await api(port, 'POST', '/api/control', { action: 'clearBacklog' });
  assert.equal(r.cleared, 2);
  assert.equal((await api(port, 'POST', '/api/control', { action: 'restart', taskId: 3 }))._status, 200);
  const s = await api(port, 'GET', '/api/state');
  assert.deepEqual(s.tasks.map((t) => [t.id, t.status, t.attempts]), [[3, 'backlog', 0]]);
  assert.equal((await api(port, 'POST', '/api/control', { action: 'restart', taskId: 42 }))._status, 400);
  assert.equal((await api(port, 'POST', '/api/control', { action: 'restart' }))._status, 400);
});

test('control: definition of done, per-role model; a message lifts a goal-reached pause; folder is registered', async () => {
  const f = mk();
  const st = loadState(f);
  Object.assign(st, { goalReached: true });
  saveState(st);
  const { port } = await ensureDaemon(f);
  assert.equal((await api(port, 'POST', '/api/control', { role: 'reviewer', model: 'haiku' }))._status, 200);
  assert.equal((await api(port, 'POST', '/api/control', { role: 'nobody', model: 'haiku' }))._status, 400);
  assert.equal((await api(port, 'POST', '/api/control', { role: 'qa', model: 'rm -rf /' }))._status, 400);
  assert.equal((await api(port, 'POST', '/api/control', { definitionOfDone: 'x'.repeat(2001) }))._status, 400);
  let s = await api(port, 'GET', '/api/state');
  assert.equal(s.models.reviewer, 'haiku');
  assert.equal(s.goalReached, true);
  await api(port, 'POST', '/api/message', { text: 'now add dark mode' });
  s = await api(port, 'GET', '/api/state');
  assert.equal(s.goalReached, false);
  assert.equal((await api(port, 'POST', '/api/control', { definitionOfDone: '  tests pass  ' }))._status, 200);
  s = await api(port, 'GET', '/api/state');
  assert.equal(s.definitionOfDone, 'tests pass');
  const list = JSON.parse(fs.readFileSync(path.join(process.env.AGENTHERD_HOME, 'projects.json'), 'utf8'));
  assert.ok(list.some((p) => p.folder === path.resolve(f)));
});

test('control: mergeToBranch merges agentherd into the owner branch, refuses a dirty checkout', async () => {
  const f = mk();
  const { port } = await ensureDaemon(f);
  const main = path.join(f, '.agentherd', 'worktrees', '_main');
  const g = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(main, 'team.txt'), 'x\n');
  g(main, 'add', '-A'); g(main, 'commit', '-qm', 'T1: team work');
  fs.writeFileSync(path.join(f, 'mine.txt'), 'tracked\n');
  g(f, 'add', 'mine.txt'); // staged, uncommitted
  let r = await api(port, 'POST', '/api/control', { action: 'mergeToBranch' });
  assert.equal(r._status, 409);
  assert.match(r.error, /uncommitted/);
  g(f, 'commit', '-qm', 'mine');
  r = await api(port, 'POST', '/api/control', { action: 'mergeToBranch' });
  assert.equal(r._status, 200);
  assert.ok(r.commit);
  assert.ok(fs.existsSync(path.join(f, 'team.txt')));
  const s = await api(port, 'GET', '/api/state');
  assert.equal(s.merge.ahead, 0);
});
