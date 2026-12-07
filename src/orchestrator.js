import fs from 'node:fs';
import path from 'node:path';
import * as gitModule from './git.js';
import { ROLES } from './roles.js';
import { runAgent } from './runner.js';
import { activeProvider, loadProviders } from './providers.js';
import { addTask, saveState, log } from './store.js';
import { failFirst, fingerprint, passes, restoreWorktree, weakenedTests } from './verify.js';

const WORKERS = Object.values(ROLES).filter((r) => r.kind === 'worker').map((r) => r.id);
const WORKER_SET = new Set(WORKERS);
const OPEN = ['backlog', 'in_progress', 'review'];
const DIFF_CAP = 28_000;
const RETRY_DIFF_CAP = 4_000;
const LIMIT_WAIT = 15 * 60_000;
// changes this small, or only to docs/tests, merge without a review
const TRIVIAL_LINES = 15;
const ZERO_TOOL_REVIEW_LINES = 80;
const LARGE_REVIEW_LINES = 150;
const DONE_PROMPT_CAP = 15;
const NOTE_PROMPT_CAP = 2;
const DOCS_OR_TESTS = /(^|\/)(docs?|tests?|__tests__|spec)\/|\.(md|mdx|rst)$|[._-](test|spec)\.[^/]+$/i;
const DIRECT_MENTION = /^@(designer|frontend|backend|qa|researcher|lead)\b[:,\s-]*(.*)$/is;
// fast/cheap tiers; `-mini` not `mini`, which would match every gemini-* model
export const CHEAP_MODEL = /haiku|-mini\b|\bair\b|fast|flash|k2\.6|kimi-for-coding|-low\b/i;
const REJECTIONS_KEPT = 20;
const TESTED_ROLES = new Set(['designer', 'frontend', 'backend']);
const BRIEF_ROLES = new Set(['researcher', 'designer']); // all that may run before the owner approves the brief
const ACCEPTANCE_TRIES = 3; // failed acceptance runs before the team pauses anyway
const HEAVY_TASK_RE = /\b(refactor|rewrite|redesign|migrate|architect|overhaul|implement full|from scratch)\b/i;

const fmtTask = (t) => `Task T${t.id}: ${t.title}\n${t.description}`;
const list = (items) => (items.length ? items.map((s) => `- ${s}`).join('\n') : '(none)');
const shortTitle = (text) => {
  const first = text.split('\n')[0].trim();
  return first.length > 72 ? first.slice(0, 69).trimEnd() + '…' : first;
};

const MAX_REVIEW_SHOTS = 4; // each image costs ~1-2k reviewer tokens

const BRIEF_PHASE = `Kickoff phase: nothing gets built before the owner approves a brief. Plan only researcher/designer tasks:
1. researcher: docs/BRIEF.md (who it is for, the problem, core features split into MVP and later, main screens and flows, platforms, tech stack with reasons and the alternatives considered, risks, open questions, and a proposed definition of done as checkable points); needsWeb=true.
2. once that is done, designer: docs/DESIGN.md (visual direction, 2-3 reference styles, palette, type, layout of each main screen and its states).
When both are done, ask the owner via "question" to approve: summarize the brief in 3-5 lines and name the stack. When the owner approves (or says to skip the brief), set briefApproved=true, return the brief's definition of done in "definitionOfDone", and plan the build. If they ask for changes, plan a revision and ask again.`;

const ACCEPTANCE_TASK = {
  title: 'Write acceptance tests for the definition of done',
  role: 'qa',
  complexity: 'large',
  description: 'Turn each point of the definition of done into an automated end-to-end check under tests/acceptance/ (Playwright for web UI, CLI or API tests otherwise), kept out of the default test suite. ' +
    'In docs/ACCEPTANCE.md list every point as automated (test name) or manual-only (why it cannot be automated). Each check must pass when its point is met and fail clearly when not; some may fail now. ' +
    'Return the single command that runs all of them in testCommand.',
};

