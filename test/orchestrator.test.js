import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as gitModule from '../src/git.js';
import { createState, addTask } from '../src/store.js';
import { createOrchestrator, CHEAP_MODEL } from '../src/orchestrator.js';

const flush = () => new Promise((r) => setImmediate(r));
const done = (extra = {}) => ({ ok: true, output: { status: 'done', summary: 'did it', newTasks: [], testCommand: 'none: fixture', ...extra } });
const failed = { ok: true, output: { status: 'failed', summary: 'nope', newTasks: [] } };
const review = (approved, notes = 'fix it') => ({ ok: true, output: { approved, notes, newTasks: [] } });
const plan = (newTasks = [], dropTaskIds = []) => ({ ok: true, output: { summary: 'plan', newTasks, dropTaskIds } });

function setup({ tasks = [], maxAgents = 6, status = 'running', git, providers, verify, verifyPasses } = {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-orch-'));
  gitModule.prepareRepo(folder);
  const state = createState(folder, { goal: 'build a todo app', existingCode: false });
  state.maxAgents = maxAgents;
  state.status = status;
  for (const t of tasks) addTask(state, { title: `${t.role} work`, description: 'do it', createdBy: 'test', ...t });
  const calls = [];
  const run = ({ role, prompt, cwd, provider, model, suggestedModel, effort, needsWeb, noTools, maxToolCalls, maxBudgetUsd }) => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    const c = { role: role.id, prompt, cwd, provider, model, suggestedModel, effort, needsWeb, noTools, maxToolCalls, maxBudgetUsd, killed: false };
    // a worker "doing the work" leaves a change behind unless told not to
    // a normal-sized change (over the skip-review limit) unless change names a file and its content
    c.resolve = async (res, { change = true } = {}) => {
      if (change && role.kind === 'worker' && fs.existsSync(cwd)) {
        const [file, body] = Array.isArray(change) ? change : [`work-${calls.indexOf(c)}.js`, 'w\n'.repeat(20)];
        fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
        fs.writeFileSync(path.join(cwd, file), body);
      }
      resolve(res);
      await flush();
    };
    calls.push(c);
    return { promise, kill() { c.killed = true; resolve({ ok: false, error: 'killed' }); } };
  };
  const clock = { t: 1_000_000 };
  let changes = 0;
  const o = createOrchestrator(state, { run, now: () => clock.t, onChange: () => changes++, git, ...(providers ? { providers } : {}), ...(verify ? { verify } : {}), ...(verifyPasses ? { verifyPasses } : {}) });
  const last = (role) => calls.filter((c) => c.role === role).at(-1);
  const count = (role) => calls.filter((c) => c.role === role).length;
  return { folder, state, o, calls, clock, last, count, changes: () => changes };
}

test('assigns backlog task to its role and lead plans when backlog low', () => {
  const { state, o, last, changes } = setup({ tasks: [{ role: 'frontend' }] });
  o.tick();
  assert.deepEqual([...o.running.keys()].sort(), ['frontend', 'lead']);
  assert.equal(state.tasks[0].status, 'in_progress');
  assert.equal(state.tasks[0].branch, 'task-1');
  assert.deepEqual(state.agents.frontend, { status: 'working', taskId: 1 });
  assert.equal(last('frontend').cwd, gitModule.taskWorktree(state.folder, 1));
  assert.equal(last('lead').cwd, gitModule.mainWorktreePath(state.folder));
  assert.match(last('frontend').prompt, /build a todo app/);
  assert.ok(changes() > 0);
  assert.equal(state.leadIdle, false);
});

test('respects maxAgents', () => {
  const { o } = setup({ tasks: [{ role: 'frontend' }, { role: 'backend' }], maxAgents: 1 });
  o.tick();
  assert.equal(o.running.size, 1);
});

test('done → review → approved → done with commit', async () => {
  const { state, o, last } = setup({ tasks: [{ role: 'frontend' }] });
  o.tick();
  const w = last('frontend');
  fs.writeFileSync(path.join(w.cwd, 'f.txt'), 'hello\n');
  await w.resolve(done());
  assert.equal(state.tasks[0].status, 'review');
  assert.equal(state.tasks[0].reviewing, true);
  const r = last('reviewer');
  assert.equal(r.cwd, w.cwd);
  assert.match(r.prompt, /f\.txt/);
  await r.resolve(review(true));
  const t = state.tasks[0];
  assert.equal(t.status, 'done');
  assert.ok(t.commit);
  assert.equal(t.reviewing, false);
  assert.equal(fs.existsSync(w.cwd), false);
  assert.ok(fs.existsSync(path.join(gitModule.mainWorktreePath(state.folder), 'f.txt')));
  assert.deepEqual(state.agents.reviewer, { status: 'idle', taskId: null });
});

test('review rejected 3 times → blocked', async () => {
  const { state, o, last } = setup({ tasks: [{ role: 'frontend' }] });
  o.tick();
  const notes = ['missing null check', 'wrong status code', 'no error message'];
  for (let i = 0; i < 3; i++) {
    const w = last('frontend');
    assert.equal(state.tasks[0].status, 'in_progress');
    if (i > 0) assert.match(w.prompt, new RegExp(notes[i - 1]));
    await w.resolve(done());
    await last('reviewer').resolve(review(false, notes[i]));
  }
  const t = state.tasks[0];
  assert.equal(t.status, 'blocked');
  assert.equal(t.reviewRounds, 3);
  assert.deepEqual(t.notes, notes);
});

const conflictGit = () => {
  const removed = [];
  const git = {
    ...gitModule,
    mergeTask: () => ({ ok: false, conflict: true }),
    removeTaskWorktree: (f, id, opts) => { removed.push(id); gitModule.removeTaskWorktree(f, id, opts); },
  };
  return { git, removed };
};

test('review approved but merge conflict → backlog with conflict note, work kept on a branch', async () => {
  const { git, removed } = conflictGit();
  const { state, o, last, folder } = setup({ tasks: [{ role: 'frontend' }], git });
  o.tick();
  fs.writeFileSync(path.join(last('frontend').cwd, 'f.txt'), 'work\n');
  await last('frontend').resolve(done());
  state.status = 'paused';
  await last('reviewer').resolve(review(true));
  const t = state.tasks[0];
  assert.equal(t.status, 'backlog');
  assert.deepEqual(t.notes, ['merge conflict: redo on top of current agentherd (previous attempt kept as branch task-1-conflict-1)']);
  const branches = execFileSync('git', ['branch', '--list', 'task-1*'], { cwd: folder, encoding: 'utf8' });
  assert.match(branches, /task-1-conflict-1/);
  assert.doesNotMatch(branches, /task-1\n/);
  assert.equal(t.commit, null);
  assert.equal(t.branch, null);
  assert.equal(t.reviewRounds, 1);
  assert.deepEqual(removed, [1]);
});

test('third merge conflict → blocked', async () => {
  const { git, removed } = conflictGit();
  const { state, o, last } = setup({ tasks: [{ role: 'frontend' }], git });
  o.tick();
  for (let i = 0; i < 3; i++) {
    assert.equal(state.tasks[0].status, 'in_progress');
    await last('frontend').resolve(done());
    await last('reviewer').resolve(review(true));
  }
  assert.equal(state.tasks[0].status, 'blocked');
  assert.equal(state.tasks[0].reviewRounds, 3);
  assert.deepEqual(removed, [1, 1, 1]);
});

