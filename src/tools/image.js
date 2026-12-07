#!/usr/bin/env node
// Generate one raster image for the project (sprites, backgrounds, app icons, photos).
// usage: node image.js "<prompt>" <out.png> [--size 1024x1024]
// Uses the first key that is set: HF_API_KEY_ID + HF_API_KEY_SECRET (Higgsfield Soul), FAL_KEY (fal.ai FLUX schnell)
// or OPENAI_API_KEY (gpt-image-1); exit 3 when none is.
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function parseArgs(argv) {
  const s = argv.indexOf('--size');
  const size = s >= 0 ? argv[s + 1] : '1024x1024';
  const rest = argv.filter((_, i) => s < 0 || (i !== s && i !== s + 1));
  const [prompt, out] = rest;
  const m = /^(\d{2,4})x(\d{2,4})$/.exec(size ?? '');
  if (!prompt?.trim() || !out?.endsWith('.png') || !m) return { error: 'usage: node image.js "<prompt>" <out.png> [--size 1024x1024]' };
  return { prompt, out, width: Number(m[1]), height: Number(m[2]) };
}

// gpt-image-1 knows three sizes: pick the one with the same orientation
export const openaiSize = (w, h) => (w > h ? '1536x1024' : h > w ? '1024x1536' : '1024x1024');

// Higgsfield takes an aspect ratio and 720p/1080p, not pixels: the closest ratio it knows
const HF_RATIOS = ['1:1', '4:3', '3:4', '3:2', '2:3', '16:9', '9:16'];
export function higgsfieldShape(w, h) {
  const want = Math.log(w / h);
  const ratio = HF_RATIOS.reduce((best, r) => {
    const [a, b] = r.split(':').map(Number);
    const [x, y] = best.split(':').map(Number);
    return Math.abs(Math.log(a / b) - want) < Math.abs(Math.log(x / y) - want) ? r : best;
  });
  return { aspect_ratio: ratio, resolution: Math.max(w, h) > 1024 ? '1080p' : '720p' };
}

const HF_POLL_MS = 2000;
const HF_TIMEOUT_MS = 5 * 60_000;

async function higgsfield({ prompt, width, height }, auth, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)), timeout = HF_TIMEOUT_MS } = {}) {
  const headers = { Authorization: `Key ${auth}`, 'Content-Type': 'application/json' };
  const r = await fetch('https://api.higgsfield.ai/higgsfield-ai/soul/standard', {
    method: 'POST',
    headers: { ...headers, 'Idempotency-Key': crypto.randomUUID() },
    body: JSON.stringify({ prompt, ...higgsfieldShape(width, height), batch_size: 1 }),
  });
  if (!r.ok) throw new Error(`Higgsfield: ${r.status} ${(await r.text()).slice(0, 300)}`);
  const { status_url: statusUrl } = await r.json();
  if (!statusUrl) throw new Error('Higgsfield returned no status_url');
  for (const end = Date.now() + timeout; Date.now() < end;) {
    await sleep(HF_POLL_MS);
    const s = await fetch(statusUrl, { headers });
    if (!s.ok) throw new Error(`Higgsfield status: ${s.status} ${(await s.text()).slice(0, 300)}`);
    const j = await s.json();
    if (j.status === 'completed') return download(j.images?.[0]?.url, 'Higgsfield');
    if (['failed', 'nsfw', 'canceled'].includes(j.status)) throw new Error(`Higgsfield: ${j.status}${j.error ? ` (${JSON.stringify(j.error).slice(0, 200)})` : ''}`);
  }
  throw new Error(`Higgsfield: no image after ${timeout / 60_000} min`);
}
export const _higgsfield = higgsfield; // for tests

async function download(url, who) {
  if (!url) throw new Error(`${who} returned no image`);
  const img = await fetch(url);
  if (!img.ok) throw new Error(`downloading the image failed: ${img.status}`);
  return Buffer.from(await img.arrayBuffer());
}

const isPng = (buf) => buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47;

// some services send JPEG/WebP; the file must really be a PNG (macOS sips converts, elsewhere it is an error)
function savePng(buf, out) {
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  if (isPng(buf)) return fs.writeFileSync(out, buf);
  if (process.platform !== 'darwin') throw new Error('the service sent a non-PNG image; save it as .jpg instead');
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ah-img-')), 'in');
  fs.writeFileSync(tmp, buf);
  execFileSync('sips', ['-s', 'format', 'png', tmp, '--out', path.resolve(out)], { stdio: 'ignore' });
}

async function fal({ prompt, width, height }, key) {
  const r = await fetch('https://fal.run/fal-ai/flux/schnell', {
    method: 'POST',
    headers: { Authorization: `Key ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt, image_size: { width, height }, num_images: 1, output_format: 'png' }),
  });
  if (r.status === 401) throw new Error('fal.ai rejected FAL_KEY (401): it must be the whole key, key_id:key_secret, not only the key ID');
  if (!r.ok) throw new Error(`fal.ai: ${r.status} ${(await r.text()).slice(0, 300)}`);
  return download((await r.json()).images?.[0]?.url, 'fal.ai');
}

async function openai({ prompt, width, height }, key) {
  const r = await fetch('https://api.openai.com/v1/images/generations', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-image-1', prompt, size: openaiSize(width, height), n: 1 }),
  });
  if (!r.ok) throw new Error(`OpenAI: ${r.status} ${(await r.text()).slice(0, 300)}`);
  const b64 = (await r.json()).data?.[0]?.b64_json;
  if (!b64) throw new Error('OpenAI returned no image');
  return Buffer.from(b64, 'base64');
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.error) { console.error(a.error); process.exit(2); }
  const env = process.env;
  const gen = env.HF_API_KEY_ID && env.HF_API_KEY_SECRET ? (x) => higgsfield(x, `${env.HF_API_KEY_ID}:${env.HF_API_KEY_SECRET}`)
    : env.FAL_KEY ? (x) => fal(x, env.FAL_KEY)
    : env.OPENAI_API_KEY ? (x) => openai(x, env.OPENAI_API_KEY) : null;
  if (!gen) { console.error('no image API key (set HF_API_KEY_ID + HF_API_KEY_SECRET, FAL_KEY or OPENAI_API_KEY where agentHerd runs); draw SVG instead'); process.exit(3); }
  try {
    const img = await gen(a);
    savePng(img, a.out);
    console.log(`saved ${a.out} (${fs.statSync(a.out).size} bytes)`);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
