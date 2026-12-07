import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { SCHEMAS } from './roles.js';
import { providerEnv, providerModel } from './providers.js';
import { withKeys } from './keys.js';

// Agents pipe output through cat/head/tail/grep; in dontAsk mode one unlisted part denies the whole command.
// Lead and Reviewer have repo snapshots / diffs pre-injected, so dropping Bash saves ~1.2k schema tokens/turn.
const READ_FILES = ['Read', 'Glob', 'Grep'];
const LEAD_TOOLS = READ_FILES;
const REVIEWER_TOOLS = READ_FILES;
const READ_ONLY = [...READ_FILES, 'Bash(git log*)', 'Bash(git diff*)', 'Bash(git status*)', 'Bash(git show*)',
  'Bash(ls *)', 'Bash(cat *)', 'Bash(head *)', 'Bash(tail *)', 'Bash(grep *)', 'Bash(wc *)', 'Bash(sed -n *)', 'Bash(find *)', 'Bash(which *)'];
const LANG_TOOLS = [
  // JS / TS
  'Bash(npm *)', 'Bash(npx *)', 'Bash(node *)', 'Bash(pnpm *)', 'Bash(yarn *)', 'Bash(bun *)', 'Bash(deno *)',
  // Python
  'Bash(python *)', 'Bash(python3 *)', 'Bash(pytest*)', 'Bash(pip *)', 'Bash(pip3 *)', 'Bash(uv *)', 'Bash(poetry *)', 'Bash(ruff *)', 'Bash(mypy *)',
  'Bash(.venv/bin/*)', 'Bash(venv/bin/*)',
  // Rust, Go, C/C++, Swift, JVM, .NET, Ruby, PHP, Elixir, Zig & build tools
  'Bash(cargo *)', 'Bash(rustc *)', 'Bash(go *)', 'Bash(make*)', 'Bash(cmake *)', 'Bash(gcc *)', 'Bash(g++ *)', 'Bash(clang *)',
  'Bash(swift *)', 'Bash(java *)', 'Bash(javac *)', 'Bash(mvn *)', 'Bash(gradle *)', 'Bash(./gradlew *)',
  'Bash(xcrun simctl *)', 'Bash(adb *)', 'Bash(emulator *)',
  'Bash(dotnet *)', 'Bash(ruby *)', 'Bash(bundle *)', 'Bash(rspec*)', 'Bash(php *)', 'Bash(composer *)', 'Bash(mix *)', 'Bash(zig *)',
  'Bash(mkdir *)', 'Bash(cp *)', 'Bash(mv *)', 'Bash(touch *)',
];
const CODE_WORKER_TOOLS = [...READ_ONLY, 'Edit', 'Write', ...LANG_TOOLS];
const WEB_TOOLS = ['WebSearch', 'WebFetch'];

// Minimal headless runs: no user MCP servers, skills, plugins, hooks, chrome, or session files.
// Replacing the interactive default system prompt via --system-prompt also avoids ~6k tokens
// of irrelevant CLI boilerplate per turn and keeps the prompt prefix cache-stable across worktrees.
const LEAN = [
  '--strict-mcp-config',
  '--disable-slash-commands',
  '--setting-sources', 'project,local',
  '--no-session-persistence',
  '--no-chrome',
];
const LOOP_LIMIT = 5;
const CYCLE_LIMIT = 5;

export function toolsFor(role, { needsWeb = false, noTools = false } = {}) {
  if (noTools) return [];
  if (role.id === 'reviewer') return REVIEWER_TOOLS;
  if (role.id === 'lead') return LEAD_TOOLS;
  if (role.id === 'researcher' || needsWeb) return [...CODE_WORKER_TOOLS, ...WEB_TOOLS];
  return CODE_WORKER_TOOLS;
}

const EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/i;

export function resolveAgyBin() {
  if (process.env.AGENTHERD_AGY) return process.env.AGENTHERD_AGY;
  const local = path.join(os.homedir(), '.local', 'bin', 'agy');
  return fs.existsSync(local) ? local : 'agy';
}

export function buildAgyArgs(role, prompt, model = role.model, { effort = role.effort, noTools = false } = {}) {
  const header = `[Role instructions]\n${role.prompt}${noTools ? '\nDo not call any tools; answer directly from the prompt above.' : ''}`;
  return [
    '-p', `${header}\n\n${prompt}`,
    '--output-format', 'stream-json',
    '--json-schema', JSON.stringify(SCHEMAS[role.kind]),
    '--disable-slash-commands',
    ...(model ? ['--model', model] : []),
    ...(effort && !EFFORT_SUFFIX.test(String(model ?? '')) ? ['--effort', effort] : []),
    // Note: --mode plan has no effect with --disable-slash-commands and causes headless agy
    // to abort on any command permission check; role read-only rules are enforced via instructions.
    '--dangerously-skip-permissions',
  ];
}

