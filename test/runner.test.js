import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROLES } from '../src/roles.js';
import { buildArgs, buildAgyArgs, parseLine, isLimitError, limitResetAt, runAgent, usageOf } from '../src/runner.js';

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-claude');

test('buildArgs includes dontAsk and schema', () => {
  const args = buildArgs(ROLES.researcher, 'do it');
  const has = (a, b) => args.some((x, i) => x === a && args[i + 1] === b);
  assert.ok(has('--permission-mode', 'dontAsk'));
  assert.ok(has('--model', 'haiku'));
  assert.ok(has('-p', 'do it'));
  const schema = JSON.parse(args[args.indexOf('--json-schema') + 1]);
  assert.ok(schema.properties.status);
});

test('buildArgs accepts a provider model override', () => {
  const args = buildArgs(ROLES.qa, 'x', 'glm-4.6');
  assert.equal(args[args.indexOf('--model') + 1], 'glm-4.6');
});

test('buildArgs: role-specific tools drop Bash on lead/reviewer and WebSearch/WebFetch on code workers unless needsWeb', () => {
  const tools = (role, opts) => buildArgs(role, 'x', role.model, opts).slice(buildArgs(role, 'x', role.model, opts).indexOf('--allowedTools') + 1);
  for (const r of [ROLES.lead, ROLES.reviewer]) {
    assert.deepEqual(tools(r), ['Read', 'Glob', 'Grep']);
  }
  // qa pipes test output through tail/grep and runs Python/Node/Rust/Go/etc. toolchains
  for (const t of ['Edit', 'Bash(npm *)', 'Bash(node *)', 'Bash(cargo *)', 'Bash(python3 *)', 'Bash(pytest*)', 'Bash(uv *)', 'Bash(go *)', 'Bash(swift *)', 'Bash(make*)', 'Bash(tail *)', 'Bash(grep *)', 'Bash(cat *)', 'Bash(head *)'])
    assert.ok(tools(ROLES.qa).includes(t), t);
  assert.ok(!tools(ROLES.qa).includes('WebSearch'));
  assert.ok(!tools(ROLES.qa).includes('WebFetch'));
  assert.ok(tools(ROLES.qa, { needsWeb: true }).includes('WebSearch'));
  assert.ok(tools(ROLES.researcher).includes('WebSearch'));
  assert.ok(tools(ROLES.researcher).includes('WebFetch'));
});

test('buildArgs: lean runs use --system-prompt, --no-session-persistence, --effort, noTools, and maxBudgetUsd', () => {
  const args = buildArgs(ROLES.reviewer, 'x');
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(args.includes('--disable-slash-commands'));
  assert.ok(args.includes('--no-session-persistence'));
  assert.ok(args.includes('--no-chrome'));
  assert.ok(args.includes('--system-prompt'));
  assert.ok(!args.includes('--append-system-prompt'));
  assert.equal(args[args.indexOf('--effort') + 1], 'low');
  assert.equal(args[args.indexOf('--setting-sources') + 1], 'project,local');
  const zero = buildArgs(ROLES.reviewer, 'x', 'haiku', { effort: 'low', noTools: true, maxBudgetUsd: 0.5 });
  assert.equal(zero[zero.indexOf('--tools') + 1], '');
  assert.ok(!zero.includes('--allowedTools'));
  assert.equal(zero[zero.indexOf('--max-budget-usd') + 1], '0.5');
  const worker = buildArgs(ROLES.qa, 'x', 'sonnet', { effort: 'medium' });
  assert.equal(worker[worker.indexOf('--tools') + 1], 'Read,Glob,Grep,Bash,Edit,Write');
  assert.equal(worker[worker.indexOf('--effort') + 1], 'medium');
  const res = buildArgs(ROLES.researcher, 'x');
  assert.equal(res[res.indexOf('--tools') + 1], 'Read,Glob,Grep,Bash,Edit,Write,WebSearch,WebFetch');
});

test('buildAgyArgs builds headless agy flags without --mode plan conflict', () => {
  const w = buildAgyArgs(ROLES.frontend, 'do task', 'gemini-4-neon-low', { effort: 'low' });
  assert.ok(w.includes('--output-format') && w[w.indexOf('--output-format') + 1] === 'stream-json');
  assert.ok(w.includes('--disable-slash-commands'));
  assert.ok(w.includes('--dangerously-skip-permissions'));
  assert.ok(!w.includes('--mode'));
  assert.equal(w[w.indexOf('--model') + 1], 'gemini-4-neon-low');
  // model already ends with -low, so --effort is omitted to avoid conflict
  assert.ok(!w.includes('--effort'));

  const r = buildAgyArgs(ROLES.reviewer, 'review diff', 'gemini-4-neon', { effort: 'low', noTools: true });
  assert.ok(r.includes('--dangerously-skip-permissions'));
  assert.ok(!r.includes('--mode'));
  assert.equal(r[r.indexOf('--effort') + 1], 'low');
  assert.match(r[r.indexOf('-p') + 1], /Do not call any tools/);
});

