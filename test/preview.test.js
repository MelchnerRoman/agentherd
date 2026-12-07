import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detect, staticFile } from '../src/preview.js';
import { parseArgs as shotArgs } from '../src/tools/shot-mac.js';
import { parseArgs as imageArgs, openaiSize, higgsfieldShape, _higgsfield } from '../src/tools/image.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ah-pv-'));

test('preview: a dev script wins, else the first folder with an index.html', () => {
  const d = tmp();
  assert.equal(detect(d), null);
  fs.mkdirSync(path.join(d, 'dist'));
  fs.writeFileSync(path.join(d, 'dist', 'index.html'), '<h1>hi</h1>');
  assert.deepEqual(detect(d), { kind: 'static', root: path.join(d, 'dist') });
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ scripts: { start: 'node s.js', dev: 'vite' } }));
  assert.deepEqual(detect(d), { kind: 'npm', script: 'dev' });
});

test('preview: static files never leave the root', () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'index.html'), 'x');
  fs.writeFileSync(path.join(d, 'game.js'), 'x');
  assert.equal(staticFile(d, '/preview/').file, path.join(d, 'index.html'));
  assert.equal(staticFile(d, '/preview/game.js').type, 'text/javascript');
  assert.equal(staticFile(d, '/preview/../../etc/passwd'), null);
  assert.equal(staticFile(d, '/preview/%2e%2e/%2e%2e/etc/passwd'), null);
});

test('helper scripts parse their arguments', () => {
  assert.deepEqual(shotArgs(['.agentherd-shots/a.png', '--', 'build/My.app']), { out: '.agentherd-shots/a.png', wait: 2, cmd: ['build/My.app'] });
  assert.ok(shotArgs(['a.png']).error); // no command
  assert.deepEqual(imageArgs(['a hero sprite', 'assets/hero.png', '--size', '512x768']), { prompt: 'a hero sprite', out: 'assets/hero.png', width: 512, height: 768 });
  assert.ok(imageArgs(['prompt', 'out.jpg']).error);
  assert.equal(openaiSize(512, 768), '1024x1536');
});

test('Higgsfield: closest aspect ratio, submit, poll the status_url, download images[0].url', async () => {
  assert.deepEqual(higgsfieldShape(1024, 1024), { aspect_ratio: '1:1', resolution: '720p' });
  assert.deepEqual(higgsfieldShape(1920, 1080), { aspect_ratio: '16:9', resolution: '1080p' });
  assert.deepEqual(higgsfieldShape(512, 768), { aspect_ratio: '2:3', resolution: '720p' });
  const calls = [];
  const replies = [
    { status: 'queued', request_id: 'r1', status_url: 'https://api.higgsfield.ai/requests/r1/status' },
    { status: 'in_progress' },
    { status: 'completed', images: [{ url: 'https://cdn.example/img.png' }] },
  ];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url, method: opts.method ?? 'GET', auth: opts.headers?.Authorization, body: opts.body });
    if (url.startsWith('https://cdn.')) return new Response(Buffer.from('PNGDATA'));
    return Response.json(replies.shift());
  };
  try {
    const img = await _higgsfield({ prompt: 'a knight sprite', width: 1024, height: 1024 }, 'id:secret', { sleep: async () => {} });
    assert.equal(img.toString(), 'PNGDATA');
  } finally { globalThis.fetch = realFetch; }
  assert.equal(calls[0].url, 'https://api.higgsfield.ai/higgsfield-ai/soul/standard');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].auth, 'Key id:secret');
  assert.deepEqual(JSON.parse(calls[0].body), { prompt: 'a knight sprite', aspect_ratio: '1:1', resolution: '720p', batch_size: 1 });
  assert.deepEqual(calls.slice(1, 3).map((c) => c.url), ['https://api.higgsfield.ai/requests/r1/status', 'https://api.higgsfield.ai/requests/r1/status']);
  assert.equal(calls[3].url, 'https://cdn.example/img.png');
});
