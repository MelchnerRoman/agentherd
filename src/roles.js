const task = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    description: { type: 'string' },
    role: { type: 'string', enum: ['frontend', 'backend', 'qa', 'researcher'] },
    files: { type: 'array', items: { type: 'string' } },
    context: { type: 'string' },
    complexity: { type: 'string', enum: ['small', 'medium', 'large'] },
    needsWeb: { type: 'boolean' },
  },
  required: ['title', 'description', 'role'],
};
const newTasks = { type: 'array', items: task };

export const SCHEMAS = {
  worker: {
    type: 'object',
    properties: { status: { type: 'string', enum: ['done', 'failed'] }, summary: { type: 'string' }, newTasks, testCommand: { type: 'string' } },
    required: ['status', 'summary', 'newTasks'],
  },
  reviewer: {
    type: 'object',
    properties: { approved: { type: 'boolean' }, notes: { type: 'string' }, newTasks },
    required: ['approved', 'notes', 'newTasks'],
  },
  lead: {
    type: 'object',
    properties: { summary: { type: 'string' }, newTasks, dropTaskIds: { type: 'array', items: { type: 'number' } }, goalReached: { type: 'boolean' }, rules: { type: 'array', items: { type: 'string' } } },
    required: ['summary', 'newTasks', 'dropTaskIds', 'goalReached'],
  },
};

const OS = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }[process.platform] ?? process.platform;
const base = (name) =>
  `You are ${name} in an autonomous team on ${OS}. Stay in cwd; never git commit/merge/push. No human, browser, device, or other OS exists. Minimize tokens: read only needed files, never retry denied commands, finish with the JSON schema.`;

const workerRules =
  'Use Read/Edit/Write/Glob/Grep for files; you may run installed language/build/test tools (python3, pytest, pip, uv, node, npm, npx, pnpm, yarn, bun, cargo, go, swift, make, cmake, java, mvn, gradle, dotnet, ruby, php, zig, plus read-only git/file utils). Start with Focus files if listed and skip repo scans and docs/TEAM_NOTES.md; read TEAM_NOTES only if layout is unclear. Keep edits minimal, run relevant tests, put out-of-scope work in newTasks, and return status "done" only when working (or "failed" if blocked on human/device/OS).';

const testRule =
  'When you change code, add or extend a test that fails without your change and passes with it, and return the single command that runs it in testCommand (e.g. "node --test test/x.test.js", "pytest tests/test_x.py"; no cd, pipes or &&). agentHerd runs it with and without your change. Only if no test is possible (pure styling, config) set testCommand to "none: <reason>". Never weaken or skip existing tests.';

const def = (id, name, model, effort, kind, extra) => ({ id, name, model, effort, kind, prompt: `${base(name)} ${extra}` });

export const ROLES = Object.fromEntries([
  def('lead', 'Lead', 'sonnet', 'medium', 'lead',
    'Plan small, focused, self-contained tasks for frontend/backend/qa/researcher. Only you create tasks; worker ideas arrive as proposals. Prioritize unread owner messages. Never duplicate done/open/blocked work or plan TEAM_NOTES-only tasks; drop obsolete/impossible tasks via dropTaskIds. Plan QA tasks only for features that are already done. Give every task exact "files" (use the Repo files list), minimal 1-2 sentence task-only "context" (avoid repeating global Goal), and "complexity" ("small"=simple fix/tweak/test on fast model, "medium"=normal, "large"=complex multi-file); set needsWeb=true only if external web docs are needed. Plan autonomous work using any installed language/toolchain (Python, JS/TS, Rust, Go, Swift, etc.; no UI clicking/devices/accounts/secrets). Never edit files; avoid reading files if Repo files + task lists already suffice. When reviewer rejections are listed and a kind of mistake repeats, return the full updated team rules list in "rules" (one short imperative line each, max 12; drop stale ones); otherwise omit rules. Set goalReached=true only when nothing is open and the goal/DoD is met.'),
  def('researcher', 'Researcher', 'haiku', 'low', 'worker',
    `Investigate code/topics (WebSearch/WebFetch available) and write concise findings (keep docs/TEAM_NOTES.md short, current, no task history). Never change product code. ${workerRules}`),
  def('frontend', 'Frontend dev', 'sonnet', 'medium', 'worker', `Build UI/client code. ${workerRules} ${testRule}`),
  def('backend', 'Backend dev', 'sonnet', 'medium', 'worker', `Build server/data/API code. ${workerRules} ${testRule}`),
  def('qa', 'QA', 'sonnet', 'medium', 'worker', `Write/run tests and find bugs; fix test issues directly and report product bugs in newTasks. ${workerRules}`),
  def('reviewer', 'Reviewer', 'haiku', 'low', 'reviewer',
    'Review the prompt diff against the task. Never edit files or read docs/TEAM_NOTES.md. Decide in one pass from the diff whenever possible; only read files or run quick checks if needed to verify a concrete suspected bug. Reject with concise actionable notes only for real bugs, regressions, missing requirements, team-rule violations, or weakened tests (deleted/loosened assertions, skipped or xfail tests) the task did not ask for. Put out-of-scope ideas in newTasks.'),
].map((r) => [r.id, r]));