test('worktree cleanup failing after a merge still marks the task done', async () => {
  const git = { ...gitModule, removeTaskWorktree: () => { throw new Error('cleanup broke'); } };
  const { state, o, last } = setup({ tasks: [{ role: 'frontend' }], git });
  o.tick();
  fs.writeFileSync(path.join(last('frontend').cwd, 'f.txt'), 'x\n');
  await last('frontend').resolve(done());
  state.status = 'paused';
  await last('reviewer').resolve(review(true));
  const t = state.tasks[0];
  assert.equal(t.status, 'done');
  assert.ok(t.commit);
  assert.equal(t.attempts, 0);
  assert.equal(state.leadIdle, false);
});

test('failed twice → blocked', async () => {
  const { state, o, last, count } = setup({ tasks: [{ role: 'backend' }] });
  o.tick();
  await last('backend').resolve(failed);
  assert.equal(count('backend'), 2);
  assert.equal(state.tasks[0].attempts, 1);
  await last('backend').resolve(failed);
  assert.equal(state.tasks[0].status, 'blocked');
  assert.equal(state.tasks[0].attempts, 2);
  assert.deepEqual(state.tasks[0].notes, ['nope', 'nope']);
  assert.equal(count('backend'), 2);
});

test('no structured output (ok:false) once → backlog, attempts 1', async () => {
  const { state, o, last } = setup({ tasks: [{ role: 'backend' }] });
  o.tick();
  state.status = 'paused';
  await last('backend').resolve({ ok: false, error: 'no structured output' });
  assert.equal(state.tasks[0].status, 'backlog');
  assert.equal(state.tasks[0].attempts, 1);
  assert.deepEqual(state.tasks[0].notes, ['no structured output']);
});

test('limit → task restored, status limited, attempts unchanged; tick after resumeAt resumes', async () => {
  const { state, o, last, count, clock } = setup({ tasks: [{ role: 'qa' }] });
  o.tick();
  await last('qa').resolve({ ok: false, limit: true });
  assert.equal(state.status, 'limited');
  assert.equal(state.resumeAt, clock.t + 15 * 60_000);
  assert.equal(state.tasks[0].status, 'backlog');
  assert.equal(state.tasks[0].attempts, 0);
  assert.deepEqual(state.tasks[0].notes, []);
  o.tick();
  assert.equal(count('qa'), 1);
  clock.t = state.resumeAt;
  o.tick();
  assert.equal(state.status, 'running');
  assert.equal(state.resumeAt, null);
  assert.equal(count('qa'), 2);
});

test('limit uses the provider reset time when given', async () => {
  const { state, o, last, clock } = setup({ tasks: [{ role: 'qa' }] });
  o.tick();
  await last('qa').resolve({ ok: false, limit: true, resumeAt: clock.t + 60_000 });
  assert.equal(state.status, 'limited');
  assert.equal(state.resumeAt, clock.t + 60_000);
  assert.equal(state.tasks[0].status, 'backlog');
});

test('runs use the active provider profile', () => {
  const providers = { claude: { label: 'Claude' }, glm: { label: 'GLM', env: {}, models: {} } };
  const { state, o, last } = setup({ tasks: [{ role: 'backend' }], providers });
  state.provider = 'glm';
  o.tick();
  assert.equal(last('backend').provider, providers.glm);
  assert.equal(last('lead').provider, providers.glm);
});

test('reviewer limit → task stays in review, not reviewing', async () => {
  const { state, o, last } = setup({ tasks: [{ role: 'qa' }] });
  o.tick();
  await last('qa').resolve(done());
  await last('reviewer').resolve({ ok: false, limit: true });
  assert.equal(state.status, 'limited');
  assert.equal(state.tasks[0].status, 'review');
  assert.equal(state.tasks[0].reviewing, false);
  assert.equal(state.tasks[0].reviewRounds, 0);
});

test('recover resets in_progress and keeps branch', async () => {
  const { state, o, folder } = setup({ tasks: [{ role: 'frontend' }, { role: 'qa' }] });
  o.tick();
  state.tasks[1].status = 'review';
  state.tasks[1].reviewing = true;
  const cwd = gitModule.taskWorktree(folder, 1);
  // simulate daemon restart: fresh orchestrator on the persisted state
  const calls = [];
  const o2 = createOrchestrator(state, { run: (a) => { calls.push(a); return { promise: new Promise(() => {}), kill() {} }; } });
  o2.recover();
  assert.equal(state.tasks[0].status, 'backlog');
  assert.equal(state.tasks[0].branch, 'task-1');
  assert.equal(state.tasks[1].reviewing, false);
  assert.ok(Object.values(state.agents).every((a) => a.status === 'idle' && a.taskId === null));
  assert.ok(fs.existsSync(cwd));
  o2.tick();
  assert.equal(calls.find((c) => c.role.id === 'frontend').cwd, cwd);
});

test('stopAll kills runs, recovers, and ignores the killed results', async () => {
  const { state, o, calls } = setup({ tasks: [{ role: 'frontend' }] });
  o.tick();
  o.stopAll();
  await flush();
  assert.ok(calls.every((c) => c.killed));
  assert.equal(o.running.size, 0);
  assert.equal(state.tasks[0].status, 'backlog');
  assert.equal(state.tasks[0].attempts, 0);
});

test('paused → tick starts nothing', () => {
  const { o, calls } = setup({ tasks: [{ role: 'frontend' }], status: 'paused' });
  o.tick();
  assert.equal(calls.length, 0);
  assert.equal(o.running.size, 0);
});

test('researcher task blocks lead planning until done', async () => {
  const { o, last, count } = setup({ tasks: [{ role: 'researcher' }] });
  o.tick();
  assert.deepEqual([...o.running.keys()], ['researcher']);
  await last('researcher').resolve(done());
  assert.equal(count('lead'), 0);
  await last('reviewer').resolve(review(true));
  assert.equal(count('lead'), 1);
});

test('lead returning no tasks is not re-run until a task finishes', async () => {
  const { state, o, last, count } = setup();
  o.tick();
  await last('lead').resolve(plan());
  assert.equal(state.leadIdle, true);
  o.tick();
  assert.equal(count('lead'), 1);
  addTask(state, { title: 'x', description: 'y', role: 'backend', createdBy: 'test' });
  o.tick();
  assert.equal(count('lead'), 1);
  await last('backend').resolve(done());
  await last('reviewer').resolve(review(true));
  assert.equal(state.leadIdle, false);
  assert.equal(count('lead'), 2);
});

test('lead failure is not re-run until a task finishes (and its backoff is over)', async () => {
  const { state, o, last, count, clock } = setup();
  o.tick();
  await last('lead').resolve({ ok: false, error: 'boom' });
  assert.equal(state.leadIdle, true);
  assert.equal(count('lead'), 1);
  assert.ok(state.activity.some((a) => /boom/.test(a.text)));
  addTask(state, { title: 'x', description: 'y', role: 'backend', createdBy: 'test' });
  clock.t += 31_000;
  o.tick();
  await last('backend').resolve(done());
  await last('reviewer').resolve(review(true));
  assert.equal(count('lead'), 2);
});

