import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { failFirst, fingerprint, parseTestCommand, ranNoTests, weakenedTests } from '../src/verify.js';

const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' });

// agentherd has a buggy add(); the task branch fixes it and adds a test
function repo(testBody) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-verify-'));
  git(dir, 'init', '-q', '-b', 'agentherd');
  fs.writeFileSync(path.join(dir, 'add.js'), 'export const add = (a, b) => a - b;\n');
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
  git(dir, 'checkout', '-qb', 'task-1');
  fs.writeFileSync(path.join(dir, 'add.js'), 'export const add = (a, b) => a + b;\n');
  fs.mkdirSync(path.join(dir, 'test'));
  fs.writeFileSync(path.join(dir, 'test', 'add.test.js'), testBody);
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'fix');
  return dir;
}

test('failFirst: a real test passes on the branch, fails on the base, and the worktree is restored', async () => {
  const dir = repo("import { test } from 'node:test'; import assert from 'node:assert'; import { add } from '../add.js';\ntest('add', () => assert.equal(add(2, 2), 4));\n");
  assert.deepEqual(await failFirst(dir, 'node --test test/add.test.js'), { ok: true });
  assert.match(fs.readFileSync(path.join(dir, 'add.js'), 'utf8'), /a \+ b/);
  assert.equal(git(dir, 'status', '--porcelain'), '');
});

test('failFirst: a test that passes without the change is rejected; a failing one too', async () => {
  const dir = repo("import { test } from 'node:test';\ntest('nothing', () => {});\n");
  const r = await failFirst(dir, 'node --test test/add.test.js');
  assert.equal(r.ok, false);
  assert.match(r.note, /also passes without your change/);
  const bad = await failFirst(dir, 'node --test test/missing.test.js');
  assert.match(bad.note, /fails on your branch/);
});

test('parseTestCommand: one allowed command, no shell', () => {
  assert.deepEqual(parseTestCommand('npm test -- -t "a b"').argv, ['npm', 'test', '--', '-t', 'a b']);
  assert.ok(parseTestCommand('.venv/bin/pytest tests').argv);
  assert.ok(parseTestCommand('../../../.venv/bin/pytest tests').argv);
  assert.ok(parseTestCommand('/Users/x/proj/.venv/bin/python3 -m pytest').argv);
  assert.ok(parseTestCommand('/usr/bin/evil').error);
  assert.match(parseTestCommand('cd x && pytest').error, /test tool|one command/);
  assert.match(parseTestCommand('rm -rf /').error, /not one/);
  assert.match(parseTestCommand('pytest | tee x').error, /one command/);
});

test('weakenedTests: net-removed assertions and new skips in test files only', () => {
  const diff = [
    'diff --git a/test/a.test.js b/test/a.test.js', '--- a/test/a.test.js', '+++ b/test/a.test.js',
    "-  assert.equal(x, 1);", "-  expect(y).toBe(2);", "+  assert.ok(x);",
    "+test.skip('flaky', () => {});",
    'diff --git a/src/a.js b/src/a.js', "-  assert(x);",
    'diff --git a/tests/test_b.py b/tests/test_b.py', '+@pytest.mark.xfail', '-    assert a == b', '+    assert a == c',
  ].join('\n');
  assert.deepEqual(weakenedTests(diff), [
    "test/a.test.js: skips a test: test.skip('flaky', () => {});",
    'test/a.test.js: 1 fewer assertion line(s)', // src/a.js is not a test file; test_b.py swaps one assert for another
    'tests/test_b.py: skips a test: @pytest.mark.xfail',
  ]);
});

test('fingerprint: numbers and hashes vary, the id does not', () => {
  assert.equal(fingerprint('stopped: exceeded tool call cap (40)'), fingerprint('stopped: exceeded tool call cap (65)'));
  assert.equal(fingerprint('conflict at a1b2c3d4e5'), fingerprint('conflict at 99ffee0011'));
  assert.notEqual(fingerprint('exit code 1'), fingerprint('could not start: ENOENT'));
  assert.match(fingerprint('x'), /^F-[0-9a-f]{6}$/);
});

test('parseTestCommand: env settings before the command', () => {
  const r = parseTestCommand('env ANDROID_HOME=/opt/sdk JAVA_OPTS=-Xmx1g gradle test');
  assert.deepEqual(r.argv, ['gradle', 'test']);
  assert.deepEqual(r.env, { ANDROID_HOME: '/opt/sdk', JAVA_OPTS: '-Xmx1g' });
  assert.ok(parseTestCommand('RUST_LOG=x cargo test').argv);
  assert.match(parseTestCommand('env FOO=1 rm -rf x').error, /not one/);
  assert.match(parseTestCommand('env FOO=1').error, /empty/);
});

test('ranNoTests: a filter that matched nothing is not a passing test', () => {
  assert.ok(ranNoTests('running 0 tests\ntest result: ok. 0 passed\n   Doc-tests x\nrunning 0 tests'));
  assert.ok(!ranNoTests('running 0 tests\nrunning 3 tests\ntest result: ok. 3 passed'));
  assert.ok(ranNoTests('collected 0 items'));
  assert.ok(ranNoTests('# tests 0\n# pass 0'));
  assert.ok(!ranNoTests('# tests 4\n# pass 4'));
});

test('failFirst: a test that vanishes with the reverted file is inconclusive, not rejected', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-verify-'));
  git(dir, 'init', '-q', '-b', 'agentherd');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n');
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
  git(dir, 'checkout', '-qb', 'task-1');
  // a source file that carries its own test, like Rust #[cfg(test)]: reverting it removes the test too
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'lib.mjs'), "import { test } from 'node:test';\nexport const f = () => 1;\ntest('f', () => {});\n");
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'add');
  assert.deepEqual(await failFirst(dir, 'node --test "src/*.mjs"'), { ok: true, inconclusive: true });
  assert.equal(git(dir, 'status', '--porcelain'), '');
});
