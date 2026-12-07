import readline from 'node:readline';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { ROLES } from './roles.js';
import { STATUSES } from './store.js';
import { api, subscribe } from './client.js';

const clip = (s, w) => (s.length > w ? s.slice(0, Math.max(0, w)) : s);
const hhmm = (t) => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

export function renderView(state, { width, height, disconnected = false }) {
  const c = state.counts;
  const working = Object.values(state.agents).filter((a) => a.status === 'working').length;
  const status = state.status === 'limited'
    ? `paused – usage limit, resumes ${state.resumeAt ? hhmm(state.resumeAt) : '?'}`
    : state.goalReached ? 'goal reached – paused (type a message or /resume to continue)' : state.status;
  const tok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n ?? 0));
  const total = Object.values(state.usage ?? {}).reduce((a, b) => a + b, 0);
  const totalCost = Object.values(state.usageDetail ?? {}).reduce((a, d) => a + (d?.costUsd ?? 0), 0);
  const provider = state.provider || state.providerLabel;
  const lines = [
    `agentHerd · ${path.basename(state.folder)} · ${disconnected ? 'lost connection to the team, reconnecting…' : status} · agents ${working}/${state.maxAgents}${provider ? ` · provider ${provider}` : ''}${state.globalModel ? ` · model ${state.globalModel}` : ''}`,
    `Backlog ${c.backlog} · In progress ${c.in_progress} · Review ${c.review} · Done ${c.done} · Blocked ${c.blocked}${total ? ` · ${tok(total)} tokens` : ''}${totalCost > 0 ? ` ($${totalCost.toFixed(2)})` : ''}`,
    ...(state.phase === 'brief' ? ['Kickoff: the team writes docs/BRIEF.md and docs/DESIGN.md for you to approve before anything is built'] : []),
    ...(state.question ? [`❓ The Lead asks: ${state.question.text}  (your next message answers it)`] : []),
    ...(state.definitionOfDone ? [`Done when: ${state.definitionOfDone}`] : []),
    ...(state.merge?.branch ? [state.merge.ahead
      ? `Not merged into ${state.merge.branch} yet: ${state.merge.unmergedTaskIds.length ? state.merge.unmergedTaskIds.map((i) => `T${i}`).join(' ') : `${state.merge.ahead} commits`} · run git merge agentherd`
      : `✓ all team work is merged into ${state.merge.branch}`] : []),
  ];
  const nameW = Math.max(...Object.values(ROLES).map((r) => r.name.length));
  for (const [id, r] of Object.entries(ROLES)) {
    const a = state.agents[id] ?? { status: 'idle' };
    const t = a.status === 'working' && state.tasks.find((x) => x.id === a.taskId);
    const extra = `${state.models?.[id] ? ` [${state.models[id]}]` : ''}${state.usage?.[id] ? ` ${tok(state.usage[id])}` : ''}`;
    lines.push(a.status === 'working'
      ? `● ${r.name.padEnd(nameW)}${extra}  ${t ? `T${t.id} ${t.title}` : 'working'}`
      : `○ ${r.name.padEnd(nameW)}${extra}  idle`);
  }
  const feed = Math.max(0, height - lines.length - 2);
  const act = feed ? state.activity.slice(-feed) : [];
  for (const a of act) lines.push(`${hhmm(a.t)} ${a.agent}: ${a.text}`.replace(/\s+/g, ' '));
  return lines.map((l) => clip(l, width)).join('\n');
}

const HELP = 'Type a wish for the Lead, @designer/@frontend/@backend/@qa/@researcher <task> for a direct fresh-context task, or: /pause /resume /stop /tasks /task <id> /agents <n> /restart <id> /clear /merge /done <text> /model <role|all> <name|default> /budget <usd|off> /stats /provider [name] /hub /web /quit /help';