test('lead result: adds tasks, drops blocked ones, marks messages read', async () => {
  const { state, o, last } = setup();
  const blocked = addTask(state, { title: 'stuck', description: 'd', role: 'qa', createdBy: 'test' });
  blocked.status = 'blocked';
  blocked.notes.push('it broke');
  state.messages.push({ id: 1, text: 'make it blue', t: 1, read: false });
  o.tick();
  const p = last('lead').prompt;
  assert.match(p, /make it blue/);
  assert.match(p, /stuck/);
  assert.match(p, /it broke/);
  state.status = 'paused';
  await last('lead').resolve(plan([{ title: 'A', description: 'a', role: 'frontend' }], [blocked.id]));
  assert.deepEqual(state.tasks.map((t) => [t.title, t.createdBy, t.status]), [['A', 'lead', 'backlog']]);
  assert.equal(state.messages[0].read, true);
});

test('newTasks from a worker become proposals that only the Lead turns into tasks', async () => {
  const { state, o, last } = setup({ tasks: [{ role: 'qa' }, { role: 'qa', title: 'second' }, { role: 'qa', title: 'third' }] });
  o.tick();
  await last('lead').resolve(plan());
  await last('qa').resolve(done({ newTasks: [{ title: 'bug', description: 'b', role: 'backend' }] }));
  assert.ok(!state.tasks.some((x) => x.title === 'bug'));
  assert.equal(state.proposals.length, 1);
  await last('reviewer').resolve(review(true));
  assert.match(last('lead').prompt, /\[backend\] bug: b \(from qa\)/);
  await last('lead').resolve(plan([{ title: 'bug', description: 'b', role: 'backend' }]));
  assert.equal(state.proposals.length, 0);
  assert.equal(state.tasks.find((x) => x.title === 'bug').createdBy, 'lead');
});

test('an owner message wakes the Lead past the backlog and agent limits', async () => {
  const { state, o, last, count } = setup({ tasks: [{ role: 'frontend' }, { role: 'backend' }, { role: 'qa' }], maxAgents: 3 });
  o.tick();
  assert.equal(count('lead'), 0);
  state.messages.push({ text: 'only the important stuff', t: 1, read: false });
  o.tick();
  assert.equal(count('lead'), 1);
  assert.match(last('lead').prompt, /only the important stuff/);
  o.tick();
  assert.equal(count('lead'), 1); // already planning
  state.messages.push({ text: 'and make it blue', t: 2, read: false });
  await last('lead').resolve(plan());
  assert.equal(count('lead'), 2); // message sent mid-run is not lost
  assert.match(last('lead').prompt, /make it blue/);
  assert.doesNotMatch(last('lead').prompt, /important stuff/);
});

test('reviewer failing twice → blocked', async () => {
  const { state, o, last, count } = setup({ tasks: [{ role: 'frontend' }] });
  o.tick();
  await last('frontend').resolve(done());
  await last('reviewer').resolve({ ok: false, error: 'crash' });
  const t = state.tasks[0];
  assert.equal(t.status, 'review');
  assert.equal(t.attempts, 1);
  assert.equal(count('reviewer'), 2);
  assert.equal(t.reviewing, true);
  await last('reviewer').resolve({ ok: false, error: 'crash' });
  assert.equal(t.status, 'blocked');
  assert.equal(t.attempts, 2);
  assert.equal(t.reviewing, false);
  assert.deepEqual(t.notes, ['crash', 'crash']);
});

test('mergeTask throwing counts as a reviewer failure', async () => {
  const git = { ...gitModule, mergeTask: () => { throw new Error('git exploded'); } };
  const { state, o, last } = setup({ tasks: [{ role: 'frontend' }], git });
  o.tick();
  await last('frontend').resolve(done());
  state.status = 'paused';
  await last('reviewer').resolve(review(true));
  const t = state.tasks[0];
  assert.equal(t.status, 'review');
  assert.equal(t.attempts, 1);
  assert.equal(t.reviewing, false);
  assert.match(t.notes[0], /git exploded/);
  assert.equal(o.running.has('reviewer'), false);
});

test('taskWorktree throwing on start → tick survives, task backlog with attempts 1', () => {
  const git = { ...gitModule, taskWorktree: () => { throw new Error('worktree broke'); } };
  const { state, o } = setup({ tasks: [{ role: 'frontend' }], git });
  assert.doesNotThrow(() => o.tick());
  const t = state.tasks[0];
  assert.equal(t.status, 'backlog');
  assert.equal(t.attempts, 1);
  assert.equal(o.running.has('frontend'), false);
  assert.deepEqual(state.agents.frontend, { status: 'idle', taskId: null });
  assert.ok(state.activity.some((a) => /worktree broke/.test(a.text)));
});

test('diffVsIntegration throwing on reviewer start → reviewer failure on that task', async () => {
  const git = { ...gitModule, diffVsIntegration: () => { throw new Error('diff broke'); } };
  const { state, o, last } = setup({ tasks: [{ role: 'frontend' }], git });
  o.tick();
  state.status = 'paused';
  await last('frontend').resolve(done());
  state.status = 'running';
  assert.doesNotThrow(() => o.tick());
  const t = state.tasks[0];
  assert.equal(t.status, 'review');
  assert.equal(t.attempts, 1);
  assert.equal(t.reviewing, false);
  assert.equal(o.running.has('reviewer'), false);
});

test('commitAll throwing → worker failure', async () => {
  const git = { ...gitModule, commitAll: () => { throw new Error('commit broke'); } };
  const { state, o, last } = setup({ tasks: [{ role: 'frontend' }], git });
  o.tick();
  state.status = 'paused';
  await last('frontend').resolve(done());
  const t = state.tasks[0];
  assert.equal(t.status, 'backlog');
  assert.equal(t.attempts, 1);
  assert.match(t.notes[0], /commit broke/);
});

test('blocked task clears leadIdle', async () => {
  const { state, o, last, count } = setup({ tasks: [{ role: 'backend' }] });
  state.leadIdle = true;
  state.tasks[0].attempts = 1;
  o.tick();
  assert.equal(count('lead'), 0);
  await last('backend').resolve(failed);
  assert.equal(state.tasks[0].status, 'blocked');
  assert.equal(state.leadIdle, false);
  assert.equal(count('lead'), 1);
});

test('worker done without changes → done, no review, worktree removed', async () => {
  const { state, o, last, count, folder } = setup({ tasks: [{ role: 'backend' }] });
  o.tick();
  const w = last('backend');
  state.leadIdle = true;
  state.status = 'paused';
  await w.resolve(done(), { change: false });
  const t = state.tasks[0];
  assert.equal(t.status, 'done');
  assert.equal(t.commit, null);
  assert.deepEqual(t.notes, ['no changes needed']);
  assert.equal(count('reviewer'), 0);
  assert.equal(fs.existsSync(w.cwd), false);
  assert.equal(execFileSync('git', ['branch', '--list', 'task-1'], { cwd: folder, encoding: 'utf8' }), '');
  assert.equal(state.leadIdle, false);
});