test('parseLine handles agy stream-json tool steps and result usage without double-counting cache', () => {
  const activeStep = '{"event":"step_update","step_update":{"step_type":"tool","state":"ACTIVE","tool_name":"edit_file","tool_info":{"parameters":{"Path":"src/a.js"}}}}';
  assert.deepEqual(parseLine(activeStep), {});
  const doneStep = '{"event":"step_update","step_update":{"step_type":"tool","state":"DONE","tool_name":"edit_file","tool_info":{"parameters":{"Path":"src/a.js"}}}}';
  assert.deepEqual(parseLine(doneStep), { activity: 'edit_file src/a.js' });
  const resLine = JSON.stringify({
    event: 'result',
    result: {
      status: 'SUCCESS',
      response: '{"approved":true,"notes":"ok","newTasks":[]}',
      structured_output: { approved: true, notes: 'ok', newTasks: [] },
      usage: { input_tokens: 10418, output_tokens: 589, thinking_tokens: 551, cache_read_tokens: 8113, total_tokens: 11007 },
    },
  });
  const parsed = parseLine(resLine);
  assert.equal(parsed.result.is_error, false);
  assert.deepEqual(parsed.result.structured_output, { approved: true, notes: 'ok', newTasks: [] });
  assert.deepEqual(usageOf(parsed.result), { tokens: 11007, input: 2305, cacheWrite: 0, cacheRead: 8113, output: 589 });
});

test('parseLine tool_use', () => {
  const line = '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"src/a.js"}}]}}';
  assert.deepEqual(parseLine(line), { activity: 'Edit src/a.js' });
});

test('parseLine result and garbage', () => {
  assert.deepEqual(parseLine('{"type":"result","is_error":false}'), { result: { type: 'result', is_error: false } });
  assert.deepEqual(parseLine('nope'), {});
});

test('isLimitError', () => {
  assert.equal(isLimitError({ is_error: true, result: 'Claude usage limit reached' }), true);
  assert.equal(isLimitError({ is_error: true, result: "You've hit your session limit · resets 4pm (Europe/Berlin)" }), true);
  assert.equal(isLimitError({ is_error: false, result: 'limit' }), false);
});

test('limitResetAt reads the reset time and IANA zone', () => {
  // 11:00 in Berlin (CET) → today's 16:00 there is 15:00 UTC
  assert.equal(limitResetAt("session limit · resets 4pm (Europe/Berlin)", Date.UTC(2026, 10, 10, 10, 0)),
    Date.UTC(2026, 10, 10, 15, 0));
  // 17:00 in Berlin → the next day's 16:00
  assert.equal(limitResetAt("resets 4pm (Europe/Berlin)", Date.UTC(2026, 10, 10, 16, 0)),
    Date.UTC(2026, 10, 11, 15, 0));
  assert.equal(limitResetAt('resets 12:30am (Europe/Berlin)', Date.UTC(2026, 10, 10, 10, 0)),
    Date.UTC(2026, 10, 10, 23, 30));
  assert.equal(limitResetAt('Claude usage limit reached'), null);
  assert.equal(limitResetAt('resets 4pm (Not/AZone)'), null);
});

test('runAgent with fake claude', async () => {
  process.env.AGENTHERD_CLAUDE = fake;
  const seen = [];
  const r = await runAgent({ role: ROLES.qa, prompt: 'x', cwd: process.cwd(), onActivity: (t) => seen.push(t) }).promise;
  assert.equal(r.ok, true);
  assert.equal(r.output.status, 'done');
  assert.deepEqual(seen, ['Edit src/a.js']);
  assert.deepEqual(r.usage, { tokens: 1125, input: 5, cacheWrite: 100, cacheRead: 1000, output: 20 });
});

test('runAgent stops runaway identical tool-call loops', async () => {
  process.env.AGENTHERD_CLAUDE = fake;
  process.env.FAKE_MODE = 'loop';
  try {
    const r = await runAgent({ role: ROLES.qa, prompt: 'x', cwd: process.cwd(), onActivity() {} }).promise;
    assert.equal(r.ok, false);
    assert.equal(r.loopStopped, true);
    assert.match(r.error, /repeated tool loop/);
  } finally { delete process.env.FAKE_MODE; }
});