export function statsText(state) {
  const tok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n ?? 0));
  const detail = Object.values(state.usageDetail ?? {});
  const input = detail.reduce((a, d) => a + (d?.input ?? 0), 0);
  const cacheRead = detail.reduce((a, d) => a + (d?.cacheRead ?? 0), 0);
  const cacheWrite = detail.reduce((a, d) => a + (d?.cacheWrite ?? 0), 0);
  const output = detail.reduce((a, d) => a + (d?.output ?? 0), 0);
  const cost = detail.reduce((a, d) => a + (d?.costUsd ?? 0), 0);
  const total = Object.values(state.usage ?? {}).reduce((a, b) => a + b, 0);
  const promptTok = input + cacheRead + cacheWrite;
  const cachePct = promptTok > 0 ? Math.round((cacheRead / promptTok) * 100) : 0;
  const st = state.stats ?? {};
  return [
    `Tokens: ${tok(total)}${cost > 0 ? ` ($${cost.toFixed(3)})` : ''}${state.runBudgetUsd ? ` · per-run cap $${state.runBudgetUsd.toFixed(2)}` : ''}`,
    `  input ${tok(input)} · cache read ${tok(cacheRead)} (${cachePct}% hit) · cache write ${tok(cacheWrite)} · output ${tok(output)}`,
    'Efficiency:',
    `  Haiku / fast-tier runs: ${st.haikuRuns ?? 0} · Sonnet / full runs: ${st.sonnetRuns ?? 0}`,
    `  Zero-tool single-pass reviews: ${st.zeroToolReviews ?? 0} · Trivial fast-merges (no review): ${st.trivialMerges ?? 0}`,
    `  Direct isolated tasks (@role): ${st.directTasks ?? 0} · Conflicts caught before review: ${st.conflictPreempts ?? 0} · Loops stopped: ${st.loopsStopped ?? 0}`,
  ].join('\n');
}

export function tasksText(state) {
  const out = [];
  for (const s of STATUSES) {
    const ts = state.tasks.filter((t) => t.status === s);
    out.push(`${s} (${ts.length})`, ...ts.map((t) => `  T${t.id} [${t.role}${t.complexity ? `/${t.complexity}` : ''}] ${t.title}`));
  }
  return out.join('\n');
}

export function taskText(state, id) {
  const t = state.tasks.find((x) => x.id === id);
  if (!t) return `No task T${id}.`;
  const notes = t.notes.map((n) => `  - ${n}`);
  const meta = [
    `status ${t.status}`, `role ${t.role}`,
    ...(t.complexity ? [`size ${t.complexity}`] : []),
    ...(t.isolated ? ['isolated context'] : []),
    `attempts ${t.attempts}`, `review rounds ${t.reviewRounds}`,
    ...(t.commit ? [`commit ${t.commit}`] : []),
    ...(t.costUsd ? [`$${t.costUsd.toFixed(3)}`] : []),
  ].join(' · ');
  return [`T${t.id} ${t.title}`, meta,
    t.description ?? '',
    ...(t.files?.length ? [`files: ${t.files.join(', ')}`] : []),
    ...(notes.length ? ['notes:', ...notes] : [])].join('\n');
}

export function providersText(state) {
  const list = state.providers?.length
    ? state.providers
    : [{ name: state.provider || 'antigravity', label: state.providerLabel || state.provider || 'antigravity' }];
  const active = list.find((p) => p.name === state.provider) ?? list[0];
  return [
    `Active provider: ${active.name} – ${active.label}`,
    'Profiles:',
    ...list.map((p) => `  ${p.name === active.name ? '*' : ' '} ${p.name} – ${p.label}`),
    '',
    'Use /provider <name> to switch. Profiles live in .agentherd/providers.json; restart agentherd after editing it.',
  ].join('\n');
}

export function openUrl(url) {
  execFile('open', [url], () => {});
}

