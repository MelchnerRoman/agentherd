import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// Runs web/index.html's script against a recording stub DOM and feeds it one state.
const html = fs.readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*)<\/script>/)[1];

test('render() shows counts, cards, blocked list and task notes', () => {
  const els = {};
  const mkEl = () => ({ hidden: false, disabled: false, textContent: '', className: '', value: '', children: [], dataset: {}, options: [],
    append(...c) { this.children.push(...c); }, replaceChildren(...c) { this.children = c; }, style: {} });
  let es;
  const ctx = vm.createContext({
    document: { getElementById: (id) => (els[id] ??= mkEl()), createElement: mkEl, querySelectorAll: () => [] },
    Option: function () {}, EventSource: function () { es = this; }, fetch: () => new Promise(() => {}),
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, location: {}, confirm: () => false, console,
  });
  vm.runInContext(script, ctx);

  const t = (id, status, extra = {}) => ({ id, title: `t${id}`, role: 'qa', status, attempts: 1, reviewRounds: 0, notes: [], ...extra });
  es.onmessage({ data: JSON.stringify({
    goal: 'g', folder: '/f', status: 'running', maxAgents: 3, agents: {}, activity: [],
    provider: 'glm', providers: [{ name: 'claude', label: 'Claude Code default' }, { name: 'glm', label: 'Z.ai GLM' }],
    counts: { backlog: 1, in_progress: 0, review: 0, done: 1, blocked: 1 },
    tasks: [t(1, 'backlog'), t(2, 'done'), t(3, 'blocked', { notes: ['why stuck'] })],
  }) });

  const text = (e) => [e.textContent, ...e.children.map((c) => (typeof c === 'string' ? c : text(c)))].join('|');
  const cols = els.board.children.map(text);
  assert.equal(cols.length, 4);
  assert.match(cols[0], /Backlog\|1.*#1 t1/);
  assert.match(cols[1], /In progress\|0.*Nothing here/);
  assert.match(cols[3], /Done\|1.*#2 t2/);
  assert.match(text(els.blocked), /Blocked\|1.*#3 t3/);

  els.blocked.children[1].children[0].onclick(); // select blocked card
  assert.match(text(els.detail), /Notes.*why stuck/);
  assert.equal(els.provider.value, 'glm');
  assert.equal(els.provider.children.length, 2);
});

test('render() switches per-agent model options to Gemini 4 Neon when antigravity provider is active', () => {
  const els = {};
  const mkEl = () => ({ hidden: false, disabled: false, textContent: '', className: '', value: '', children: [], dataset: {}, options: [],
    append(...c) { this.children.push(...c); }, replaceChildren(...c) { this.children = c; this.options = c; }, style: {} });
  let es;
  const ctx = vm.createContext({
    document: { getElementById: (id) => (els[id] ??= mkEl()), createElement: mkEl, querySelectorAll: () => [], activeElement: null },
    Option: function (l, v) { this.textContent = l; this.value = v; }, EventSource: function () { es = this; }, fetch: () => new Promise(() => {}),
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, location: {}, confirm: () => false, console,
  });
  vm.runInContext(script, ctx);
  es.onmessage({ data: JSON.stringify({
    goal: 'g', folder: '/f', status: 'running', maxAgents: 3, agents: {}, activity: [],
    provider: 'antigravity', providers: [{ name: 'antigravity', label: 'Google Antigravity (Gemini 4 Neon)', cli: 'agy' }],
    counts: { backlog: 0, in_progress: 0, review: 0, done: 0, blocked: 0 }, tasks: [],
  }) });
  const firstModelSelect = els.agents.children[0].children[3].children[1];
  assert.ok(firstModelSelect.options.some((o) => o.value === 'gemini-4-neon-medium'));
  // the all-agents Model menu next to Provider offers Gemini 4 Neon and the Claude models served through agy
  assert.ok(els.gmodel.options.some((o) => o.value === 'gemini-4-neon-high'));
  assert.ok(els.gmodel.options.some((o) => o.value === 'claude-sonnet-5-5-high'));
});

test('render() shows goal reached, tokens per agent and the definition of done', () => {
  const els = {};
  const mkEl = () => ({ hidden: false, disabled: false, textContent: '', className: '', value: '', children: [], dataset: {}, options: [],
    append(...c) { this.children.push(...c); }, replaceChildren(...c) { this.children = c; }, style: {} });
  let es;
  const ctx = vm.createContext({
    document: { getElementById: (id) => (els[id] ??= mkEl()), createElement: mkEl, querySelectorAll: () => [], activeElement: null },
    Option: function (l, v) { this.textContent = l; this.value = v; }, EventSource: function () { es = this; }, fetch: () => new Promise(() => {}),
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, location: {}, confirm: () => false, console,
  });
  vm.runInContext(script, ctx);
  es.onmessage({ data: JSON.stringify({
    goal: 'g', folder: '/f', status: 'paused', goalReached: true, definitionOfDone: 'tests pass', maxAgents: 3, agents: {}, activity: [],
    usage: { qa: 12_500, lead: 1_500_000 }, models: { qa: 'opus' }, providers: [], counts: { backlog: 0, in_progress: 0, review: 0, done: 0, blocked: 0 }, tasks: [],
  }) });
  assert.equal(els.status.textContent, 'goal reached');
  assert.equal(els.banner.hidden, false);
  assert.match(els.banner.textContent, /Goal reached/);
  assert.equal(els.doneline.textContent, 'Done when: tests pass');
  assert.equal(els.dod.value, 'tests pass');
  assert.match(els.folder.textContent, /1\.5M tokens used/);
  const text = (e) => [e.textContent, ...(e.children ?? []).map((c) => (typeof c === 'string' ? c : text(c)))].join('|');
  const cards = els.agents.children.map(text);
  assert.ok(cards.some((c) => /QA.*13k tokens/.test(c)));
});

test('render() shows which done tasks are merged into the owner branch', () => {
  const els = {};
  const mkEl = () => ({ hidden: false, disabled: false, textContent: '', className: '', value: '', children: [], dataset: {}, options: [],
    append(...c) { this.children.push(...c); }, replaceChildren(...c) { this.children = c; }, style: {} });
  let es;
  const ctx = vm.createContext({
    document: { getElementById: (id) => (els[id] ??= mkEl()), createElement: mkEl, querySelectorAll: () => [], activeElement: null },
    Option: function () {}, EventSource: function () { es = this; }, fetch: () => new Promise(() => {}),
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, location: {}, confirm: () => false, console,
  });
  vm.runInContext(script, ctx);
  const t = (id) => ({ id, title: `t${id}`, role: 'qa', status: 'done', commit: 'abc', attempts: 1, reviewRounds: 0, notes: [] });
  es.onmessage({ data: JSON.stringify({
    goal: 'g', folder: '/f', status: 'running', maxAgents: 3, agents: {}, activity: [], providers: [],
    counts: { backlog: 0, in_progress: 0, review: 0, done: 2, blocked: 0 }, tasks: [t(1), t(2)],
    merge: { branch: 'main', ahead: 3, unmergedTaskIds: [2] },
  }) });
  const text = (e) => [e.textContent, ...(e.children ?? []).map((c) => (typeof c === 'string' ? c : text(c)))].join('|');
  assert.match(text(els.mergeline), /1 finished task not merged into main yet.*git merge agentherd/);
  const done = text(els.board.children[3]);
  assert.match(done, /#1 t1.*in main/);
  assert.match(done, /#2 t2.*not in main yet/);
});
