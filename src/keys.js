// API keys the owner enters on the home page, for the agents' helper tools (image generation).
// Stored in ~/.agentherd/keys.json, readable only by the owner; the browser never gets a value back.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const KEYS = [
  { name: 'HF_API_KEY_ID', label: 'Higgsfield key ID', group: 'Higgsfield (images, first choice)', url: 'https://cloud.higgsfield.ai' },
  { name: 'HF_API_KEY_SECRET', label: 'Higgsfield key secret', group: 'Higgsfield (images, first choice)', url: 'https://cloud.higgsfield.ai' },
  { name: 'FAL_KEY', label: 'fal.ai key', group: 'fal.ai (images)', url: 'https://fal.ai/dashboard/keys' },
  { name: 'OPENAI_API_KEY', label: 'OpenAI API key', group: 'OpenAI (images)', url: 'https://platform.openai.com/api-keys' },
];
const NAMES = new Set(KEYS.map((k) => k.name));

const file = () => path.join(process.env.AGENTHERD_HOME ?? path.join(os.homedir(), '.agentherd'), 'keys.json');

export function loadKeys() {
  try {
    const v = JSON.parse(fs.readFileSync(file(), 'utf8'));
    return Object.fromEntries(Object.entries(v).filter(([k, s]) => NAMES.has(k) && typeof s === 'string' && s));
  } catch { return {}; }
}

// the agents' environment: keys saved on the home page win over the shell's
export const withKeys = (env) => ({ ...env, ...loadKeys() });

// what the page may see: set or not, where from, the last 4 characters
export function keyStatus(env = process.env) {
  const saved = loadKeys();
  return KEYS.map(({ name, label, group, url }) => {
    const v = saved[name] ?? env[name];
    return { name, label, group, url, set: !!v, source: saved[name] ? 'saved' : env[name] ? 'shell' : null, last4: v && v.length >= 12 ? v.slice(-4) : null };
  });
}

// updates: { NAME: 'value' } sets, { NAME: '' | null } removes; returns an error text or null
export function saveKeys(updates) {
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) return 'keys must be an object';
  const next = loadKeys();
  for (const [name, value] of Object.entries(updates)) {
    if (!NAMES.has(name)) return `unknown key ${name}`;
    if (value === null || value === '') { delete next[name]; continue; }
    if (typeof value !== 'string' || value.length > 500 || /\s/.test(value.trim()) || !value.trim()) return `${name} must be one line of text without spaces`;
    // fal keys are fal_sk_<32 hex> (new) or <key id>:<key secret> (old); half of one fails only later, inside an agent run
    if (name === 'FAL_KEY' && !/^(fal_sk_[0-9a-f]{32}|[^:]+:[^:]+)$/i.test(value.trim())) return 'that fal.ai key looks incomplete: it is fal_sk_ followed by 32 characters (or key_id:key_secret); copy the whole key';
    next[name] = value.trim();
  }
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file() + '.tmp', JSON.stringify(next, null, 2), { mode: 0o600 });
  fs.renameSync(file() + '.tmp', file());
  fs.chmodSync(file(), 0o600); // an older file may have wider permissions
  return null;
}
