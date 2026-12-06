import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { codeLoads, codeStamp, watchCode } from '../src/selfupdate.js';

function rig({ loads = () => null, canRestart = () => true } = {}) {
  const c = { stamp: 1, t: 0, holds: [], restarts: 0, logs: [] };
  const check = watchCode({
    stamp: () => c.stamp, now: () => c.t, loads, canRestart,
    hold: (on) => c.holds.push(on), restart: () => c.restarts++, log: (m) => c.logs.push(m),
  });
  return { c, check };
}

test('watchCode: unchanged code never restarts', () => {
  const { c, check } = rig();
  for (c.t = 0; c.t < 60_000; c.t += 5000) check();
  assert.equal(c.restarts, 0);
});

test('watchCode: waits for the edit to settle, holds new work, restarts once idle', () => {
  let idle = false;
  const { c, check } = rig({ canRestart: () => idle });
  c.stamp = 2; check();                 // change seen
  c.t = 5000; check();                  // not settled yet
  c.stamp = 3; c.t = 8000; check();     // still being edited
  c.t = 15_000; check();                // 7 s since last change
  assert.deepEqual(c.holds, []);
  c.t = 18_000; check();                // settled: hold new work, agents still running
  assert.deepEqual(c.holds, [true]);
  assert.equal(c.restarts, 0);
  idle = true; c.t = 23_000; check();
  assert.equal(c.restarts, 1);
});

test('watchCode: code that does not load keeps the old process running, once logged', () => {
  const { c, check } = rig({ loads: () => 'SyntaxError: Unexpected token' });
  c.stamp = 2; check();
  c.t = 20_000; check(); c.t = 25_000; check();
  assert.equal(c.restarts, 0);
  assert.deepEqual(c.holds, [false]);
  assert.equal(c.logs.length, 1);
  assert.match(c.logs[0], /does not load.*SyntaxError/);
});

test('codeLoads: catches a broken module and a broken entry file; codeStamp sees edits', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-self-'));
  fs.writeFileSync(path.join(dir, 'a.js'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(dir, 'daemon.js'), 'process.exit(3);\n'); // must not run
  assert.equal(codeLoads(dir), null);
  const before = codeStamp(dir);
  fs.writeFileSync(path.join(dir, 'a.js'), 'export const a = ;\n');
  fs.utimesSync(path.join(dir, 'a.js'), new Date(), new Date(Date.now() + 1000));
  assert.ok(codeStamp(dir) > before);
  assert.match(codeLoads(dir), /SyntaxError/);
  fs.writeFileSync(path.join(dir, 'a.js'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(dir, 'daemon.js'), 'if (\n');
  assert.match(codeLoads(dir), /SyntaxError/);
});

test('codeLoads: the real agentHerd code loads', () => {
  assert.equal(codeLoads(), null);
});