test('runAgent stops alternating ping-pong tool loops and tool-call cap breaches', async () => {
  process.env.AGENTHERD_CLAUDE = fake;
  process.env.FAKE_MODE = 'pingpong';
  try {
    const r = await runAgent({ role: ROLES.qa, prompt: 'x', cwd: process.cwd(), onActivity() {} }).promise;
    assert.equal(r.ok, false);
    assert.equal(r.loopStopped, true);
    assert.match(r.error, /alternating tool loop/);
  } finally { delete process.env.FAKE_MODE; }
  process.env.FAKE_MODE = 'manytools';
  try {
    const r = await runAgent({ role: ROLES.qa, prompt: 'x', cwd: process.cwd(), maxToolCalls: 2, onActivity() {} }).promise;
    assert.equal(r.ok, false);
    assert.equal(r.loopStopped, true);
    assert.match(r.error, /exceeded tool call cap \(2\)/);
  } finally { delete process.env.FAKE_MODE; }
});

test('runAgent: suggestedModel applies when no owner or provider override wins', async () => {
  process.env.AGENTHERD_CLAUDE = fake;
  process.env.FAKE_MODE = 'echo';
  try {
    const r = await runAgent({ role: ROLES.frontend, prompt: 'x', cwd: process.cwd(), suggestedModel: 'haiku' }).promise;
    assert.match(r.output.summary, /^haiku\|/);
  } finally { delete process.env.FAKE_MODE; }
});

test('runAgent: the owner\'s per-role model wins over the provider profile', async () => {
  process.env.AGENTHERD_CLAUDE = fake;
  process.env.FAKE_MODE = 'echo';
  try {
    const r = await runAgent({ role: ROLES.qa, prompt: 'x', cwd: process.cwd(), model: 'opus', provider: { env: {}, models: { qa: 'provider-model' } } }).promise;
    assert.match(r.output.summary, /^opus\|/);
  } finally { delete process.env.FAKE_MODE; }
});

test('runAgent uses the provider env and model override', async () => {
  process.env.AGENTHERD_CLAUDE = fake;
  process.env.FAKE_MODE = 'echo';
  try {
    const r = await runAgent({ role: ROLES.qa, prompt: 'x', cwd: process.cwd(), provider: {
      env: { FAKE_PROVIDER_MARK: 'yes' }, models: { qa: 'provider-model' },
    } }).promise;
    assert.equal(r.ok, true);
    assert.equal(r.output.summary, 'provider-model|yes');
  } finally { delete process.env.FAKE_MODE; }
});

test('runAgent detects limit', async () => {
  process.env.AGENTHERD_CLAUDE = fake;
  process.env.FAKE_MODE = 'limit';
  try {
    const r = await runAgent({ role: ROLES.qa, prompt: 'x', cwd: process.cwd(), onActivity() {} }).promise;
    assert.equal(r.ok, false);
    assert.equal(r.limit, true);
  } finally { delete process.env.FAKE_MODE; }
});

test('runAgent detects a session limit reported only on stderr', async () => {
  process.env.AGENTHERD_CLAUDE = fake;
  process.env.FAKE_MODE = 'limit-stderr';
  try {
    const r = await runAgent({ role: ROLES.qa, prompt: 'x', cwd: process.cwd(), onActivity() {} }).promise;
    assert.equal(r.ok, false);
    assert.equal(r.limit, true);
    assert.equal(typeof r.resumeAt, 'number');
  } finally { delete process.env.FAKE_MODE; }
});

test('kill resolves with killed', async () => {
  process.env.AGENTHERD_CLAUDE = fake;
  process.env.FAKE_MODE = 'hang';
  const h = runAgent({ role: ROLES.qa, prompt: 'x', cwd: process.cwd(), onActivity() {} });
  setTimeout(() => h.kill(), 50);
  try { assert.deepEqual(await h.promise, { ok: false, error: 'killed' }); } finally { delete process.env.FAKE_MODE; }
});

test('isLimitError: running out of provider credits pauses instead of failing', () => {
  assert.ok(isLimitError({ is_error: true, result: 'API Error: 402 This request requires more credits, or fewer max_tokens.' }));
  assert.ok(isLimitError({ is_error: true, result: 'Insufficient balance' }));
  assert.ok(!isLimitError({ is_error: true, result: 'exit code 1' }));
});

test('parseLine (agy): different calls of a tool with unlisted parameters stay distinct for the loop guard', () => {
  const line = (params) => JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', tool_name: 'search_web', tool_info: { parameters: params } } });
  assert.equal(parseLine(line({ query: 'nngroup heuristics' })).activity, 'search_web nngroup heuristics');
  const a = parseLine(line({ SearchTerm: 'a' })).activity;
  const b = parseLine(line({ SearchTerm: 'b' })).activity;
  assert.notEqual(a, b);
  assert.equal(parseLine(line({})).activity, 'search_web');
});