export function startTui(port, folder) {
  const out = process.stdout;
  let state = null, disconnected = false, page = null, flash = '', timer = null, last = 0;
  const rl = readline.createInterface({ input: process.stdin, output: out, prompt: '> ' });

  const draw = () => {
    timer = null; last = Date.now();
    if (page !== null) return;
    const body = state ? renderView(state, { width: out.columns || 80, height: out.rows || 24, disconnected }) : 'Connecting…';
    out.write('\x1b[H\x1b[2J' + body + '\n' + (flash ? clip(flash, out.columns || 80) + '\n' : ''));
    rl.prompt(true);
  };
  const schedule = () => { if (!timer) timer = setTimeout(draw, Math.max(0, 250 - (Date.now() - last))); };
  const say = (m) => { flash = m; schedule(); };

  const unsub = subscribe(port, (s) => { state = s; schedule(); }, (st) => { disconnected = st === 'disconnected'; schedule(); });
  let done = false;
  const detach = (msg, code = 0) => {
    if (done) return;
    done = true;
    unsub(); clearTimeout(timer); rl.close();
    out.write('\x1b[H\x1b[2J' + msg + '\n');
    process.exit(code);
  };
  const post = async (p, body) => {
    try {
      const r = await api(port, 'POST', p, body);
      return r._status >= 400 ? { error: r.error ?? `error ${r._status}` } : { ok: true, data: r };
    } catch (e) { return { error: `daemon unreachable: ${e.message}` }; }
  };
  const postErr = async (p, body) => (await post(p, body)).error ?? null;

  rl.on('SIGINT', () => detach('Team keeps working in the background. Run agentherd again to watch.'));
  rl.on('close', () => detach('Team keeps working in the background. Run agentherd again to watch.'));
  rl.on('line', async (raw) => {
    const line = raw.trim();
    if (page !== null) { if (!line) { page = null; draw(); } return; }
    if (!line) return;
    if (!line.startsWith('/')) {
      const r = await post('/api/message', { text: line });
      if (r.error) return say(r.error);
      return say(r.data?.taskId ? `→ direct task T${r.data.taskId} for ${r.data.routed} (fresh context)` : '→ sent to team');
    }
    const [cmd, arg] = line.split(/\s+/);
    const show = (text) => { page = text; out.write('\x1b[H\x1b[2J' + text + '\n\n(Enter to return)\n'); rl.prompt(true); };
    switch (cmd) {
      case '/pause': case '/resume': return say((await postErr('/api/control', { action: cmd.slice(1) })) ?? (cmd === '/pause' ? 'Paused.' : 'Resumed.'));
      case '/stop': {
        const e = await postErr('/api/control', { action: 'stop' });
        return e ? say(e) : detach('Team stopped.');
      }
      case '/done': {
        const text = line.slice('/done'.length).trim();
        return say((await postErr('/api/control', { definitionOfDone: text })) ?? (text ? `Definition of done set: ${text}` : 'Definition of done cleared.'));
      }
      case '/model': {
        const [, role, model] = line.split(/\s+/);
        if (!role || !model) return say(`Usage: /model <all|${Object.keys(ROLES).join('|')}> <haiku|sonnet|opus|gemini-4-neon-medium|claude-sonnet-5-5-high|...|default>`);
        const m = model === 'default' ? '' : model;
        if (role === 'all') return say((await postErr('/api/control', { globalModel: m })) ?? `All agents now use ${m || 'automatic model tiering'}.`);
        return say((await postErr('/api/control', { role, model: m })) ?? `${role} now uses ${m || 'its default model'}.`);
      }
      case '/hub': openUrl('http://localhost:4320'); return say('Opening the home page at http://localhost:4320');
      case '/merge': {
        const b = state?.merge?.branch;
        if (!b) return say('Your project is on a detached checkout; check out a branch first.');
        if (arg !== 'yes') return say(`This merges the team's work into ${b} (one merge commit; undo with git reset --hard ORIG_HEAD). Type /merge yes to do it.`);
        return say((await postErr('/api/control', { action: 'mergeToBranch' })) ?? `Merged into ${b}.`);
      }
      case '/clear': return say((await postErr('/api/control', { action: 'clearBacklog' })) ?? 'Backlog cleared.');
      case '/restart': {
        const id = Number(String(arg ?? '').replace(/^T/i, ''));
        if (!id) return say('Usage: /restart <id>');
        return say((await postErr('/api/control', { action: 'restart', taskId: id })) ?? `T${id} restarted.`);
      }
      case '/agents': return say((await postErr('/api/control', { maxAgents: Number(arg) })) ?? `Max agents set to ${arg}.`);
      case '/budget': {
        if (!arg) return say(state?.runBudgetUsd ? `Per-run budget cap: $${state.runBudgetUsd.toFixed(2)} (use /budget off to clear)` : 'No per-run budget cap set. Usage: /budget <usd|off>');
        if (arg === 'off' || arg === '0') return say((await postErr('/api/control', { runBudgetUsd: null })) ?? 'Per-run budget cap cleared.');
        const n = Number(arg);
        if (!Number.isFinite(n) || n <= 0) return say('Usage: /budget <usd|off> (e.g. /budget 0.50)');
        return say((await postErr('/api/control', { runBudgetUsd: n })) ?? `Per-run budget cap set to $${n.toFixed(2)}.`);
      }
      case '/stats': return show(state ? statsText(state) : 'No state yet.');
      case '/provider':
        if (!arg) return show(state ? providersText(state) : 'No state yet.');
        return say((await postErr('/api/control', { provider: arg })) ?? `Provider set to ${arg}.`);
      case '/tasks': return show(state ? tasksText(state) : 'No state yet.');
      case '/task': if (!arg) return say('Usage: /task <id>'); return show(state ? taskText(state, Number(String(arg ?? '').replace(/^T/i, ''))) : 'No state yet.');
      case '/web': openUrl(`http://localhost:${port}`); return say(`Opening http://localhost:${port}`);
      case '/quit': return detach('Team keeps working in the background. Run agentherd again to watch.');
      default: return say(HELP);
    }
  });
  out.on('resize', schedule);
  draw();
}