export function buildArgs(role, prompt, model = role.model, { effort = role.effort, needsWeb = false, noTools = false, maxBudgetUsd, cli = 'claude' } = {}) {
  if (cli === 'agy') return buildAgyArgs(role, prompt, model, { effort, noTools });
  const allowed = toolsFor(role, { needsWeb, noTools });
  return [
    ...LEAN,
    '--tools', allowed.length ? [...new Set(allowed.map((t) => t.replace(/\(.*/, '')))].join(',') : '',
    '-p', prompt,
    '--model', model,
    ...(effort ? ['--effort', effort] : []),
    ...(typeof maxBudgetUsd === 'number' && maxBudgetUsd > 0 ? ['--max-budget-usd', String(maxBudgetUsd)] : []),
    '--output-format', 'stream-json', '--verbose',
    '--json-schema', JSON.stringify(SCHEMAS[role.kind]),
    '--system-prompt', role.prompt,
    '--permission-mode', 'dontAsk',
    ...(allowed.length ? ['--allowedTools', ...allowed] : []),
  ];
}

const tryParseJson = (s) => {
  if (typeof s !== 'string' || !s.trim()) return null;
  try {
    const v = JSON.parse(s.trim());
    return v && typeof v === 'object' ? v : null;
  } catch { return null; }
};

function normalizeAgyResult(r) {
  const u = r.usage;
  const usage = u ? {
    // agy's input_tokens already includes cache_read_tokens (input_tokens + output_tokens == total_tokens)
    input_tokens: Math.max(0, (u.input_tokens || 0) - (u.cache_read_tokens || 0)),
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: u.cache_read_tokens || 0,
    output_tokens: u.output_tokens || 0,
  } : undefined;
  return {
    type: 'result',
    is_error: r.status !== 'SUCCESS',
    structured_output: r.structured_output ?? tryParseJson(r.response),
    result: r.error || r.response || '',
    ...(usage ? { usage } : {}),
  };
}

export function parseLine(line) {
  let m;
  try { m = JSON.parse(line); } catch { return {}; }
  // Claude Code stream-json
  if (m?.type === 'result') return { result: m };
  if (m?.type === 'assistant') {
    const tu = m.message?.content?.find?.((c) => c.type === 'tool_use');
    if (tu) {
      const i = tu.input ?? {};
      return { activity: `${tu.name} ${i.file_path ?? i.command ?? i.pattern ?? ''}`.slice(0, 120) };
    }
  }
  // Antigravity CLI (agy) stream-json
  if (m?.event === 'result' && m.result) return { result: normalizeAgyResult(m.result) };
  if (m?.event === 'step_update' && m.step_update?.step_type === 'tool' && m.step_update.state !== 'ACTIVE') {
    const su = m.step_update;
    const ti = su.tool_info ?? {};
    const p = ti.parameters ?? {};
    // unknown parameter names fall back to the raw parameters: different calls must not look identical
    // to the loop guard (search_web's terms were dropped, so 5 different searches read as a loop)
    const arg = p.Path ?? p.TargetFile ?? p.AbsolutePath ?? p.file_path ?? p.CommandLine ?? p.command ?? p.Query ?? p.query
      ?? p.Url ?? p.url ?? p.pattern ?? (Object.keys(p).length ? JSON.stringify(p) : '');
    return { activity: `${su.tool_name || ti.name || 'tool'} ${arg}`.trim().slice(0, 120) };
  }
  return {};
}

export const isLimitError = (r) =>
  !!(r.is_error && /usage limit|rate limit|session limit|limit reached|out of usage|quota|resource_exhausted|too many requests|out of credits|more credits|insufficient (credits|balance|funds)|payment required/i.test(r.result ?? ''));

const zoneParts = (zone, ms) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const p = {};
  for (const { type, value } of parts) if (type !== 'literal') p[type] = Number(value);
  return p;
};

// The UTC timestamp for a wall-clock time in an IANA zone (works across DST).
const zonedToUtc = (year, month, day, hour, minute, zone) => {
  const want = Date.UTC(year, month - 1, day, hour, minute);
  let ts = want;
  for (let i = 0; i < 3; i++) {
    const p = zoneParts(zone, ts);
    const diff = want - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    if (diff === 0) break;
    ts += diff;
  }
  return ts;
};

// "You've hit your session limit · resets 4pm (Europe/Berlin)" → next 4pm in that zone.
export function limitResetAt(text, now = Date.now()) {
  const m = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?/i.exec(String(text ?? ''));
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = m[2] === undefined ? 0 : Number(m[2]);
  const meridiem = m[3]?.toLowerCase();
  if (minute > 59) return null;
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (meridiem === 'pm' ? 12 : 0);
  } else if (hour > 23) return null;

  const zone = m[4]?.trim();
  if (!zone) {
    const d = new Date(now);
    const at = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour, minute).getTime();
    return at > now ? at : new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, hour, minute).getTime();
  }
  try {
    const p = zoneParts(zone, now);
    let at = zonedToUtc(p.year, p.month, p.day, hour, minute, zone);
    if (at <= now) {
      const next = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
      at = zonedToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), hour, minute, zone);
    }
    return at;
  } catch {
    return null;
  }
}

