#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { loadState, createState } from '../src/store.js';
import { ensureDaemon, ensureHub, readDaemon, api, stopOtherTeams } from '../src/client.js';
import { startTui, openUrl } from '../src/tui.js';

const folder = process.cwd();
const USAGE = `agentHerd – a team of six Claude agents working on the current folder

Usage:
  agentherd         start (or attach to) the team and watch it live
  agentherd stop    stop the team
  agentherd web     open the web dashboard
  agentherd hub     open the home page: all projects, start/stop/switch
  agentherd help    show this text`;

const [cmd] = process.argv.slice(2);
const startTeam = async () => {
  for (const f of await stopOtherTeams(folder)) console.log(`Stopped the team in ${f} (only one team runs at a time).`);
  const d = await ensureDaemon(folder);
  await ensureHub().catch(() => {}); // the dashboard links to it; a team works without it
  return d;
};

try {

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log(USAGE);
  } else if (cmd === 'stop') {
    const d = readDaemon(folder);
    if (!d) console.log('not running');
    else {
      try { await api(d.port, 'POST', '/api/control', { action: 'stop' }); console.log('Team stopped.'); }
      catch { fs.rmSync(path.join(folder, '.agentherd', 'daemon.json'), { force: true }); console.log('not running'); }
    }
  } else if (cmd === 'hub') {
    openUrl(`http://localhost:${await ensureHub()}`);
  } else if (cmd === 'web') {
    const { port } = await startTeam();
    openUrl(`http://localhost:${port}`);
  } else if (cmd) {
    console.error(`Unknown command: ${cmd}\n\n${USAGE}`);
    process.exit(1);
  } else {
    if (!loadState(folder)) {
      const existingCode = fs.readdirSync(folder).some((f) => !['.git', '.agentherd', '.DS_Store'].includes(f));
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const eof = new Promise((r) => rl.once('close', () => r(null)));
      let goal = '', brief = true;
      while (!goal) {
        const a = await Promise.race([eof, rl.question('What should the team build? (an idea, a direction, or leave empty to have them study this code and improve it)\n> ')]);
        if (a === null) { console.error('No goal given.'); process.exit(1); }
        goal = a.trim();
        if (!goal && existingCode) { goal = 'Understand this codebase and improve it'; brief = false; }
      }
      const dod = await Promise.race([eof, rl.question('When is it done? (optional, e.g. "login works, 3 pages, tests pass"; the team pauses once it is met. Leave empty to let the Lead judge)\n> ')]);
      rl.close();
      createState(folder, { goal, existingCode, definitionOfDone: (dod ?? '').trim(), brief });
    }
    const { port } = await startTeam();
    startTui(port, folder);
  }
} catch (e) {
  console.error(`Could not reach the team's background process: ${e.message}`);
  process.exit(1);
}
