import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const IDENT = ['-c', 'user.name=agentHerd', '-c', 'user.email=agentherd@local'];
const run = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 }).trim();
const ok = (cwd, ...args) => { try { run(cwd, ...args); return true; } catch { return false; } };
const wtRoot = (folder) => path.join(folder, '.agentherd', 'worktrees');

export const mainWorktreePath = (folder) => path.join(wtRoot(folder), '_main');

const commonDir = (dir) => fs.realpathSync(path.resolve(dir, run(dir, 'rev-parse', '--git-common-dir')));

// A worktree folder still linked to another repository (the project was moved, or its old path got a
// new .git): git would run every command there. Move it aside, so nothing in it is lost, and start over.
function linkedHere(folder, dir) {
  let theirs = null;
  try { theirs = commonDir(dir); } catch {}
  if (theirs === commonDir(folder)) return true;
  fs.renameSync(dir, `${dir}.unlinked-${Date.now()}`);
  ok(folder, 'worktree', 'prune');
  return false;
}

function addWorktree(folder, dir, branch, from) {
  if (fs.existsSync(dir) && linkedHere(folder, dir)) return;
  fs.mkdirSync(wtRoot(folder), { recursive: true });
  if (ok(folder, 'rev-parse', '--verify', '-q', `refs/heads/${branch}`)) run(folder, 'worktree', 'add', dir, branch);
  else run(folder, 'worktree', 'add', '-b', branch, dir, from);
}

export const SHOTS_DIR = '.agentherd-shots';
const EXCLUDE_DEFAULTS = ['.agentherd/', `${SHOTS_DIR}/`, 'node_modules/', '.venv/', 'venv/', '__pycache__/', 'target/', '.DS_Store'];

