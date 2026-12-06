// Cheap, objective checks on a worker's change, run before any Reviewer tokens are spent.
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|[._-](test|spec)\.[^/]+$|(^|\/)test_[^/]+\.py$|_test\.(go|py|rb|exs)$/i;
const TEST_BINS = new Set(['npm', 'npx', 'node', 'pnpm', 'yarn', 'bun', 'deno', 'python', 'python3', 'pytest', 'uv', 'poetry',
  'cargo', 'go', 'make', 'swift', 'mvn', 'gradle', './gradlew', 'dotnet', 'ruby', 'bundle', 'rspec', 'php', 'mix', 'zig']);
// a project-local tool, also by ../ or absolute path (worktrees sit 3 levels below the project's .venv)
const LOCAL_BIN = /(^|\/)(\.?venv\/bin|node_modules\/\.bin|vendor\/bin)\/[\w.-]+$/;
const TIMEOUT = 5 * 60_000;

// "npm test -- -t foo" → argv; no shell, so no pipes/&&/redirects/cd
export function parseTestCommand(cmd) {
  const argv = (String(cmd ?? '').match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((a) => a.replace(/^(["'])(.*)\1$/, '$2'));
  if (!argv.length) return { error: 'empty testCommand' };
  if (argv.some((a) => /^(&&|\|\|?|;|>|<)$/.test(a))) return { error: 'testCommand must be one command (no shell operators)' };
  if (!TEST_BINS.has(argv[0]) && !LOCAL_BIN.test(argv[0])) return { error: `testCommand must start with a test tool (${argv[0]} is not one)` };
  return { argv };
}

function exec(cwd, argv) {
  return new Promise((done) => {
    let out = '';
    const env = { ...process.env, CI: '1' };
    delete env.NODE_TEST_CONTEXT; // else a nested `node --test` reports to our runner and always exits 0
    const child = spawn(argv[0], argv.slice(1), { cwd, stdio: ['ignore', 'pipe', 'pipe'], env });
    const keep = (d) => { out = (out + d).slice(-1500); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT);
    child.on('error', (e) => { clearTimeout(timer); done({ code: -1, out: e.message }); });
    child.on('close', (code, signal) => { clearTimeout(timer); done({ code: signal ? -1 : code, out }); });
  });
}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const tail = (s) => s.trim().split('\n').slice(-6).join('\n');

// Put back the committed task state (after the base check, or after a crash mid-check).
// clean without -x keeps ignored dirs such as node_modules/.venv.
export function restoreWorktree(dir) {
  git(dir, 'reset', '--hard', '-q');
  git(dir, 'clean', '-fdq');
}

// The new test must pass on the branch and fail once the non-test changes are reverted to the base.
// Runs in the task worktree itself so installed deps (node_modules, .venv) are there for both runs.
export async function failFirst(dir, testCommand) {
  const { argv, error } = parseTestCommand(testCommand);
  if (error) return { ok: false, note: error };
  const head = await exec(dir, argv);
  if (head.code !== 0) return { ok: false, note: `test check: \`${testCommand}\` fails on your branch:\n${tail(head.out)}` };
  const base = git(dir, 'merge-base', 'agentherd', 'HEAD');
  const changed = git(dir, 'diff', '--name-status', '--no-renames', base, 'HEAD')
    .split('\n').filter(Boolean).map((l) => l.split('\t')).filter(([, f]) => !TEST_FILE.test(f));
  if (!changed.length) return { ok: true }; // tests-only change: nothing to revert
  try {
    for (const [st, f] of changed) {
      if (st === 'A') fs.rmSync(path.join(dir, f), { force: true });
      else git(dir, 'checkout', base, '--', f);
    }
    const before = await exec(dir, argv);
    if (before.code === 0) return { ok: false, note: `test check: \`${testCommand}\` also passes without your change, so it does not test it. Add a test that fails on the old code` };
  } finally {
    restoreWorktree(dir);
  }
  return { ok: true };
}

const ASSERTION = /\b(assert\w*|expect|should|t\.(error|fatal)\w*)\s*[(.!]|\bassert\b/i;
const SKIP = /\.(skip|todo)\s*\(|\bx(it|describe|test)\s*\(|@pytest\.mark\.(skip|xfail)|pytest\.(skip|xfail)\s*\(|@unittest\.skip|#\[ignore\]|\bt\.skip\w*\(|@(disabled|ignore)\b|\{\s*skip\s*:\s*true/i;

// Diff lines that weaken tests: net-removed assertions or newly skipped tests, per test file.
export function weakenedTests(diff) {
  const found = [];
  let file = null, removed = 0, added = 0;
  const flush = () => {
    if (file && removed > added) found.push(`${file}: ${removed - added} fewer assertion line(s)`);
  };
  for (const line of String(diff ?? '').split('\n')) {
    const m = /^diff --git a\/.* b\/(.*)$/.exec(line);
    if (m) { flush(); file = TEST_FILE.test(m[1]) ? m[1] : null; removed = added = 0; continue; }
    if (!file || line.startsWith('---') || line.startsWith('+++')) continue;
    if (line[0] === '-' && ASSERTION.test(line)) removed++;
    if (line[0] === '+' && ASSERTION.test(line)) added++;
    if (line[0] === '+' && SKIP.test(line)) found.push(`${file}: skips a test: ${line.slice(1).trim().slice(0, 100)}`);
  }
  flush();
  return found;
}

// Same failure, same id: digits, hashes and quoted bits vary between runs, the cause does not.
export function fingerprint(msg) {
  const norm = String(msg ?? '').toLowerCase()
    .replace(/\b[0-9a-f]{7,}\b/g, 'H').replace(/\d+/g, 'N').replace(/\s+/g, ' ').trim().slice(0, 160);
  return 'F-' + createHash('sha1').update(norm).digest('hex').slice(0, 6);
}