// tokens the run processed (cache reads included: they count against the quota too)
export const usageOf = (r) => {
  const u = r?.usage;
  if (!u) return null;
  const input = u.input_tokens || 0;
  const cacheWrite = u.cache_creation_input_tokens || 0;
  const cacheRead = u.cache_read_input_tokens || 0;
  const output = u.output_tokens || 0;
  return {
    tokens: input + cacheWrite + cacheRead + output,
    input,
    cacheWrite,
    cacheRead,
    output,
    ...(typeof r.total_cost_usd === 'number' ? { costUsd: r.total_cost_usd } : {}),
  };
};

function isPingPong(recent) {
  const len = CYCLE_LIMIT * 2;
  if (recent.length < len) return false;
  const start = recent.length - len;
  const a = recent[start], b = recent[start + 1];
  if (a === b) return false;
  for (let i = 2; i < len; i++) {
    if (recent[start + i] !== (i % 2 === 0 ? a : b)) return false;
  }
  return true;
}

// model: the owner's per-role pick; it wins over the provider profile and suggested/role model
export function runAgent({ role, prompt, cwd, onActivity, provider, model: picked, suggestedModel, effort, needsWeb = false, noTools = false, maxToolCalls = 0, maxBudgetUsd }) {
  const cli = provider?.cli === 'agy' ? 'agy' : 'claude';
  const env = withKeys(provider ? providerEnv(provider) : { ...process.env }); // read per run: new keys apply at once
  const model = picked || (provider ? providerModel(provider, role, suggestedModel, effort) : (suggestedModel || role.model));
  const eff = provider?.env?.CLAUDE_CODE_EFFORT_LEVEL ? undefined : (effort ?? role.effort);
  const bin = cli === 'agy' ? resolveAgyBin() : (process.env.AGENTHERD_CLAUDE ?? 'claude');
  const child = spawn(
    bin,
    buildArgs(role, prompt, model, { effort: eff, needsWeb, noTools, maxBudgetUsd, cli }),
    { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  let killed = false, loopReason = null, lastAct = '', repeats = 0, toolCalls = 0, buf = '', stderr = '', result = null;
  const recent = [];
  const stopFor = (reason) => {
    if (loopReason) return;
    loopReason = reason;
    child.kill('SIGTERM');
  };
  const handle = (line) => {
    const p = parseLine(line);
    if (p.activity) {
      onActivity?.(p.activity);
      toolCalls++;
      recent.push(p.activity);
      if (recent.length > CYCLE_LIMIT * 2) recent.shift();
      if (p.activity === lastAct) {
        if (++repeats >= LOOP_LIMIT) stopFor(`stopped: repeated tool loop (${p.activity})`);
      } else {
        lastAct = p.activity;
        repeats = 1;
      }
      if (isPingPong(recent)) stopFor(`stopped: alternating tool loop (${recent.at(-2)} <-> ${recent.at(-1)})`);
      if (maxToolCalls > 0 && toolCalls > maxToolCalls) stopFor(`stopped: exceeded tool call cap (${maxToolCalls})`);
    }
    if (p.result) result = p.result;
  };
  child.stdout.on('data', (d) => {
    buf += d;
    const lines = buf.split('\n');
    buf = lines.pop();
    lines.forEach(handle);
  });
  child.stderr.on('data', (d) => { stderr += d; });
  const promise = new Promise((done) => {
    const resolve = (r) => {
      const usage = usageOf(result);
      done({ ...r, ...(usage ? { usage } : {}), ...(model && (r.ok || usage || r.loopStopped) ? { usedModel: model } : {}) });
    };
    child.on('error', (e) => resolve({
      ok: false,
      error: e.code === 'ENOENT' && cli === 'agy'
        ? 'Antigravity CLI (agy) not found. Install it with: curl -fsSL https://antigravity.google/cli/install.sh | bash'
        : e.message,
    }));
    child.on('close', (code) => {
      if (buf) handle(buf);
      if (killed) return resolve({ ok: false, error: 'killed' });
      if (loopReason) return resolve({ ok: false, error: loopReason, loopStopped: true });
      const success = !!(result?.structured_output && !result.is_error);
      const limitText = [result?.result, stderr].filter(Boolean).join('\n');
      // some CLI versions report the limit only on stderr, with no result line
      if (isLimitError({ is_error: !success, result: limitText })) {
        return resolve({ ok: false, limit: true, resumeAt: limitResetAt(limitText) });
      }
      if (success) return resolve({ ok: true, output: result.structured_output });
      resolve({ ok: false, error: result?.result || stderr.trim().slice(-500) || `exit code ${code}` });
    });
  });
  return { promise, kill() { killed = true; child.kill('SIGTERM'); } };
}