test('lead prompt lists open, done and blocked tasks', () => {
  const { state, o, last } = setup({ tasks: [{ role: 'frontend', title: 'Build login' }, { role: 'backend', title: 'Add API' }, { role: 'qa', title: 'Old thing' }, { role: 'qa', title: 'Stuck thing' }] });
  state.tasks[1].status = 'review';
  state.tasks[2].status = 'done';
  state.tasks[3].status = 'blocked';
  state.tasks[3].notes.push('kept failing');
  o.tick();
  const p = last('lead').prompt;
  assert.match(p, /T1 \[frontend\] Build login/);
  assert.match(p, /T2 \[backend\] Add API/);
  assert.match(p, /Old thing/);
  assert.match(p, /T4 \[qa\] Stuck thing.*kept failing/);
  assert.match(p, /Plan QA tasks only for features that are already done\./);
});

test('lead is idle after every successful plan', async () => {
  const { state, o, last, count } = setup();
  o.tick();
  await last('lead').resolve(plan([{ title: 'A', description: 'a', role: 'frontend' }]));
  assert.equal(state.leadIdle, true);
  o.tick();
  assert.equal(count('lead'), 1);
});

test('lead can drop backlog and blocked tasks; worktree dir goes, branch stays', async () => {
  const { state, o, last, folder } = setup();
  o.tick();
  const b = addTask(state, { title: 'retry me', description: 'd', role: 'qa', createdBy: 'test' });
  const x = addTask(state, { title: 'stuck', description: 'd', role: 'qa', createdBy: 'test' });
  x.status = 'blocked';
  const r = addTask(state, { title: 'in review', description: 'd', role: 'qa', createdBy: 'test' });
  r.status = 'review';
  const wt = gitModule.taskWorktree(folder, b.id);
  fs.writeFileSync(path.join(wt, 'half.txt'), 'h\n');
  gitModule.commitAll(wt, 'half done');
  state.status = 'paused';
  await last('lead').resolve(plan([], [b.id, x.id, r.id]));
  assert.deepEqual(state.tasks.map((t) => t.title), ['in review']);
  assert.equal(fs.existsSync(wt), false);
  assert.match(execFileSync('git', ['branch', '--list', `task-${b.id}`], { cwd: folder, encoding: 'utf8' }), new RegExp(`task-${b.id}`));
});

test('addNew skips titles matching a non-done task', async () => {
  const { state, o, last } = setup({ tasks: [{ role: 'frontend', title: 'Build Login' }, { role: 'qa', title: 'Write tests' }] });
  state.tasks[1].status = 'done';
  o.tick();
  state.status = 'paused';
  await last('lead').resolve(plan([
    { title: '  build login ', description: 'dup', role: 'frontend' },
    { title: 'Write tests', description: 'again, old one is done', role: 'qa' },
    { title: 'New', description: 'n', role: 'backend' },
    { title: 'new', description: 'dup in batch', role: 'backend' },
  ]));
  assert.deepEqual(state.tasks.map((t) => t.title), ['Build Login', 'Write tests', 'Write tests', 'New']);
});

test('real runner + fake claude: usage-limit error pauses 15 min, stays paused until then, then resumes', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-orch-'));
  gitModule.prepareRepo(folder);
  const state = createState(folder, { goal: 'g', existingCode: false });
  state.status = 'running';
  addTask(state, { title: 'qa work', description: 'do it', createdBy: 'test', role: 'qa' });
  const clock = { t: 1_000_000 };
  const o = createOrchestrator(state, { now: () => clock.t });
  try {
    process.env.AGENTHERD_CLAUDE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-claude');
    process.env.AGENTHERD_AGY = process.env.AGENTHERD_CLAUDE;
    process.env.FAKE_MODE = 'limit';
    o.tick();
    // Lead and QA both start; wait until every run has reported back
    for (let i = 0; i < 400 && !(state.status === 'limited' && o.running.size === 0); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(state.status === 'limited' && o.running.size === 0, `timed out: status=${state.status}, running=${o.running.size}`);
    assert.equal(state.resumeAt, clock.t + 15 * 60_000);
    assert.equal(state.tasks[0].status, 'backlog');
    assert.equal(state.tasks[0].attempts, 0);
    clock.t = state.resumeAt - 1;
    o.tick();
    assert.equal(state.status, 'limited');
    assert.equal(o.running.size, 0);
    delete process.env.FAKE_MODE; // limit lifted
    clock.t = state.resumeAt;
    o.tick();
    assert.equal(state.status, 'running');
    assert.ok(o.running.has('qa'));
  } finally { o.stopAll(); delete process.env.FAKE_MODE; delete process.env.AGENTHERD_CLAUDE; delete process.env.AGENTHERD_AGY; }
});

test('raising maxAgents wakes an idle Lead; lowering does not', () => {
  const { state, o, count } = setup({ maxAgents: 2 });
  state.leadIdle = true;
  o.setMaxAgents(1);
  assert.equal(state.maxAgents, 1);
  assert.equal(count('lead'), 0);
  o.setMaxAgents(4);
  assert.equal(state.maxAgents, 4);
  assert.equal(count('lead'), 1);
});

test('lead prompt says how many agents can work at once', () => {
  const { o, last } = setup({ maxAgents: 4 });
  o.tick();
  assert.match(last('lead').prompt, /Up to 4 agents/);
});

test('clearBacklog drops only backlog tasks and their proposals, and keeps the Lead from refilling at once', () => {
  const { state, o, count } = setup({ tasks: [{ role: 'frontend' }, { role: 'backend' }, { role: 'qa' }] });
  state.tasks[1].status = 'blocked';
  state.tasks[2].status = 'done';
  state.proposals.push({ title: 'x', description: 'y', role: 'qa', by: 'QA' });
  assert.equal(o.clearBacklog(), 1);
  assert.deepEqual(state.tasks.map((t) => t.id), [2, 3]);
  assert.equal(state.proposals.length, 0);
  o.tick();
  assert.equal(count('lead'), 0);
});

test('restartTask: blocked → backlog with counters reset, notes kept', () => {
  const { state, o } = setup({ tasks: [{ role: 'qa' }], status: 'paused' });
  Object.assign(state.tasks[0], { status: 'blocked', attempts: 2, reviewRounds: 3, notes: ['denied'] });
  assert.equal(o.restartTask(1), true);
  assert.equal(state.tasks[0].status, 'backlog');
  assert.equal(state.tasks[0].attempts, 0);
  assert.equal(state.tasks[0].reviewRounds, 0);
  assert.deepEqual(state.tasks[0].notes, ['denied']);
});

test('restartTask kills the running agent, ignores its result, and starts the task again', async () => {
  const { state, o, calls, count } = setup({ tasks: [{ role: 'frontend' }] });
  o.tick();
  const first = calls.find((c) => c.role === 'frontend');
  assert.equal(o.restartTask(1), true);
  await flush();
  assert.ok(first.killed);
  assert.equal(state.tasks[0].attempts, 0);
  assert.equal(state.tasks[0].status, 'in_progress');
  assert.equal(count('frontend'), 2);
});

test('restartTask refuses done and unknown tasks', () => {
  const { state, o } = setup({ tasks: [{ role: 'qa' }] });
  state.tasks[0].status = 'done';
  assert.equal(o.restartTask(1), false);
  assert.equal(o.restartTask(99), false);
});

