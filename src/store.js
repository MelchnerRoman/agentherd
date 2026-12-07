import fs from 'node:fs';
import path from 'node:path';
import { ROLES as ROLE_DEFS } from './roles.js';

const ROLES = Object.keys(ROLE_DEFS);
export const STATUSES =['backlog', 'in_progress', 'review', 'done', 'blocked'];
const statePath = (folder) => path.join(folder, '.agentherd', 'state.json');

export function loadState(folder) {
  try {
    const state = JSON.parse(fs.readFileSync(statePath(folder), 'utf8'));
    // a moved project: the stored path is stale, and saving there would recreate the old folder
    state.folder = path.resolve(folder);
    // ponytail: states from before dodChanged existed; the activity log keeps 200 lines, so very old DoD edits are missed
    state.dodChanged ??= !!state.definitionOfDone && (state.activity ?? []).some((a) => a.text?.startsWith('definition of done: '));
    return state;
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

export function saveState(state) {
  const file = statePath(state.folder);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(state, null, 2));
  fs.renameSync(file + '.tmp', file);
}

// brief: start with a kickoff brief the owner approves before anything is built
export function createState(folder, { goal, existingCode, definitionOfDone = '', brief = false }) {
  const state = {
    folder, goal, definitionOfDone, dodChanged: false, existingCode, provider: 'antigravity',
    status: 'running', resumeAt: null, maxAgents: ROLES.length, nextId: 1, phase: brief ? 'brief' : 'build',
    tasks: [], messages: [], activity: [],
    agents: Object.fromEntries(ROLES.map((r) => [r, { status: 'idle', taskId: null }])),
  };
  if (existingCode) {
    addTask(state, {
      title: 'Research the existing codebase',
      description: 'Write docs/TEAM_NOTES.md covering stack, structure, and how to run/test.',
      role: 'researcher', createdBy: 'system',
    });
  }
  saveState(state);
  return state;
}

export function addTask(state, { title, description, role, createdBy, files, context, complexity, needsWeb, isolated }) {
  const task = {
    id: state.nextId++, title, description, role, status: 'backlog', createdBy,
    attempts: 0, reviewRounds: 0, notes: [], branch: null, commit: null, reviewing: false,
    ...(Array.isArray(files) && files.length ? { files: files.filter((f) => typeof f === 'string' && f.trim()).slice(0, 12) } : {}),
    ...(typeof context === 'string' && context.trim() ? { context: context.trim().slice(0, 1000) } : {}),
    ...(complexity && ['small', 'medium', 'large'].includes(complexity) ? { complexity } : {}),
    ...(needsWeb ? { needsWeb: true } : {}),
    ...(isolated ? { isolated: true } : {}),
  };
  state.tasks.push(task);
  return task;
}

export function counts(state) {
  const c = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const t of state.tasks) c[t.status]++;
  return c;
}

export function log(state, agent, text) {
  state.activity.push({ t: Date.now(), agent, text });
  if (state.activity.length > 200) state.activity.splice(0, state.activity.length - 200);
}
