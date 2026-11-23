import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The folders agentHerd has run in, for the home page. AGENTHERD_HOME moves it (tests).
const file = () => path.join(process.env.AGENTHERD_HOME ?? path.join(os.homedir(), '.agentherd'), 'projects.json');

export function listProjects() {
  try {
    const list = JSON.parse(fs.readFileSync(file(), 'utf8'));
    return Array.isArray(list) ? list.filter((p) => typeof p?.folder === 'string') : [];
  } catch { return []; }
}

const save = (list) => {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file() + '.tmp', JSON.stringify(list, null, 2));
  fs.renameSync(file() + '.tmp', file());
};

export function registerProject(folder) {
  folder = path.resolve(folder);
  save([{ folder, lastUsed: Date.now() }, ...listProjects().filter((p) => p.folder !== folder)]);
}

export function forgetProject(folder) {
  folder = path.resolve(folder);
  save(listProjects().filter((p) => p.folder !== folder));
}