export function extractMentionedFiles(rootDir, text) {
  const found = [];
  const seen = new Set();
  for (const raw of String(text ?? '').split(/\s+/)) {
    const clean = raw.replace(/^['"`(\[]+|['"`),.;:!?\]>]+$/g, '').replace(/^\.\//, '');
    if (!clean || clean.includes('..') || path.isAbsolute(clean) || seen.has(clean)) continue;
    if (!/[/.]/.test(clean)) continue;
    try {
      const full = path.join(rootDir, clean);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        seen.add(clean);
        found.push(clean);
        if (found.length >= 8) break;
      }
    } catch {}
  }
  return found;
}

export function inferDirectComplexity(text) {
  return text.length >= 180 || HEAVY_TASK_RE.test(text) ? 'medium' : 'small';
}

export function parseMessageTarget(text, explicitRole) {
  const trimmed = String(text ?? '').trim();
  if (explicitRole && (WORKER_SET.has(explicitRole) || explicitRole === 'lead')) {
    return { role: explicitRole, text: trimmed };
  }
  const m = DIRECT_MENTION.exec(trimmed);
  if (m && m[2].trim()) return { role: m[1].toLowerCase(), text: m[2].trim() };
  return { role: 'lead', text: trimmed };
}

const DEFAULT_STATS = () => ({
  directTasks: 0, trivialMerges: 0, zeroToolReviews: 0,
  haikuRuns: 0, sonnetRuns: 0, conflictPreempts: 0, loopsStopped: 0,
});

export function createOrchestrator(state, { run = runAgent, onChange = () => {}, now = Date.now, git = gitModule, providers = loadProviders(state.folder), verify = failFirst, verifyPasses = passes } = {}) {
  state.leadIdle ??= false;
  state.provider ??= 'antigravity';
  state.proposals ??= [];
  state.usage ??= {};
  state.usageDetail ??= {};
  state.models ??= {};
  state.rejections ??= [];
  state.stats = { ...DEFAULT_STATS(), ...(state.stats ?? {}) };
  const running = new Map();
  let held = false; // an agentHerd update is waiting for the running agents to finish
  let lastSync = -Infinity;
  const SYNC_EVERY = 60_000;

  // Keep agentherd on top of the owner's branch; a conflict becomes a task for the team.
  function syncOwner() {
    if (now() - lastSync < SYNC_EVERY || !git.syncFromOwner) return;
    lastSync = now();
    if (state.tasks.some((t) => t.sync && t.status !== 'done')) return; // one resolution at a time
    let r;
    try { r = git.syncFromOwner(state.folder); } catch (e) { return emit('agentHerd', `could not bring in your branch's new commits: ${e.message}`); }
    if (r.ok) {
      if (r.merged) emit('agentHerd', `brought ${r.behind} new commit${r.behind === 1 ? '' : 's'} from ${r.branch} into the team's branch (${r.commit})`);
      return;
    }
    const task = addTask(state, {
      title: `Resolve conflicts merging ${r.branch} into the team's work`,
      description: `Your branch already merges ${r.branch} (the owner's newest code) into agentherd; the conflict markers are committed in: ${r.files.join(', ')}. ` +
        `Resolve every conflict so both sides' changes survive (the owner's commits and the team's work), remove all markers, run the project's FULL test suite and return its command in testCommand. Do not drop either side's features.`,
      role: 'backend', createdBy: 'agentHerd', files: r.files, complexity: 'large',
    });
    task.sync = r.branch;
    try { git.conflictTaskWorktree(state.folder, task.id, r.branch); } catch (e) { task.notes.push(`could not prepare the merge: ${e.message}`); }
    emit('agentHerd', `${r.branch} has ${r.behind} new commit${r.behind === 1 ? '' : 's'} that conflict with the team's work in ${r.files.join(', ')}; T${task.id} resolves them`);
  }

  const emit = (agent, text) => { log(state, agent, text); saveState(state); onChange(); };
  const name = (role) => ROLES[role].name;
  const free = (role) => running.size < state.maxAgents && !running.has(role);
  const key = (title) => String(title).trim().toLowerCase();
  const addNew = (tasks = [], createdBy) => {
    for (const { title, description, role, files, context, complexity, needsWeb } of tasks) {
      if (state.tasks.some((t) => t.status !== 'done' && key(t.title) === key(title))) continue;
      addTask(state, { title, description, role, createdBy, files, context, complexity, needsWeb });
    }
  };
  // only the Lead creates tasks; follow-ups from the others wait in its next prompt
  const propose = (tasks = [], by) => { for (const t of tasks) state.proposals.push({ ...t, by }); };

  const idle = (role) => { state.agents[role] = { status: 'idle', taskId: null }; };
  const settle = (task, blocked, otherwise) => {
    task.status = blocked ? 'blocked' : otherwise;
    if (blocked) state.leadIdle = false;
  };
  // The same failure twice, or one another task is already blocked on, will not go away by retrying:
  // block now and let the Lead plan one fix for the whole group.
  const repeatFailure = (task, msg) => {
    const fp = fingerprint(msg);
    task.failures ??= {};
    task.failures[fp] = (task.failures[fp] ?? 0) + 1;
    task.lastFailure = fp;
    return task.failures[fp] >= 2 || state.tasks.some((t) => t !== task && t.status === 'blocked' && t.lastFailure === fp);
  };
  // a crashed run, or a git error around it: counts against the task's attempts
  const failTask = (role, task, msg, otherwise) => {
    task.reviewing = false;
    task.attempts++;
    task.notes.push(msg ?? 'run failed');
    const again = repeatFailure(task, task.notes.at(-1));
    settle(task, task.attempts >= 2 || again, otherwise);
    emit(name(role), `T${task.id} failed (${task.status}, ${task.lastFailure}): ${task.notes.at(-1)}`);
  };
  // the per-project rules file: the Lead distills repeat rejections into it; the owner may edit it
  const rulesFile = () => path.join(state.folder, '.agentherd', 'rules.md');
  const readRules = () => { try { return fs.readFileSync(rulesFile(), 'utf8').trim(); } catch { return ''; } };
  const writeRules = (rules) => {
    const text = rules.map((r) => String(r).trim()).filter(Boolean).slice(0, 12).map((r) => `- ${r.replace(/^- /, '')}`).join('\n');
    if (text === readRules()) return;
    fs.mkdirSync(path.dirname(rulesFile()), { recursive: true });
    fs.writeFileSync(rulesFile(), text + '\n');
    emit(name('lead'), `updated team rules (.agentherd/rules.md):\n${text}`);
  };
  let leadFailures = 0, leadRetryAt = 0;
  const failLead = (msg) => {
    state.leadIdle = true; // don't respawn a failing Lead in a tight loop
    // an unread owner message wakes the Lead past leadIdle, so back off by time too: 30 s, 1, 2 … 15 min
    leadRetryAt = now() + Math.min(30_000 * 2 ** leadFailures++, 15 * 60_000);
    emit(name('lead'), `planning failed: ${msg}`);
  };

  // Pick cost-effective model, effort & tool cap per task; escalates automatically on retry/rejection.
  function workerRouting(role, task) {
    const escalated = (task.attempts ?? 0) > 0 || (task.reviewRounds ?? 0) > 0;
    if (role === 'researcher') {
      return {
        suggestedModel: escalated ? 'sonnet' : 'haiku',
        effort: escalated ? 'medium' : (task.complexity === 'large' ? 'medium' : 'low'),
        maxToolCalls: task.complexity === 'large' || escalated ? 35 : 20,
      };
    }
    if (task.complexity === 'small' && !escalated) return { suggestedModel: 'haiku', effort: 'low', maxToolCalls: 20 };
    if (task.complexity === 'large' || escalated) return { suggestedModel: 'sonnet', effort: 'high', maxToolCalls: 65 };
    return { suggestedModel: 'sonnet', effort: 'medium', maxToolCalls: 40 };
  }

  function reviewerRouting(totalLines, truncated, task) {
    const round = task.reviewRounds ?? 0;
    if (!truncated && totalLines <= ZERO_TOOL_REVIEW_LINES && round === 0) {
      return { suggestedModel: 'haiku', effort: 'low', noTools: true, maxToolCalls: 0 };
    }
    const heavy = totalLines > LARGE_REVIEW_LINES || round > 0;
    return heavy
      ? { suggestedModel: 'sonnet', effort: 'medium', noTools: false, maxToolCalls: 20 }
      : { suggestedModel: 'haiku', effort: 'low', noTools: false, maxToolCalls: 20 };
  }

  // prepare() may throw (git); onFail(msg) handles both start errors and result-handling errors
  function start(role, task, text, prepare, onResult, onFail) {
    const entry = { taskId: task?.id ?? null };
    try {
      const { prompt, cwd, suggestedModel, effort, needsWeb, noTools, maxToolCalls } = prepare();
      // tool-use lines are feed-only: push them, skip the disk write (the next real event saves)
      const h = run({
        role: ROLES[role], prompt, cwd,
        model: state.models[role] || state.globalModel || undefined,
        suggestedModel, effort, needsWeb, noTools, maxToolCalls,
        maxBudgetUsd: state.runBudgetUsd,
        provider: activeProvider(state, providers),
        onActivity: (a) => { log(state, name(role), a); onChange(); },
      });
      entry.kill = h.kill;
      running.set(role, entry);
      state.agents[role] = { status: 'working', taskId: entry.taskId };
      emit(name(role), text);
      h.promise.then((res) => {
        if (running.get(role) !== entry) return; // stopped by stopAll; recover() already reset the task
        running.delete(role);
        idle(role);
        const used = res.usedModel || state.models[role] || state.globalModel || suggestedModel || ROLES[role].model;
        if (CHEAP_MODEL.test(String(used))) state.stats.haikuRuns++;
        else if (used) state.stats.sonnetRuns++;
        if (res.loopStopped) state.stats.loopsStopped++;
        if (res.usage) {
          state.usage[role] = (state.usage[role] ?? 0) + res.usage.tokens;
          const d = (state.usageDetail[role] ??= { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, costUsd: 0 });
          d.input += res.usage.input ?? 0;
          d.cacheRead += res.usage.cacheRead ?? 0;
          d.cacheWrite += res.usage.cacheWrite ?? 0;
          d.output += res.usage.output ?? 0;
          if (typeof res.usage.costUsd === 'number') d.costUsd += res.usage.costUsd;
          if (task) {
            task.tokens = (task.tokens ?? 0) + res.usage.tokens;
            if (typeof res.usage.costUsd === 'number') task.costUsd = (task.costUsd ?? 0) + res.usage.costUsd;
          }
        }
        try {
          if (res.limit) {
            if (task) { task.status = role === 'reviewer' ? 'review' : 'backlog'; task.reviewing = false; }
            state.status = 'limited';
            state.resumeAt = res.resumeAt ?? now() + LIMIT_WAIT;
            emit(name(role), res.resumeAt
              ? `hit the usage limit; pausing until ${new Date(res.resumeAt).toLocaleTimeString()}`
              : 'hit the usage limit; pausing for 15 min');
          } else onResult(res);
        } catch (e) {
          onFail(`orchestrator error: ${e.message}`);
        }
        tick();
      });
    } catch (e) {
      if (running.get(role) === entry) running.delete(role);
      idle(role);
      onFail(`could not start: ${e.message}`);
    }
  }

  function startReviewer() {
    const task = state.tasks.find((t) => t.status === 'review' && !t.reviewing);
    if (!task || !free('reviewer')) return;
    const reject = (note, text) => {
      task.reviewRounds++;
      task.notes.push(note);
      settle(task, task.reviewRounds >= 3, 'backlog');
      emit(name('reviewer'), `${text} (${task.status}): ${note}`);
    };
    const rejectWork = (note, text) => {
      state.rejections.push({ taskId: task.id, title: task.title, note, fresh: true });
      state.rejections.splice(0, state.rejections.length - REJECTIONS_KEPT);
      if (repeatFailure(task, note)) task.reviewRounds = Math.max(task.reviewRounds, 2); // reject() makes it 3 → blocked
      reject(note, text);
    };
    start('reviewer', task, `reviewing T${task.id}: ${task.title}`, () => {
      const cwd = git.taskWorktree(state.folder, task.id);
      let diff = git.diffVsIntegration(cwd);
      const truncated = diff.length > DIFF_CAP;
      if (truncated) {
        let stat = '';
        try { stat = git.diffStatVsIntegration?.(cwd) || ''; } catch {}
        diff = (stat ? `Changed files:\n${stat}\n\n` : '') + diff.slice(0, DIFF_CAP) + '\n[diff truncated]';
      }
      let totalLines = 0;
      try {
        totalLines = git.changeStats(cwd).reduce((n, f) => n + (Number.isFinite(f.lines) ? f.lines : LARGE_REVIEW_LINES + 1), 0);
      } catch {}
      const routing = reviewerRouting(totalLines, truncated, task);
      const shots = (task.shots ?? []).slice(0, MAX_REVIEW_SHOTS);
      if (shots.length && routing.noTools) Object.assign(routing, { noTools: false, maxToolCalls: shots.length + 2 }); // it has to Read the images
      const { suggestedModel, effort, noTools, maxToolCalls } = routing;
      if (noTools) state.stats.zeroToolReviews++;
      task.reviewing = true;
      const checks = [];
      if (task.testCheck) checks.push(`Test check: ${task.testCheck}`);
      if (shots.length) checks.push(`Screenshots of the result (Read each PNG; reject visible breakage: blank page, overlap, cut-off or unreadable text, broken layout on mobile):\n${list(shots.map((f) => `${git.SHOTS_DIR ?? '.agentherd-shots'}/${f}`))}`);
      if (task.weakened?.length) checks.push(`Weakened tests detected (reject unless the task asks for this):\n${list(task.weakened)}`);
      const rules = readRules();
      if (rules) checks.push(`Team rules (reject violations):\n${rules}`);
      return {
        cwd, suggestedModel, effort, noTools, maxToolCalls,
        prompt: `Review this change.\n\n${fmtTask(task)}\n\n${checks.map((c) => c + '\n\n').join('')}Diff against agentherd:\n${diff || '(empty diff)'}`,
      };
    }, (res) => {
      if (!res.ok) return failTask('reviewer', task, res.error, 'review');
      task.reviewing = false;
      const { approved, notes, newTasks } = res.output;
      propose(newTasks, 'reviewer');
      if (!approved) return rejectWork(notes, `rejected T${task.id}`);
      merge(task, 'reviewer', 'approved and merged', reject);
    }, (msg) => failTask('reviewer', task, msg, 'review'));
  }

  function parkConflict(task, onConflict) {
    // the redo starts fresh from the current agentherd; the previous attempt stays on a side branch
    const kept = `task-${task.id}-conflict-${task.reviewRounds + 1}`;
    git.removeTaskWorktree(state.folder, task.id, { keepBranchAs: kept });
    task.branch = null;
    onConflict(`merge conflict: redo on top of current agentherd (previous attempt kept as branch ${kept})`, `T${task.id} has a merge conflict`);
  }

  // onConflict(note, text) decides what a conflict costs the task (a review round)
  function merge(task, role, verb, onConflict) {
    const m = git.mergeTask(state.folder, task.id, task.title);
    if (m.ok) {
      task.status = 'done';
      task.commit = m.commit;
      if (task.acceptanceCommand) state.acceptance = { command: task.acceptanceCommand, dod: state.definitionOfDone };
      // Direct isolated owner tasks do not wake the Lead just by finishing.
      if (!task.isolated) state.leadIdle = false;
      emit(name(role), `${verb} T${task.id} (${m.commit})`);
      try { git.removeTaskWorktree(state.folder, task.id); } catch {} // merged already; leftovers are harmless
      try { git.deleteConflictBranches(state.folder, [task.id]); } catch {}
      return;
    }
    parkConflict(task, onConflict);
  }

  const trivial = (cwd) => {
    const files = git.changeStats(cwd);
    return files.length > 0 && (files.every((f) => DOCS_OR_TESTS.test(f.file)) || files.reduce((n, f) => n + f.lines, 0) <= TRIVIAL_LINES);
  };

  // A conflict resolution: no markers left and the full suite passes, then it merges without a review
  // (its diff is mostly the owner's own commits).
  function finishSync(role, task, cwd, testCommand) {
    const left = git.conflictMarkers(cwd);
    if (left.length) return failTask(role, task, `conflict markers are still in: ${left.join(', ')}`, 'backlog');
    const cmd = String(testCommand ?? '').trim();
    if (!cmd || /^none\b/i.test(cmd)) return failTask(role, task, 'run the full test suite and return its command in testCommand', 'backlog');
    task.verifying = true;
    emit('agentHerd', `T${task.id}: running \`${cmd}\` on the merged code`);
    verifyPasses(cwd, cmd)
      .then((r) => r, (e) => ({ ok: false, note: `test check error: ${e.message}` }))
      .then((r) => {
        task.verifying = false;
        if (task.status !== 'in_progress') return;
        if (!r.ok) return failTask(role, task, r.note, 'backlog');
        merge(task, role, `resolved the conflicts with ${task.sync} (\`${cmd}\` passes) and merged`, (note, text) => {
          task.reviewRounds++;
          task.notes.push(note);
          settle(task, task.reviewRounds >= 3, 'backlog');
          emit(name(role), `${text} (${task.status}): ${note}`);
        });
      })
      .catch((e) => failTask(role, task, `orchestrator error: ${e.message}`, 'backlog'))
      .finally(() => { saveState(state); onChange(); tick(); });
  }

  function startWorker(role) {
    const task = state.tasks.find((t) => t.status === 'backlog' && t.role === role && !t.verifying);
    if (!task) return;
    let cwd;
    start(role, task, `working on T${task.id}: ${task.title}`, () => {
      cwd = task.sync ? git.conflictTaskWorktree(state.folder, task.id, task.sync) : git.taskWorktree(state.folder, task.id);
      task.status = 'in_progress';
      task.branch = `task-${task.id}`;
      // Isolate context: direct owner tasks or tasks with explicit context do not drag along the global project Goal.
      const parts = [];
      if (task.isolated) {
        parts.push('Direct task from the product owner (isolated context; focus only on this request):');
      } else if (task.context) {
        parts.push(`Context: ${task.context}`);
      } else {
        parts.push(state.dodChanged ? `Project background: ${state.goal}` : `Goal: ${state.goal}`);
      }
      parts.push(fmtTask(task));
      const rules = readRules();
      if (rules) parts.push(`Team rules (follow these):\n${rules}`);
      if (task.files?.length) {
        parts.push(`Focus files (start here; avoid scanning unrelated files):\n${list(task.files)}`);
      }
      if (task.notes.length) {
        parts.push(`Feedback from earlier attempts:\n${list(task.notes.slice(-NOTE_PROMPT_CAP))}`);
      }
      // On retry/rejection, inject a compact summary of existing task edits so the worker skips git-diff discovery turns.
      if ((task.attempts > 0 || task.reviewRounds > 0)) {
        try {
          if (git.commitsAhead(cwd) > 0) {
            const prev = git.diffVsIntegration(cwd);
            if (prev) {
              const snippet = prev.length <= RETRY_DIFF_CAP
                ? prev
                : `${git.diffStatVsIntegration?.(cwd) || ''}\n\n${prev.slice(0, RETRY_DIFF_CAP)}\n[truncated]`;
              parts.push(`Your existing changes on this branch (update these rather than starting over):\n${snippet}`);
            }
          }
        } catch {}
      }
      const { suggestedModel, effort, maxToolCalls } = workerRouting(role, task);
      return { cwd, prompt: parts.join('\n\n'), suggestedModel, effort, needsWeb: !!task.needsWeb, maxToolCalls };
    }, (res) => {
      if (!res.ok) return failTask(role, task, res.error, 'backlog');
      propose(res.output.newTasks, role);
      if (res.output.status !== 'done') return failTask(role, task, res.output.summary, 'backlog');
      if (task.acceptance) {
        const cmd = String(res.output.testCommand ?? '').trim();
        if (!cmd || /^none\b/i.test(cmd)) return failTask(role, task, 'return the command that runs all acceptance tests in testCommand', 'backlog');
        task.acceptanceCommand = cmd;
      }
      git.commitAll(cwd, `T${task.id}: ${task.title}`);
      try { task.shots = git.collectShots?.(state.folder, task.id, cwd) ?? []; } catch { task.shots = []; }
      if (task.sync) return finishSync(role, task, cwd, res.output.testCommand);
      if (git.commitsAhead(cwd) === 0) {
        task.status = 'done';
        task.notes.push('no changes needed');
        if (task.acceptanceCommand) state.acceptance = { command: task.acceptanceCommand, dod: state.definitionOfDone }; // the tests were there already
        if (!task.isolated) state.leadIdle = false;
        emit(name(role), `finished T${task.id}: no changes needed`);
        try { git.removeTaskWorktree(state.folder, task.id); } catch {}
        return;
      }
      const onWorkerConflict = (note, text) => {
        task.reviewRounds++;
        task.notes.push(note);
        settle(task, task.reviewRounds >= 3, 'backlog');
        emit(name(role), `${text} (${task.status}): ${note}`);
      };
      try { task.weakened = weakenedTests(git.diffVsIntegration(cwd)); } catch { task.weakened = []; } // advisory only
      const finish = () => {
        if (!task.weakened.length && !task.shots?.length && trivial(cwd)) {
          state.stats.trivialMerges++;
          return merge(task, role, 'finished and merged (small or docs/tests-only change, no review needed)', onWorkerConflict);
        }
        // Catch merge conflicts before spending Reviewer tokens.
        if (git.hasMergeConflict?.(state.folder, task.id)) {
          state.stats.conflictPreempts++;
          return parkConflict(task, onWorkerConflict);
        }
        task.status = 'review';
        emit(name(role), `finished T${task.id}, ready for review`);
      };
      // Fail-first: code changes by frontend/backend need a test that fails without them.
      const codeChanged = git.changeStats(cwd).some((f) => !DOCS_OR_TESTS.test(f.file));
      if (!TESTED_ROLES.has(role) || !codeChanged) return finish();
      const cmd = String(res.output.testCommand ?? '').trim();
      if (/^none\b/i.test(cmd)) {
        task.testCheck = `no test added (worker says: ${cmd.replace(/^none\s*:?\s*/i, '') || 'no reason given'}); judge whether one was needed`;
        return finish();
      }
      if (!cmd) return failTask(role, task, 'no testCommand: add a test that fails without your change and return its command in testCommand, or "none: <reason>" if no test is possible', 'backlog');
      task.verifying = true;
      emit('agentHerd', `T${task.id}: running \`${cmd}\` with and without the change`);
      verify(cwd, cmd)
        .then((r) => r, (e) => ({ ok: false, note: `test check error: ${e.message}` }))
        .then((r) => {
          task.verifying = false;
          if (task.status !== 'in_progress') return; // restarted or stopped meanwhile
          if (!r.ok) return failTask(role, task, r.note, 'backlog');
          task.testCheck = r.inconclusive
            ? `\`${cmd}\` passes with the change; without it no tests ran (the test sits in a changed source file), so judge the test yourself`
            : `\`${cmd}\` passes with the change and fails without it`;
          finish();
        })
        .catch((e) => failTask(role, task, `orchestrator error: ${e.message}`, 'backlog'))
        .finally(() => { saveState(state); onChange(); tick(); });
    }, (msg) => failTask(role, task, msg, 'backlog'));
  }

  function startLead() {
    const backlog = state.tasks.filter((t) => t.status === 'backlog');
    const open = state.tasks.filter((t) => OPEN.includes(t.status));
    const active = open.filter((t) => t.status !== 'backlog');
    const blocked = state.tasks.filter((t) => t.status === 'blocked');
    const researchOpen = state.tasks.some((t) => t.role === 'researcher' && OPEN.includes(t.status));
    const unread = state.messages.filter((m) => !m.read);
    const saturated = active.length >= state.maxAgents && !blocked.length && !state.proposals.length;
    // an owner message wakes the Lead right away, past the backlog and agent limits
    if (running.has('lead') || now() < leadRetryAt) return;
    if (!unread.length && (!free('lead') || state.leadIdle || backlog.length >= 3 || researchOpen || saturated)) return;
    const proposals = state.proposals.slice();
    const doneTasks = state.tasks.filter((t) => t.status === 'done');
    // Fresh focused owner message with no active backlog/blocked work needs minimal old task history.
    const freshRequest = unread.length > 0 && !open.length && !blocked.length && !proposals.length;
    const doneCap = freshRequest ? 5 : DONE_PROMPT_CAP;
    const recentDone = doneTasks.slice(-doneCap);
    const olderDone = doneTasks.length - recentDone.length;
    const leadEffort = unread.length || blocked.length || !doneTasks.length ? 'medium' : 'low';
    start('lead', null, 'planning', () => {
      const cwd = git.mainWorktreePath(state.folder);
      const sections = [];
      if (unread.length) {
        sections.push(
          `${freshRequest ? 'New product owner request (treat as a fresh focused task; give new tasks their own minimal context and files):' : 'New messages from the product owner (prioritize these):'}\n${list(unread.map((m) => m.text))}`,
        );
      }
      // once the owner rewrote the DoD, the first goal is history: context, not the target
      sections.push(state.dodChanged ? `Original goal (background only; the current target is the definition of done): ${state.goal}` : `Goal: ${state.goal}`);
      sections.push(`Definition of done: ${state.definitionOfDone || '(none given; judge by the goal)'}`);
      try {
        const snap = git.repoSnapshot?.(cwd);
        if (snap?.fileCount) {
          sections.push(`Repo files (${snap.fileCount}):\n${snap.fileSummary}`);
        }
      } catch {}
      if (recentDone.length) {
        const tail = olderDone > 0 ? `\n(+${olderDone} earlier completed tasks)` : '';
        sections.push(`Done tasks:\n${list(recentDone.map((t) => t.title))}${tail}`);
      }
      if (open.length) {
        sections.push(`Open tasks (do not plan again):\n${list(open.map((t) => `T${t.id} [${t.role}] ${t.title}`))}`);
      }
      if (proposals.length) {
        sections.push(`Follow-ups proposed by the team (keep only what matters):\n${list(proposals.map((p) => `[${p.role}] ${p.title}: ${p.description} (from ${p.by})`))}`);
      }
      if (blocked.length) {
        const fps = blocked.map((t) => t.lastFailure).filter(Boolean);
        const grouped = fps.some((fp, i) => fps.indexOf(fp) !== i)
          ? '\nTasks with the same failure id [F-…] share one cause: plan one fix for the group, not one per task.' : '';
        sections.push(`Blocked tasks (drop or replace via dropTaskIds/newTasks):${grouped}\n${list(blocked.map((t) => `T${t.id} [${t.role}] ${t.title}${t.lastFailure ? ` [${t.lastFailure}]` : ''} (notes: ${t.notes.slice(-NOTE_PROMPT_CAP).join(' | ')})`))}`);
      }
      if (state.rejections.some((r) => r.fresh)) {
        sections.push(`Recent reviewer rejections (look for repeats):\n${list(state.rejections.map((r) => `T${r.taskId} ${r.title}: ${r.note.slice(0, 300)}`))}\n\nCurrent team rules:\n${readRules() || '(none)'}`);
      }
      if (state.phase === 'brief') sections.push(BRIEF_PHASE);
      if (state.question) sections.push(`Your question is still waiting for the owner (do not ask again; plan only work that does not depend on it):\n${state.question.text}`);
      if (state.acceptance?.failure) sections.push(`The acceptance tests fail, so the goal is not reached yet (\`${state.acceptance.command}\`). Plan fixes:\n${state.acceptance.failure}`);
      sections.push(`Up to ${state.maxAgents} agents work at once (one per role). Plan QA tasks only for features that are already done.`);
      return { cwd, prompt: sections.join('\n\n'), effort: leadEffort, maxToolCalls: 20 };
    }, (res) => {
      if (!res.ok) return failLead(res.error);
      leadFailures = 0;
      leadRetryAt = 0;
      const { summary, dropTaskIds = [], goalReached = false, pause = false, rules, question, briefApproved, definitionOfDone } = res.output;
      let { newTasks = [] } = res.output;
      if (state.phase === 'brief' && briefApproved) {
        state.phase = 'build';
        if (!state.definitionOfDone && definitionOfDone?.trim()) state.definitionOfDone = definitionOfDone.trim();
        emit('agentHerd', 'brief approved: the team starts building');
      }
      if (state.phase === 'brief') {
        const held = newTasks.filter((t) => !BRIEF_ROLES.has(t.role));
        if (held.length) emit('agentHerd', `held back ${held.length} build task${held.length === 1 ? '' : 's'} until you approve the brief`);
        newTasks = newTasks.filter((t) => BRIEF_ROLES.has(t.role));
      }
      for (const m of unread) m.read = true;
      for (const r of state.rejections) r.fresh = false;
      if (Array.isArray(rules) && rules.length) writeRules(rules);
      state.proposals.splice(0, proposals.length);
      const drop = state.tasks.filter((t) => ['backlog', 'blocked', 'in_progress'].includes(t.status) && dropTaskIds.includes(t.id));
      for (const t of drop) {
        for (const [r, entry] of running) {
          if (entry.taskId !== t.id) continue;
          running.delete(r);
          idle(r);
          entry.kill?.();
        }
        try { git.removeTaskWorktree(state.folder, t.id, { keepBranchAs: `task-${t.id}` }); } catch {}
      }
      state.tasks = state.tasks.filter((t) => !drop.includes(t));
      addNew(newTasks, 'lead');
      state.leadIdle = true; // replan only after a task finishes, gets blocked, or the owner writes
      emit(name('lead'), summary || 'planned');
      if (pause) {
        state.status = 'paused';
        stopAll();
        emit('agentHerd', 'Paused and stopped running agents as requested. Send a message or press Resume to continue.');
        return;
      }
      if (question?.trim() && !state.question) {
        state.question = { text: question.trim(), t: now() };
        emit(name('lead'), `asks you: ${state.question.text}`);
      }
      // stop spending quota once the work is done; a message or Resume continues
      if (goalReached && state.phase !== 'brief' && !state.tasks.some((t) => OPEN.includes(t.status))) checkGoal();
    }, failLead);
  }

  const pauseReached = (text) => {
    state.status = 'paused';
    state.goalReached = true;
    emit('agentHerd', text);
  };

  // The Lead thinks the goal is met. With a definition of done, tests decide: write them first, then run them.
  function checkGoal() {
    if (!state.definitionOfDone) return pauseReached('Goal reached: the team paused. Send a message or press Resume to continue.');
    const acc = state.acceptance;
    if (!acc?.command || acc.dod !== state.definitionOfDone) {
      if (state.tasks.some((t) => t.acceptance && t.status !== 'done')) return;
      const task = addTask(state, { ...ACCEPTANCE_TASK, createdBy: 'agentHerd' });
      task.acceptance = true;
      return emit('agentHerd', `the Lead thinks the goal is reached; T${task.id} writes acceptance tests for the definition of done to check it`);
    }
    if (acc.running) return;
    acc.running = true;
    emit('agentHerd', `checking the definition of done: \`${acc.command}\``);
    const dir = git.mainWorktreePath(state.folder);
    verifyPasses(dir, acc.command)
      .then((r) => r, (e) => ({ ok: false, note: `acceptance check error: ${e.message}` }))
      .then((r) => {
        acc.running = false;
        try { restoreWorktree(dir); } catch {} // test runs leave reports behind; merges need a clean checkout
        if (r.ok) {
          Object.assign(acc, { failure: null, fails: 0 });
          return pauseReached('Goal reached: the acceptance tests pass. The team paused. Send a message or press Resume to continue.');
        }
        acc.failure = r.note;
        acc.fails = (acc.fails ?? 0) + 1;
        if (acc.fails >= ACCEPTANCE_TRIES) {
          acc.fails = 0;
          return pauseReached(`The acceptance tests still fail after ${ACCEPTANCE_TRIES} rounds; the team paused so it stops spending. See docs/ACCEPTANCE.md, then send a message or press Resume.`);
        }
        state.leadIdle = false;
        emit('agentHerd', `the acceptance tests fail, so the goal is not reached yet:\n${r.note}`);
      })
      .catch((e) => emit('agentHerd', `acceptance check error: ${e.message}`))
      .finally(() => { saveState(state); onChange(); tick(); });
  }

  const STOP_PHRASE = /^(please\s+)?(stop|pause|halt)(\s+(all|everything|now|working|agents|team))?[.!]*$/i;

  function sendMessage(rawText, explicitRole) {
    const { role, text } = parseMessageTarget(rawText, explicitRole);
    if (!text) return null;
    if (role === 'lead' && !state.question && STOP_PHRASE.test(text)) {
      state.status = 'paused';
      state.goalReached = false;
      stopAll();
      emit('Product owner', text);
      emit('agentHerd', 'Paused and stopped running agents. Send a message or press Resume to continue (or /stop to exit).');
      return { routed: 'pause' };
    }
    if (state.goalReached) {
      state.goalReached = false;
      if (state.status === 'paused') state.status = 'running';
    }
    if (WORKER_SET.has(role)) {
      const root = fs.existsSync(git.mainWorktreePath(state.folder)) ? git.mainWorktreePath(state.folder) : state.folder;
      const files = extractMentionedFiles(root, text);
      const task = addTask(state, {
        title: shortTitle(text),
        description: text,
        role,
        createdBy: 'owner',
        files,
        complexity: inferDirectComplexity(text),
        isolated: true,
      });
      state.stats.directTasks++;
      emit('Product owner', `@${role} (T${task.id}): ${text}`);
      tick();
      return { routed: role, taskId: task.id };
    }
    // the next message to the Lead answers its pending question
    const q = state.question;
    state.question = null;
    state.messages.push({ text: q ? `Answer to your question "${q.text}": ${text}` : text, t: now(), read: false });
    state.leadIdle = false;
    emit('Product owner', text);
    tick();
    return { routed: 'lead' };
  }

  function tick() {
    if (state.status === 'limited' && now() >= state.resumeAt) {
      state.status = 'running';
      state.resumeAt = null;
      emit('agentHerd', 'usage limit over; resuming');
    }
    if (state.status !== 'running' || held) return;
    syncOwner();
    startReviewer();
    for (const role of WORKERS) if (free(role)) startWorker(role);
    startLead();
  }

  function recover() {
    for (const t of state.tasks) {
      if (t.status === 'in_progress') t.status = 'backlog';
      t.reviewing = false;
      if (t.verifying) {
        try { restoreWorktree(git.taskWorktree(state.folder, t.id)); } catch {}
        t.verifying = false;
      }
    }
    for (const role of Object.keys(state.agents)) state.agents[role] = { status: 'idle', taskId: null };
    if (state.acceptance) state.acceptance.running = false; // a check cut off by a restart runs again next time
    emit('agentHerd', 'recovered state');
  }

  function stopAll() {
    for (const { kill } of running.values()) kill();
    running.clear();
    recover();
  }

  // owner controls
  function setMaxAgents(n) {
    if (n > state.maxAgents) state.leadIdle = false; // more room only helps if the Lead plans more work
    state.maxAgents = n;
    emit('agentHerd', `agents at once: ${n}`);
    tick();
  }

  function clearBacklog() {
    const drop = state.tasks.filter((t) => t.status === 'backlog');
    for (const t of drop) try { git.removeTaskWorktree(state.folder, t.id, { keepBranchAs: `task-${t.id}` }); } catch {}
    state.tasks = state.tasks.filter((t) => !drop.includes(t));
    state.proposals = [];
    state.leadIdle = true; // don't refill at once; the next finished task or owner message replans
    emit('agentHerd', `backlog cleared (${drop.length} task${drop.length === 1 ? '' : 's'})`);
    return drop.length;
  }

  // back to the backlog with fresh attempts; the worktree stays so the partial work is kept
  function restartTask(id) {
    const task = state.tasks.find((t) => t.id === id);
    if (!task || task.status === 'done') return false;
    for (const [role, entry] of running) {
      if (entry.taskId !== id) continue;
      running.delete(role); // its result is ignored (see start)
      idle(role);
      entry.kill?.();
    }
    Object.assign(task, { status: 'backlog', attempts: 0, reviewRounds: 0, reviewing: false });
    emit('agentHerd', `T${id} restarted by the product owner`);
    tick();
    return true;
  }

  function setModel(role, model) {
    if (model) state.models[role] = model;
    else delete state.models[role];
    emit('agentHerd', `${name(role)} model: ${model || 'default'}`);
  }

  // a usage limit belongs to one provider/model: switching either means the owner wants to continue now
  function clearLimit(why) {
    if (state.status !== 'limited') return false;
    state.status = 'running';
    state.resumeAt = null;
    emit('agentHerd', `${why}; resuming without waiting for the usage limit reset`);
    return true;
  }

  // one model for every agent; a per-agent pick (setModel) still wins over it
  function setGlobalModel(model) {
    if (model) state.globalModel = model;
    else delete state.globalModel;
    emit('agentHerd', `model for all agents: ${model || 'auto (smart tiering)'}`);
    clearLimit('model changed');
    tick();
  }

  // model names belong to one CLI (claude vs agy); picks from the old one would fail on the new one
  function providerChanged(cliChanged) {
    if (cliChanged && (state.globalModel || Object.keys(state.models).length)) {
      delete state.globalModel;
      state.models = {};
      emit('agentHerd', 'model picks cleared: they belonged to the previous provider');
    }
    clearLimit('provider changed');
    tick();
  }

  function setDefinitionOfDone(text) {
    state.definitionOfDone = text;
    state.dodChanged = !!text;
    state.leadIdle = false; // the Lead should re-check the work against it
    if (state.goalReached) { state.goalReached = false; if (state.status === 'paused') state.status = 'running'; }
    emit('agentHerd', text ? `definition of done: ${text}` : 'definition of done cleared');
    tick();
  }

  function setRunBudget(usd) {
    if (usd) state.runBudgetUsd = usd;
    else delete state.runBudgetUsd;
    emit('agentHerd', usd ? `per-run budget cap: $${usd.toFixed(2)}` : 'per-run budget cap cleared');
  }

  // idle: no agent runs and no test check is in flight, so a restart loses nothing
  const idleNow = () => running.size === 0 && !state.tasks.some((t) => t.verifying);
  const hold = (on) => { held = on; if (!on) tick(); };

  return { tick, recover, stopAll, running, idleNow, hold, setMaxAgents, clearBacklog, restartTask, setModel, setGlobalModel, providerChanged, setDefinitionOfDone, setRunBudget, sendMessage };
}