export function prepareRepo(folder) {
  const initMarker = path.join(folder, '.agentherd', '.init-pending');
  const fresh = !fs.existsSync(path.join(folder, '.git'));
  if (fresh) {
    fs.mkdirSync(path.dirname(initMarker), { recursive: true });
    fs.writeFileSync(initMarker, '1');
    run(folder, 'init');
  }
  const shouldStage = fresh || fs.existsSync(initMarker);
  const exclude = path.resolve(folder, run(folder, 'rev-parse', '--git-path', 'info/exclude'));
  let cur = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  for (const line of EXCLUDE_DEFAULTS) {
    if (cur.split('\n').includes(line)) continue;
    const add = (cur && !cur.endsWith('\n') ? '\n' : '') + line + '\n';
    fs.appendFileSync(exclude, add);
    cur += add;
  }
  if (!ok(folder, 'rev-parse', '--verify', '-q', 'HEAD')) {
    // a folder we just made a repo: commit its code so the team can see it; a user's empty repo stays theirs
    if (shouldStage) run(folder, 'add', '-A');
    run(folder, ...IDENT, 'commit', '--allow-empty', '-m', 'chore: agentherd initial commit');
  }
  fs.rmSync(initMarker, { force: true });
  run(folder, 'worktree', 'prune');
  if (!ok(folder, 'rev-parse', '--verify', '-q', 'refs/heads/agentherd')) run(folder, 'branch', 'agentherd', 'HEAD');
  const main = mainWorktreePath(folder);
  if (!fs.existsSync(main)) {
    // fresh state (task ids restart at 1): stale task-N branches from an earlier run must not leak in
    for (const b of run(folder, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/task-*').split('\n').filter((b) => /^task-\d+$/.test(b))) ok(folder, 'branch', '-D', b);
  }
  addWorktree(folder, main, 'agentherd');
  return main;
}

export function taskWorktree(folder, taskId) {
  const dir = path.join(wtRoot(folder), `T${taskId}`);
  addWorktree(folder, dir, `task-${taskId}`, 'agentherd');
  return dir;
}

// Screenshots a worker saved in its worktree, kept under .agentherd/shots/T<id>/ for the dashboard (the worktree goes away after merge).
export function collectShots(folder, taskId, dir) {
  const src = path.join(dir, SHOTS_DIR);
  if (!fs.existsSync(src)) return [];
  const pngs = fs.readdirSync(src).filter((f) => /^[\w.-]+\.png$/i.test(f)).sort();
  if (!pngs.length) return [];
  const dest = path.join(folder, '.agentherd', 'shots', `T${taskId}`);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  for (const f of pngs) fs.copyFileSync(path.join(src, f), path.join(dest, f));
  return pngs;
}

export function commitAll(dir, message) {
  run(dir, 'add', '-A');
  if (ok(dir, 'diff', '--cached', '--quiet')) return null;
  run(dir, ...IDENT, 'commit', '-m', message);
  return run(dir, 'rev-parse', '--short', 'HEAD');
}

const DIFF_EXCLUDE = [
  ':!package-lock.json', ':!yarn.lock', ':!pnpm-lock.yaml', ':!Cargo.lock',
  ':!*.min.js', ':!*.min.css', ':!*.map',
];

export const commitsAhead = (dir) => Number(run(dir, 'rev-list', '--count', 'agentherd..HEAD'));
export const diffVsIntegration = (dir) => run(dir, 'diff', 'agentherd...HEAD', '--', '.', ...DIFF_EXCLUDE);
export const diffStatVsIntegration = (dir) => run(dir, 'diff', '--stat', 'agentherd...HEAD');

// Compact tracked file listing + recent commit titles so Lead skips Glob/git-log turns.
export function repoSnapshot(dir, maxFiles = 60) {
  const raw = run(dir, 'ls-files');
  const files = raw ? raw.split('\n').filter(Boolean) : [];
  let fileSummary = '';
  if (files.length <= maxFiles) {
    fileSummary = files.join('\n');
  } else {
    const dirs = new Map();
    for (const f of files) {
      const top = f.includes('/') ? f.split('/')[0] + '/' : '(root)';
      dirs.set(top, (dirs.get(top) ?? 0) + 1);
    }
    const dirLine = [...dirs.entries()].map(([k, n]) => `${k} (${n})`).join(', ');
    fileSummary = `${files.slice(0, maxFiles).join('\n')}\n(+${files.length - maxFiles} more across: ${dirLine})`;
  }
  let recent = '';
  try { recent = run(dir, 'log', '-n', '5', '--format=%s'); } catch {}
  return { fileCount: files.length, fileSummary, recent };
}

// Pure in-memory conflict check (git 2.38+ merge-tree); returns true only on a confirmed conflict.
export function hasMergeConflict(folder, taskId) {
  const main = mainWorktreePath(folder);
  try {
    execFileSync('git', ['merge-tree', '--write-tree', 'agentherd', `task-${taskId}`], {
      cwd: main, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    return false;
  } catch (e) {
    return e.status === 1;
  }
}

export function mergeTask(folder, taskId, title) {
  const main = mainWorktreePath(folder);
  // _main belongs to agentherd: drop anything an agent left lying around so it can't block the merge
  run(main, 'reset', '--hard');
  run(main, 'clean', '-fd');
  try {
    run(main, ...IDENT, 'merge', '--no-ff', `task-${taskId}`, '-m', `T${taskId}: ${title}`);
  } catch (e) {
    const merging = ok(main, 'rev-parse', '-q', '--verify', 'MERGE_HEAD');
    const conflict = merging && run(main, 'ls-files', '-u') !== '';
    if (merging) ok(main, 'merge', '--abort');
    if (conflict) return { ok: false };
    throw e;
  }
  return { ok: true, commit: run(main, 'rev-parse', '--short', 'HEAD') };
}

// keepBranchAs: keep the task's branch (renamed if the name differs) instead of deleting it
export function removeTaskWorktree(folder, taskId, { keepBranchAs } = {}) {
  const dir = path.join(wtRoot(folder), `T${taskId}`);
  const branch = `task-${taskId}`;
  if (fs.existsSync(dir)) run(folder, 'worktree', 'remove', '--force', dir);
  if (keepBranchAs === undefined) run(folder, 'branch', '-D', branch);
  else if (keepBranchAs !== branch) run(folder, 'branch', '-m', branch, keepBranchAs);
}

// files changed vs agentherd, with added+removed line counts (binary files count as Infinity)
export function changeStats(dir) {
  const out = run(dir, 'diff', '--numstat', 'agentherd...HEAD');
  return out ? out.split('\n').map((l) => {
    const [a, d, ...f] = l.split('\t');
    return { file: f.join('\t'), lines: a === '-' ? Infinity : Number(a) + Number(d) };
  }) : [];
}

// side branches a task left after merge conflicts; worthless once the task is merged
export function deleteConflictBranches(folder, taskIds) {
  const ids = new Set(taskIds.map(String));
  for (const b of run(folder, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/task-*').split('\n')) {
    const m = /^task-(\d+)-conflict-\d+$/.exec(b);
    if (m && ids.has(m[1])) ok(folder, 'branch', '-D', b);
  }
}

// Bring the owner's new commits into agentherd, so the team builds on current code.
// A conflict changes nothing here and returns the conflicting files.
export function syncFromOwner(folder) {
  const branch = run(folder, 'rev-parse', '--abbrev-ref', 'HEAD');
  if (branch === 'HEAD' || branch === 'agentherd') return { ok: true, merged: false };
  const behind = Number(run(folder, 'rev-list', '--count', `agentherd..${branch}`));
  if (!behind) return { ok: true, merged: false };
  const main = mainWorktreePath(folder);
  run(main, 'reset', '--hard');
  run(main, 'clean', '-fd');
  try {
    run(main, ...IDENT, 'merge', branch, '-m', `Sync: merge ${branch} into agentherd`);
  } catch (e) {
    const merging = ok(main, 'rev-parse', '-q', '--verify', 'MERGE_HEAD');
    const files = merging ? run(main, 'diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean) : [];
    if (merging) ok(main, 'merge', '--abort');
    if (files.length) return { ok: false, branch, behind, files };
    throw e;
  }
  return { ok: true, merged: true, branch, behind, commit: run(main, 'rev-parse', '--short', 'HEAD') };
}

// A task worktree with the owner's branch merged in and the conflict markers committed, for an agent to resolve.
export function conflictTaskWorktree(folder, taskId, branch) {
  const dir = taskWorktree(folder, taskId);
  if (commitsAhead(dir) > 0) return dir; // set up already (a retry)
  try { run(dir, ...IDENT, 'merge', '--no-edit', branch); } catch {}
  run(dir, 'add', '-A');
  run(dir, ...IDENT, 'commit', '--no-verify', '-m', `Merge ${branch} into agentherd (conflicts to resolve)`);
  return dir;
}

// files that still hold conflict markers
export const conflictMarkers = (dir) => {
  try { return run(dir, 'grep', '-l', '-E', '^(<<<<<<<|>>>>>>>) ').split('\n').filter(Boolean); } catch { return []; }
};

// How far the owner's checked-out branch is from agentherd: which task merges are not in it yet.
export function mergeStatus(folder) {
  const branch = run(folder, 'rev-parse', '--abbrev-ref', 'HEAD');
  if (branch === 'HEAD') return { branch: null, ahead: 0, unmergedTaskIds: [] }; // detached checkout
  const ahead = Number(run(folder, 'rev-list', '--count', `${branch}..agentherd`));
  const subjects = ahead ? run(folder, 'log', '--merges', '--format=%s', `${branch}..agentherd`).split('\n') : [];
  const unmergedTaskIds = subjects.map((s) => /^T(\d+):/.exec(s)?.[1]).filter(Boolean).map(Number);
  return { branch, ahead, unmergedTaskIds };
}

// The owner's "Merge into <branch>" button: one --no-ff merge commit of agentherd into the
// checked-out branch. Refuses a dirty checkout; a conflict is aborted so the repo stays clean.
export function mergeIntoOwnerBranch(folder) {
  const branch = run(folder, 'rev-parse', '--abbrev-ref', 'HEAD');
  if (branch === 'HEAD') return { ok: false, error: 'your project is on a detached checkout; check out a branch first' };
  if (run(folder, 'status', '--porcelain', '--untracked-files=no')) return { ok: false, error: `you have uncommitted changes on ${branch}; commit or stash them first` };
  if (Number(run(folder, 'rev-list', '--count', `${branch}..agentherd`)) === 0) return { ok: true, branch, commit: null };
  try {
    run(folder, ...IDENT, 'merge', '--no-ff', 'agentherd', '-m', `Merge agentherd: work from the agentHerd team`);
  } catch (e) {
    const conflict = ok(folder, 'rev-parse', '-q', '--verify', 'MERGE_HEAD');
    if (conflict) ok(folder, 'merge', '--abort');
    return { ok: false, error: conflict
      ? `merge conflict with ${branch}; nothing was changed. Run git merge agentherd yourself to resolve it`
      : (e.stderr?.toString() || e.message).trim().split('\n').slice(-3).join(' ') };
  }
  return { ok: true, branch, commit: run(folder, 'rev-parse', '--short', 'HEAD') };
}
