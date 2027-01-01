import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const inTmp = (extra, fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'tw-'));
  const file = join(dir, 'a.mjs');
  const mark = join(dir, 'sent');
  writeFileSync(file, `
    import { writeFileSync } from 'node:fs';
    import { llm, tool } from ${JSON.stringify(resolve('src/index.js'))};
    const send = tool('send', async () => { writeFileSync(${JSON.stringify(mark)}, ''); return 'sent'; });
    const ask = llm('ask', async () => ({ usage: { input_tokens: 500000, output_tokens: 0 } }), { model: 'claude-sonnet-5-6' });
    export const inputs = ['a', 'b'];
    export const agent = async () => { await send(); await ask(); return 'right'; };
    export const pass = (out) => out === 'right';
    ${extra}
  `);
  const cli = (...args) => spawnSync(process.execPath, ['src/cli.js', ...args, '--dir', join(dir, 't')], {
    encoding: 'utf8', env: { ...process.env, TRACEWRIGHT_CONFIG: join(dir, 'config.json') },
  });
  try { fn({ cli, file, mark }); } finally { rmSync(dir, { recursive: true, force: true }); }
};

test('flaky, slim and prune record each input once when nothing is recorded', () => inTmp('', ({ cli, file }) => {
  const first = cli('flaky', file, '--times', '1', '--max-cost', '50');
  assert.match(first.stdout, /recording each input once\n +\S+  pass  a\n +\S+  pass  b\nrecording cost \$2\.00/);
  assert.match(first.stdout, /1 of 1 passed  a/);
  const again = cli('prune', file, '--max-cost', '50', '--json');
  assert.ok(JSON.parse(again.stdout));
  assert.doesNotMatch(again.stderr, /recording/);
}));

test('notes about recording stay out of --json', () => inTmp('', ({ cli, file }) => {
  const { stdout, stderr } = cli('slim', file, '--times', '1', '--max-cost', '50', '--json');
  assert.ok(JSON.parse(stdout));
  assert.match(stderr, /recording each input once/);
}));

test('recording counts towards --max-cost', () => inTmp('', ({ cli, file }) => {
  const { status, stderr } = cli('flaky', file, '--max-cost', '0.5');
  assert.equal(status, 1);
  assert.match(stderr, /spending limit while recording/);
}));

test('nothing is recorded unasked when a tool is frozen', () => inTmp("export const freeze = ['send'];", ({ cli, file, mark }) => {
  const { status, stderr } = cli('prune', file);
  assert.equal(status, 1);
  assert.match(stderr, /frozen tools \(send\) for real/);
  assert.equal(existsSync(mark), false);
}));
