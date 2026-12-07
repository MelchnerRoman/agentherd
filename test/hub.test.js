import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
process.env.AGENTHERD_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-home-'));
process.env.AGENTHERD_CLAUDE = new URL('./fake-claude', import.meta.url).pathname;
process.env.AGENTHERD_AGY = process.env.AGENTHERD_CLAUDE;
const { createHub } = await import('../src/hub.js');
const { readDaemon } = await import('../src/client.js');
const { registerProject } = await import('../src/projects.js');

const hub = createHub();
await new Promise((r) => hub.listen(0, '127.0.0.1', r));
const port = hub.address().port;
const folders = [];
after(() => {
  hub.close();
  for (const f of folders) { const d = readDaemon(f); if (d) try { process.kill(d.pid, 'SIGTERM'); } catch {} }
});

const call = (method, p, body, headers = {}) => new Promise((resolve, reject) => {
  const data = body === undefined ? null : JSON.stringify(body);
  const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { 'Content-Type': 'application/json', ...headers } }, (res) => {
    let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, body: b ? JSON.parse(b) : null }));
  });
  req.on('error', reject); req.end(data);
});

test('lists registered projects with their status', async () => {
  const f = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-hub-'));
  registerProject(f);
  const r = await call('GET', '/api/projects');
  const p = r.body.find((x) => x.folder === path.resolve(f));
  assert.equal(p.status, 'new');
  assert.equal(p.name, path.basename(f));
});

test('start creates a new project from a goal, runs it, and stop stops it', async () => {
  const f = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-hub-'));
  folders.push(f);
  assert.equal((await call('POST', '/api/start', { folder: f })).status, 400); // empty folder needs a goal
  const r = await call('POST', '/api/start', { folder: f, goal: 'a todo app', definitionOfDone: 'add and delete work' });
  assert.equal(r.status, 200);
  assert.ok(readDaemon(f));
  let p = (await call('GET', '/api/projects')).body.find((x) => x.folder === path.resolve(f));
  assert.equal(p.goal, 'a todo app');
  assert.equal(p.definitionOfDone, 'add and delete work');
  assert.ok(p.port);
  assert.equal((await call('POST', '/api/stop', { folder: f })).status, 200);
  for (let i = 0; i < 50 && readDaemon(f); i++) await new Promise((res) => setTimeout(res, 100));
  p = (await call('GET', '/api/projects')).body.find((x) => x.folder === path.resolve(f));
  assert.equal(p.status, 'stopped');
});

test('refuses bad folders, foreign hosts and non-JSON posts', async () => {
  assert.equal((await call('POST', '/api/start', { folder: 'relative/path', goal: 'x' })).status, 400);
  assert.equal((await call('POST', '/api/start', { folder: os.homedir(), goal: 'x' })).status, 400);
  assert.equal((await call('POST', '/api/start', { folder: '/', goal: 'x' })).status, 400);
  assert.equal((await call('GET', '/api/projects', undefined, { Host: 'evil.com' })).status, 403);
  assert.equal((await call('POST', '/api/stop', { folder: '/tmp' }, { 'Content-Type': 'text/plain' })).status, 415);
});

test('forget removes a project from the list', async () => {
  const f = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-hub-'));
  registerProject(f);
  assert.equal((await call('POST', '/api/forget', { folder: f })).status, 200);
  assert.ok(!(await call('GET', '/api/projects')).body.some((x) => x.folder === path.resolve(f)));
});

test('API keys: saved privately, never sent back, passed to agents, removable', async () => {
  const { withKeys } = await import('../src/keys.js');
  const secret = 'test-id:0123456789abcd';
  assert.equal((await call('POST', '/api/keys', { keys: { NOPE: 'x' } })).status, 400);
  assert.equal((await call('POST', '/api/keys', { keys: { FAL_KEY: 'two words' } })).status, 400);
  assert.equal((await call('POST', '/api/keys', { keys: { FAL_KEY: 'fal_sk_0123456789abcdef0123456' } })).status, 400); // a key cut off at a line break
  assert.equal((await call('POST', '/api/keys', { keys: { FAL_KEY: 'fal_sk_0123456789abcdef0123456789abcdef' } })).status, 200); // new-style key
  const r = await call('POST', '/api/keys', { keys: { FAL_KEY: secret } });
  assert.equal(r.status, 200);
  assert.ok(!JSON.stringify(r.body).includes(secret));
  const fal = (await call('GET', '/api/keys')).body.find((k) => k.name === 'FAL_KEY');
  assert.deepEqual([fal.set, fal.source, fal.last4], [true, 'saved', 'abcd']);
  const file = path.join(process.env.AGENTHERD_HOME, 'keys.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(withKeys({ PATH: '/bin' }).FAL_KEY, secret);
  await call('POST', '/api/keys', { keys: { FAL_KEY: null } });
  assert.equal(withKeys({}).FAL_KEY, undefined);
});
