#!/usr/bin/env node
// Generate one raster image for the project (sprites, backgrounds, app icons, photos).
// usage: node image.js "<prompt>" <out.png> [--size 1024x1024]
// Uses FAL_KEY (fal.ai FLUX schnell) or OPENAI_API_KEY (gpt-image-1), whichever is set; exit 3 when neither is.
import fs from 'node:fs';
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

async function fal({ prompt, width, height }, key) {
  const r = await fetch('https://fal.run/fal-ai/flux/schnell', {
    method: 'POST',
    headers: { Authorization: `Key ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt, image_size: { width, height }, num_images: 1, output_format: 'png' }),
  });
  if (!r.ok) throw new Error(`fal.ai: ${r.status} ${(await r.text()).slice(0, 300)}`);
  const url = (await r.json()).images?.[0]?.url;
  if (!url) throw new Error('fal.ai returned no image');
  const img = await fetch(url);
  if (!img.ok) throw new Error(`downloading the image failed: ${img.status}`);
  return Buffer.from(await img.arrayBuffer());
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
  const gen = process.env.FAL_KEY ? (x) => fal(x, process.env.FAL_KEY)
    : process.env.OPENAI_API_KEY ? (x) => openai(x, process.env.OPENAI_API_KEY) : null;
  if (!gen) { console.error('no image API key (set FAL_KEY or OPENAI_API_KEY where agentHerd runs); draw SVG instead'); process.exit(3); }
  try {
    const png = await gen(a);
    fs.mkdirSync(path.dirname(path.resolve(a.out)), { recursive: true });
    fs.writeFileSync(a.out, png);
    console.log(`saved ${a.out} (${png.length} bytes)`);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