test('tiny or docs/tests-only changes merge without a review; conflict branches go after merge', async () => {
  const { state, o, last, count, folder } = setup({ tasks: [{ role: 'qa' }, { role: 'frontend' }, { role: 'backend' }] });
  execFileSync('git', ['branch', 'task-1-conflict-1', 'agentherd'], { cwd: folder });
  o.tick();
  await last('qa').resolve(done(), { change: ['test/a.test.js', 'x\n'.repeat(50)] });
  await last('frontend').resolve(done(), { change: ['src/b.js', 'one\ntwo\n'] });
  await last('backend').resolve(done());
  assert.deepEqual(state.tasks.map((t) => t.status), ['done', 'done', 'review']);
  assert.ok(state.tasks[0].commit);
  assert.equal(count('reviewer') <= 1, true);
  assert.equal(execFileSync('git', ['branch', '--list', 'task-1-conflict-1'], { cwd: folder, encoding: 'utf8' }), '');
});

test('token usage adds up per role and per task', async () => {
  const { state, o, last } = setup({ tasks: [{ role: 'frontend' }] });
  o.tick();
  await last('frontend').resolve({ ...done(), usage: { tokens: 1200 } });
  await last('lead').resolve({ ...plan(), usage: { tokens: 300 } });
  assert.equal(state.usage.frontend, 1200);
  assert.equal(state.usage.lead, 300);
  assert.equal(state.tasks[0].tokens, 1200);
});

test('the owner\'s per-role model is passed to the run', () => {
  const { state, o, last } = setup({ tasks: [{ role: 'frontend' }] });
  o.setModel('frontend', 'opus');
  o.tick();
  assert.equal(last('frontend').model, 'opus');
  o.setModel('frontend', '');
  assert.equal(state.models.frontend, undefined);
});

test('lead prompt carries the definition of done', () => {
  const { state, o, last } = setup();
  state.definitionOfDone = 'login works and tests pass';
  o.tick();
  assert.match(last('lead').prompt, /Definition of done: login works and tests pass/);
});

test('goalReached with nothing open pauses the team; with open tasks it does not', async () => {
  const { state, o, last } = setup();
  o.tick();
  await last('lead').resolve(plan([{ title: 'more', description: 'd', role: 'qa' }]).output && { ok: true, output: { summary: 's', newTasks: [{ title: 'more', description: 'd', role: 'qa' }], dropTaskIds: [], goalReached: true } });
  assert.equal(state.status, 'running');
  state.tasks[0].status = 'done';
  state.leadIdle = false;
  o.tick();
  await last('lead').resolve({ ok: true, output: { summary: 'all done', newTasks: [], dropTaskIds: [], goalReached: true } });
  assert.equal(state.status, 'paused');
  assert.equal(state.goalReached, true);
});

test('setDefinitionOfDone wakes the Lead and lifts a goal-reached pause', () => {
  const { state, o, count } = setup();
  Object.assign(state, { status: 'paused', goalReached: true, leadIdle: true });
  o.setDefinitionOfDone('also dark mode');
  assert.equal(state.dodChanged, true);
  assert.equal(state.status, 'running');
  assert.equal(state.goalReached, false);
  assert.equal(count('lead'), 1);
});

test('sendMessage @role creates an isolated direct task without waking the Lead or passing global Goal', () => {
  const { state, o, last, count } = setup();
  state.leadIdle = true;
  const r = o.sendMessage('@frontend make the header sticky');
  assert.equal(r.routed, 'frontend');
  assert.equal(r.taskId, 1);
  assert.equal(count('lead'), 0);
  assert.equal(count('frontend'), 1);
  assert.equal(state.messages.length, 0);
  assert.equal(state.tasks[0].isolated, true);
  assert.equal(state.tasks[0].complexity, 'small');
  assert.match(last('frontend').prompt, /make the header sticky/);
  assert.doesNotMatch(last('frontend').prompt, /build a todo app/);
  assert.equal(last('frontend').suggestedModel, 'haiku');
  assert.equal(last('frontend').effort, 'low');
});

test('task with explicit context and files isolates worker prompt from global Goal', () => {
  const { o, last } = setup({
    tasks: [{ role: 'backend', title: 'Add health route', description: 'Return 200 ok', files: ['src/daemon.js'], context: 'Health check for local daemon only', complexity: 'small' }],
  });
  o.tick();
  const w = last('backend');
  assert.match(w.prompt, /Context: Health check for local daemon only/);
  assert.match(w.prompt, /Focus files[\s\S]*src\/daemon\.js/);
  assert.doesNotMatch(w.prompt, /build a todo app/);
  assert.equal(w.suggestedModel, 'haiku');
  assert.equal(w.effort, 'low');
});

test('complexity routing escalates small task from haiku/low to sonnet/high on retry or review rejection', async () => {
  const { o, last } = setup({ tasks: [{ role: 'backend', complexity: 'small' }] });
  o.tick();
  assert.equal(last('backend').suggestedModel, 'haiku');
  assert.equal(last('backend').effort, 'low');
  await last('backend').resolve(failed);
  assert.equal(last('backend').suggestedModel, 'sonnet');
  assert.equal(last('backend').effort, 'high');
});

test('reviewer routes small diffs to haiku/low zero-tool mode and round 2+ to sonnet/medium with tools', async () => {
  const { state, o, last } = setup({ tasks: [{ role: 'frontend' }] });
  o.tick();
  await last('frontend').resolve(done()); // 20 lines <= 80
  assert.equal(last('reviewer').suggestedModel, 'haiku');
  assert.equal(last('reviewer').effort, 'low');
  assert.equal(last('reviewer').noTools, true);
  assert.equal(last('reviewer').maxToolCalls, 0);
  assert.equal(state.stats.zeroToolReviews, 1);
  await last('reviewer').resolve(review(false, 'needs fix'));
  // retry prompt includes prior branch changes so the worker skips git diff discovery
  assert.match(last('frontend').prompt, /Your existing changes on this branch/);
  await last('frontend').resolve(done()); // round 2 review
  assert.equal(last('reviewer').suggestedModel, 'sonnet');
  assert.equal(last('reviewer').effort, 'medium');
  assert.equal(last('reviewer').noTools, false);
  assert.equal(last('reviewer').maxToolCalls, 20);
});

test('direct isolated task auto-extracts existing repo files and does not wake Lead when finished', async () => {
  const { state, o, last, count, folder } = setup();
  const w0 = gitModule.taskWorktree(folder, 99);
  fs.mkdirSync(path.join(w0, 'src'), { recursive: true });
  fs.writeFileSync(path.join(w0, 'src/app.js'), 'export const x = 1;\n');
  gitModule.commitAll(w0, 'seed');
  gitModule.mergeTask(folder, 99, 'seed');
  gitModule.removeTaskWorktree(folder, 99);
  state.leadIdle = true;

  const r = o.sendMessage('@frontend update src/app.js spacing');
  assert.equal(r.routed, 'frontend');
  assert.deepEqual(state.tasks[0].files, ['src/app.js']);
  assert.match(last('frontend').prompt, /Focus files[\s\S]*src\/app\.js/);
  assert.equal(count('lead'), 0);
  await last('frontend').resolve(done(), { change: ['src/app.js', 'export const x = 2;\n'] });
  assert.equal(state.tasks[0].status, 'done');
  assert.equal(state.leadIdle, true); // isolated task completion does NOT wake Lead
  assert.equal(count('lead'), 0);
  assert.equal(state.stats.directTasks, 1);
  assert.equal(state.stats.trivialMerges, 1);
});

