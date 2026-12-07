import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detect, staticFile } from '../src/preview.js';
import { parseArgs as shotArgs } from '../src/tools/shot-mac.js';
import { parseArgs as imageArgs, openaiSize } from '../src/tools/image.js';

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