test('pre-review conflict check skips Reviewer when branch already conflicts with agentherd', async () => {
  const { state, o, last, count, folder } = setup({ tasks: [{ role: 'frontend' }, { role: 'backend' }] });
  const w0 = gitModule.taskWorktree(folder, 99);
  fs.writeFileSync(path.join(w0, 'shared.js'), 'line\n'.repeat(25));
  gitModule.commitAll(w0, 'seed');
  gitModule.mergeTask(folder, 99, 'seed');
  gitModule.removeTaskWorktree(folder, 99);

  o.tick();
  await last('frontend').resolve(done(), { change: ['shared.js', 'front\n'.repeat(25)] });
  await last('reviewer').resolve(review(true));
  assert.equal(state.tasks[0].status, 'done');
  const revBefore = count('reviewer');
  state.status = 'paused';
  await last('backend').resolve(done(), { change: ['shared.js', 'back\n'.repeat(25)] });
  assert.equal(count('reviewer'), revBefore); // Reviewer never called for conflicting branch!
  assert.equal(state.tasks[1].status, 'backlog');
  assert.equal(state.stats.conflictPreempts, 1);
  assert.match(state.tasks[1].notes[0], /merge conflict/);
});

test('lead prompt caps done history, omits empty sections, and passes runBudgetUsd', () => {
  const tasks = Array.from({ length: 20 }, (_, i) => ({ role: 'backend', title: `Done task ${i + 1}` }));
  const { state, o, last } = setup({ tasks });
  for (const t of state.tasks) t.status = 'done';
  o.setRunBudget(0.4);
  o.tick();
  const p = last('lead').prompt;
  assert.match(p, /\(\+5 earlier completed tasks\)/);
  assert.doesNotMatch(p, /Done task 1\b/);
  assert.match(p, /Done task 20/);
  assert.doesNotMatch(p, /Blocked tasks/);
  assert.doesNotMatch(p, /Follow-ups proposed/);
  assert.equal(last('lead').effort, 'low');
  assert.equal(last('lead').maxBudgetUsd, 0.4);
});

test('fail-first: code change without testCommand goes back with a note', async () => {
  const { state, o, last } = setup({ tasks: [{ role: 'backend' }] });
  o.tick();
  await last('backend').resolve(done({ testCommand: undefined }));
  const t = state.tasks[0];
  assert.equal(t.attempts, 1);
  assert.match(t.notes[0], /no testCommand/);
  assert.match(last('backend').prompt, /no testCommand/);
});

test('fail-first: a passing check sends the task to review with the result; a failing one retries', async () => {
  const seen = [];
  let result = { ok: true };
  const verify = async (cwd, cmd) => { seen.push(cmd); return result; };
  const { state, o, last } = setup({ tasks: [{ role: 'backend' }], verify });
  o.tick();
  await last('backend').resolve(done({ testCommand: 'node --test test/x.test.js' }));
  await flush();
  assert.deepEqual(seen, ['node --test test/x.test.js']);
  assert.equal(state.tasks[0].status, 'review');
  assert.match(last('reviewer').prompt, /fails without it/);

  const { state: s2, o: o2, last: last2 } = setup({ tasks: [{ role: 'frontend' }], verify });
  result = { ok: false, note: 'test check: also passes without your change' };
  o2.tick();
  await last2('frontend').resolve(done({ testCommand: 'npm test' }));
  await flush();
  assert.equal(s2.tasks[0].attempts, 1);
  assert.match(s2.tasks[0].notes[0], /also passes/);
  assert.equal(s2.tasks[0].verifying, false);
});

test('fail-first: qa and docs/tests-only changes skip the check; an exemption reaches the reviewer', async () => {
  const verify = () => { throw new Error('should not run'); };
  const { state, o, last } = setup({ tasks: [{ role: 'qa' }, { role: 'backend' }], verify });
  o.tick();
  await last('qa').resolve(done({ testCommand: undefined }));
  assert.equal(state.tasks[0].status, 'review');
  await last('backend').resolve(done({ testCommand: 'none: CSS only' }));
  assert.equal(state.tasks[1].status, 'review');
  assert.match(state.tasks[1].testCheck, /CSS only/);
});

test('weakened tests: a tests-only change that drops assertions is reviewed, not auto-merged', async () => {
  const { state, o, last } = setup({ tasks: [{ role: 'qa' }] });
  const main = gitModule.mainWorktreePath(state.folder);
  fs.mkdirSync(path.join(main, 'test'));
  fs.writeFileSync(path.join(main, 'test', 'a.test.js'), 'assert.equal(a, 1);\nassert.equal(b, 2);\n');
  gitModule.commitAll(main, 'tests');
  o.tick();
  await last('qa').resolve(done(), { change: ['test/a.test.js', 'assert.equal(a, 1);\n'] });
  assert.equal(state.tasks[0].status, 'review');
  assert.match(last('reviewer').prompt, /Weakened tests detected[\s\S]*1 fewer assertion/);
});

test('failure ids: a failure another task is blocked on blocks at once; the Lead sees the shared id', async () => {
  const { state, o, last, count } = setup({ tasks: [{ role: 'frontend' }, { role: 'backend' }] });
  o.tick();
  await last('frontend').resolve({ ok: false, error: 'stopped: exceeded tool call cap (40)' });
  await last('frontend').resolve({ ok: false, error: 'stopped: exceeded tool call cap (65)' });
  assert.equal(state.tasks[0].status, 'blocked');
  const fp = state.tasks[0].lastFailure;
  // T2 hits the cause T1 is already blocked on: blocked after its first failure, not retried
  await last('backend').resolve({ ok: false, error: 'stopped: exceeded tool call cap (20)' });
  assert.equal(state.tasks[1].status, 'blocked');
  assert.equal(state.tasks[1].attempts, 1);
  assert.equal(state.tasks[1].lastFailure, fp);
  assert.equal(count('backend'), 1);
  await last('lead').resolve(plan()); // the Lead that started before anything was blocked
  state.leadIdle = false;
  o.tick();
  const p = last('lead').prompt;
  assert.match(p, new RegExp(`T1 .*\\[${fp}\\]`));
  assert.match(p, /share one cause/);
});

test('rules: rejections reach the Lead, its rules land in .agentherd/rules.md and in worker/reviewer prompts', async () => {
  const { state, o, last } = setup({ tasks: [{ role: 'frontend' }, { role: 'backend' }] });
  o.tick();
  await last('lead').resolve(plan());
  await last('frontend').resolve(done());
  await last('reviewer').resolve(review(false, 'uses var instead of const'));
  state.leadIdle = false;
  o.tick();
  assert.match(last('lead').prompt, /Recent reviewer rejections[\s\S]*uses var instead of const/);
  await last('lead').resolve({ ok: true, output: { summary: 'ok', newTasks: [], dropTaskIds: [], goalReached: false, rules: ['Use const, never var'] } });
  assert.equal(fs.readFileSync(path.join(state.folder, '.agentherd', 'rules.md'), 'utf8'), '- Use const, never var\n');
  assert.ok(state.rejections.every((r) => !r.fresh));
  await last('backend').resolve(done());
  assert.match(last('reviewer').prompt, /Team rules \(reject violations\):\n- Use const, never var/);
  await last('frontend').resolve(failed);
  assert.match(last('frontend').prompt, /Team rules \(follow these\):\n- Use const, never var/);
});

test('cheap-model counter: gemini tiers by suffix, not by the "mini" in gemini', () => {
  for (const m of ['haiku', 'gemini-4-neon-low', 'gpt-4o-mini', 'gemini-2.5-flash']) assert.ok(CHEAP_MODEL.test(m), m);
  for (const m of ['sonnet', 'gemini-4-neon-medium', 'gemini-4-neon-high', 'opus']) assert.ok(!CHEAP_MODEL.test(m), m);
});

test('hold: an update waiting to restart starts no new agents; idleNow once they finish', async () => {
  const { o, last, count } = setup({ tasks: [{ role: 'frontend' }, { role: 'backend' }], maxAgents: 1 });
  o.tick();
  assert.equal(o.idleNow(), false);
  o.hold(true);
  await last('frontend').resolve(failed);
  o.tick();
  assert.equal(count('backend'), 0);
  assert.equal(o.idleNow(), true);
  o.hold(false);
  assert.ok(o.running.size > 0);
});

test('a failing Lead backs off even with an unread owner message (no 1/s retry loop)', async () => {
  const { state, o, clock, last, count } = setup();
  o.sendMessage('do something');
  await last('lead').resolve({ ok: false, error: 'API Error: 500' });
  o.tick(); o.tick();
  assert.equal(count('lead'), 1);
  assert.equal(state.messages.at(-1).read, false);
  clock.t += 31_000;
  o.tick();
  assert.equal(count('lead'), 2);
  await last('lead').resolve({ ok: false, error: 'API Error: 500' });
  clock.t += 31_000;
  o.tick();
  assert.equal(count('lead'), 2); // second failure: 1 min
  clock.t += 30_000;
  o.tick();
  assert.equal(count('lead'), 3);
});

// the owner's checkout (the project folder itself) gets a commit the team has not seen
function ownerCommit(folder, file, body) {
  fs.writeFileSync(path.join(folder, file), body);
  execFileSync('git', ['add', '-A'], { cwd: folder });
  execFileSync('git', ['-c', 'user.name=o', '-c', 'user.email=o@o', 'commit', '-qm', `owner: ${file}`], { cwd: folder });
}

test('sync: the owner\'s new commits flow into agentherd before work starts', () => {
  const { state, o } = setup({ status: 'running' });
  ownerCommit(state.folder, 'owner.txt', 'mine\n');
  o.tick();
  assert.ok(fs.existsSync(path.join(gitModule.mainWorktreePath(state.folder), 'owner.txt')));
  assert.ok(state.activity.some((a) => /brought 1 new commit from/.test(a.text)));
});

test('sync: a conflict becomes a task; markers and a failing suite keep it open; resolved, it merges', async () => {
  let pass = { ok: false, note: 'test check: suite fails' };
  const { state, o, last } = setup({ verifyPasses: async () => pass });
  const main = gitModule.mainWorktreePath(state.folder);
  fs.writeFileSync(path.join(main, 'a.txt'), 'team\n');
  gitModule.commitAll(main, 'team change');
  ownerCommit(state.folder, 'a.txt', 'owner\n');
  o.tick();
  const t = state.tasks.find((x) => x.sync);
  assert.ok(t, 'a resolve task');
  assert.deepEqual(t.files, ['a.txt']);
  const w = last(t.role);
  assert.match(fs.readFileSync(path.join(w.cwd, 'a.txt'), 'utf8'), /<<<<<<< /);
  // 1) still has markers
  await w.resolve(done({ testCommand: 'npm test' }), { change: false });
  assert.match(t.notes.at(-1), /conflict markers are still in: a.txt/);
  // 2) resolved, but the suite fails
  const w2 = last(t.role);
  fs.writeFileSync(path.join(w2.cwd, 'a.txt'), 'team\nowner\n');
  await w2.resolve(done({ testCommand: 'npm test' }), { change: false });
  await flush();
  assert.match(t.notes.at(-1), /suite fails/);
  assert.equal(t.status, 'blocked'); // attempts: 2
  // 3) the owner restarts it; resolved and green: merged, agentherd now holds both sides
  pass = { ok: true };
  o.restartTask(t.id);
  const w3 = last(t.role);
  fs.writeFileSync(path.join(w3.cwd, 'a.txt'), 'team\nowner\n');
  await w3.resolve(done({ testCommand: 'npm test' }), { change: false });
  await flush();
  assert.equal(t.status, 'done');
  assert.equal(fs.readFileSync(path.join(main, 'a.txt'), 'utf8'), 'team\nowner\n');
  assert.equal(Number(execFileSync('git', ['rev-list', '--count', `agentherd..HEAD`], { cwd: state.folder, encoding: 'utf8' })), 0);
});

test('reset after a run: fresh state, no stale task-1 branch or activity', async () => {
  const { folder, state, o, last } = setup({ tasks: [{ role: 'frontend' }] });
  o.tick();
  await last('frontend').resolve(done());
  assert.equal(state.tasks[0].status, 'review');
  const git = (...a) => execFileSync('git', a, { cwd: folder, encoding: 'utf8' }).trim();
  const staleSha = git('rev-parse', 'task-1');
  assert.ok(state.activity.length > 0);
  // reset as documented in the README
  o.stopAll();
  fs.rmSync(path.join(folder, '.agentherd'), { recursive: true });
  git('worktree', 'prune');
  git('branch', '-D', 'agentherd');
  gitModule.prepareRepo(folder);
  const fresh = createState(folder, { goal: 'again', existingCode: false });
  assert.equal(fresh.tasks.length, 0);
  assert.equal(fresh.activity.length, 0);
  assert.equal(git('branch', '--list', 'task-*'), '');
  addTask(fresh, { title: 'new', description: 'do it', role: 'frontend', createdBy: 'test' });
  fresh.status = 'running';
  const o2 = createOrchestrator(fresh, { run: () => ({ promise: new Promise(() => {}), kill() {} }) });
  o2.tick();
  assert.equal(fresh.tasks[0].status, 'in_progress');
  assert.equal(fresh.tasks[0].branch, 'task-1');
  assert.notEqual(git('rev-parse', 'task-1'), staleSha);
  assert.equal(git('rev-parse', 'task-1'), git('rev-parse', 'agentherd'));
  assert.ok(fresh.activity.every((a) => a.text !== 'did it'));
});

test('a model picked for all agents is used by every role; a per-agent pick still wins', () => {
  const { state, o, last } = setup({ tasks: [{ role: 'frontend' }, { role: 'backend' }], status: 'paused' });
  o.setGlobalModel('claude-sonnet-5-5-high');
  o.setModel('backend', 'gemini-4-neon-low');
  state.status = 'running';
  o.tick();
  assert.equal(last('frontend').model, 'claude-sonnet-5-5-high');
  assert.equal(last('lead').model, 'claude-sonnet-5-5-high');
  assert.equal(last('backend').model, 'gemini-4-neon-low');
  o.setGlobalModel('');
  assert.equal(state.globalModel, undefined);
});

test('picking another model or provider ends a usage-limit pause at once', async () => {
  const { state, o, last, count } = setup({ tasks: [{ role: 'qa' }] });
  o.tick();
  await last('qa').resolve({ ok: false, limit: true });
  assert.equal(state.status, 'limited');
  assert.equal(count('qa'), 1);
  o.setGlobalModel('claude-sonnet-5-5-medium');
  assert.equal(state.status, 'running');
  assert.equal(state.resumeAt, null);
  assert.equal(count('qa'), 2);
  assert.equal(last('qa').model, 'claude-sonnet-5-5-medium');

  await last('qa').resolve({ ok: false, limit: true });
  assert.equal(state.status, 'limited');
  o.providerChanged(false);
  assert.equal(state.status, 'running');
});

test('switching between claude and agy clears model picks that belong to the old CLI', () => {
  const { state, o } = setup();
  o.setGlobalModel('sonnet');
  o.setModel('qa', 'haiku');
  o.providerChanged(false); // same CLI family: picks stay
  assert.equal(state.globalModel, 'sonnet');
  assert.equal(state.models.qa, 'haiku');
  o.providerChanged(true);
  assert.equal(state.globalModel, undefined);
  assert.deepEqual(state.models, {});
});

test('worker screenshots are kept for the dashboard and the reviewer gets tools to Read them', async () => {
  const { state, o, last } = setup({ tasks: [{ role: 'frontend' }] });
  o.tick();
  const w = last('frontend');
  fs.mkdirSync(path.join(w.cwd, '.agentherd-shots'));
  fs.writeFileSync(path.join(w.cwd, '.agentherd-shots', 'home-desktop.png'), 'png');
  fs.writeFileSync(path.join(w.cwd, '.agentherd-shots', '../evil.png'), 'x'); // outside the folder: ignored
  await w.resolve(done()); // 20 lines: normally a zero-tool review
  assert.deepEqual(state.tasks[0].shots, ['home-desktop.png']);
  assert.ok(fs.existsSync(path.join(state.folder, '.agentherd', 'shots', 'T1', 'home-desktop.png')));
  assert.ok(!gitModule.changeStats(w.cwd).some((f) => f.file.includes('agentherd-shots'))); // never committed
  const r = last('reviewer');
  assert.equal(r.noTools, false);
  assert.match(r.prompt, /\.agentherd-shots\/home-desktop\.png/);
});

const leadOut = (extra = {}) => ({ ok: true, output: { summary: 's', newTasks: [], dropTaskIds: [], goalReached: false, ...extra } });

test('the Lead can ask the owner; the next message to the Lead answers it', async () => {
  const { state, o, last } = setup();
  o.tick();
  await last('lead').resolve(leadOut({ question: 'Dark or light theme first?' }));
  assert.equal(state.question.text, 'Dark or light theme first?');
  o.sendMessage('dark');
  assert.equal(state.question, null);
  assert.match(state.messages.at(-1).text, /Answer to your question "Dark or light theme first\?": dark/);
  assert.match(last('lead').prompt, /Answer to your question/);
});

test('@designer creates a direct designer task', () => {
  const { state, o } = setup();
  assert.equal(o.sendMessage('@designer tighten the header spacing').routed, 'designer');
  assert.equal(state.tasks.at(-1).role, 'designer');
});

test('brief phase: only research/design tasks until the owner approves, then the brief DoD applies', async () => {
  const { state, o, last } = setup();
  state.phase = 'brief';
  o.tick();
  assert.match(last('lead').prompt, /Kickoff phase/);
  await last('lead').resolve(leadOut({ newTasks: [
    { title: 'Write the brief', description: 'd', role: 'researcher' },
    { title: 'Build the login page', description: 'd', role: 'frontend' },
  ], goalReached: true }));
  assert.deepEqual(state.tasks.map((t) => t.role), ['researcher']);
  assert.equal(state.status, 'running'); // goalReached means nothing before the build
  o.sendMessage('looks good, go');
  await last('lead').resolve(leadOut({ briefApproved: true, definitionOfDone: 'login works', newTasks: [{ title: 'Build the login page', description: 'd', role: 'frontend' }] }));
  assert.equal(state.phase, 'build');
  assert.equal(state.definitionOfDone, 'login works');
  assert.ok(state.tasks.some((t) => t.role === 'frontend'));
});

test('with a definition of done, acceptance tests decide whether the goal is reached', async () => {
  let pass = false;
  const ran = [];
  const { state, o, last } = setup({ verifyPasses: async (dir, cmd) => { ran.push(cmd); return pass ? { ok: true } : { ok: false, note: 'login test fails' }; } });
  state.definitionOfDone = 'login works';
  o.tick();
  await last('lead').resolve(leadOut({ goalReached: true }));
  assert.notEqual(state.status, 'paused');
  const acc = state.tasks.find((t) => t.acceptance);
  assert.equal(acc.role, 'qa');
  // QA writes the tests and names their command; it is kept once the task merges
  o.tick();
  await last('qa').resolve(done({ testCommand: 'npx playwright test tests/acceptance' }));
  await last('reviewer').resolve(review(true));
  assert.equal(state.acceptance.command, 'npx playwright test tests/acceptance');
  // failing: the Lead gets the failure and plans again
  o.tick();
  await last('lead').resolve(leadOut({ goalReached: true }));
  await flush();
  assert.deepEqual(ran, ['npx playwright test tests/acceptance']);
  assert.notEqual(state.status, 'paused');
  assert.match(state.acceptance.failure, /login test fails/);
  assert.match(last('lead').prompt, /acceptance tests fail/);
  // passing: paused with the goal reached
  pass = true;
  await last('lead').resolve(leadOut({ goalReached: true }));
  await flush();
  assert.equal(state.status, 'paused');
  assert.equal(state.goalReached, true);
});

test('lead dropping an in_progress task or returning pause: true kills running agents', async () => {
  const { state, o, calls, last } = setup({ tasks: [{ role: 'backend' }, { role: 'frontend' }] });
  o.tick();
  const backendRun = calls.find((c) => c.role === 'backend');
  const frontendRun = calls.find((c) => c.role === 'frontend');
  assert.ok(backendRun && frontendRun);
  // Lead drops backend's in_progress task (T1) and pauses the team
  await last('lead').resolve({ ok: true, output: { summary: 'stopping as requested', newTasks: [], dropTaskIds: [1], goalReached: false, pause: true } });
  assert.equal(backendRun.killed, true);
  assert.equal(frontendRun.killed, true);
  assert.equal(state.status, 'paused');
  assert.equal(o.running.size, 0);
  // T1 was dropped; T2 was recovered cleanly back to backlog
  assert.deepEqual(state.tasks.map((t) => [t.id, t.status]), [[2, 'backlog']]);
});

test('typing "stop" or "pause" as a message immediately pauses and kills running agents without waking Lead', () => {
  const { state, o, calls, count } = setup({ tasks: [{ role: 'backend' }] });
  state.leadIdle = true;
  o.tick();
  const backendRun = calls.find((c) => c.role === 'backend');
  assert.ok(backendRun);
  const r = o.sendMessage('stop');
  assert.equal(r.routed, 'pause');
  assert.equal(backendRun.killed, true);
  assert.equal(state.status, 'paused');
  assert.equal(o.running.size, 0);
  assert.equal(count('lead'), 0);
});
