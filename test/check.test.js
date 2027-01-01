import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check, tool, trace, wrap } from '../src/index.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'shorn-'));
const pass = (out) => out === 'right';
/** An agent that gives these results in order, then keeps repeating the last one. */
const script = (results) => async () => ((results.length > 1 ? results.shift() : results[0]) ? 'right' : 'wrong');
const base = (...inputs) => inputs.map((input) => ({ input, passed: 5, total: 5 }));

async function checking(agent, opts) {
  const dir = tmp();
  try {
    return await check(agent, { dir, pass, ...opts });
  } finally {
    rmSync(dir, { recursive: true });
  }
}

test('check: a broken agent fails right away', async () => {
  const report = await checking(script([0]), { inputs: ['q'], baseline: base('q') });
  assert.deepEqual([report.worse, report.inputs[0].change, report.reruns], [true, 'worse', 5]);
});

test('check: one unlucky run is tried again and does not fail the check', async () => {
  const report = await checking(script([0, 1]), { inputs: ['q'], baseline: base('q') });
  assert.equal(report.worse, false);
  assert.deepEqual([report.inputs[0].passed, report.inputs[0].total, report.reruns], [10, 10, 15]);
});

test('check: a drop that holds up when tried again fails', async () => {
  const report = await checking(script([1, 1, 0, 0, 0, 1, 1, 0]), { inputs: ['q'], baseline: base('q') });
  assert.deepEqual([report.worse, report.inputs[0].passed, report.inputs[0].total], [true, 2, 10]);
});

test('check: small drops on many inputs add up', async () => {
  const inputs = Array.from({ length: 8 }, (_, i) => i);
  let n = 0;
  const report = await checking(async () => (n++ % 5 === 0 ? 'wrong' : 'right'), { inputs, baseline: base(...inputs) });
  assert.ok(report.inputs.every((r) => r.change === 'unclear'));
  assert.deepEqual([report.overall.change, report.worse], ['worse', true]);
});

test('check: runs tools for real, except frozen ones', async () => {
  const dir = tmp();
  const ran = { read: 0, send: 0 };
  const read = tool('read', async () => (ran.read++, 'right'));
  const send = tool('send', async () => (ran.send++, 'sent'));
  const sent = [];
  const agent = async () => { const out = await read(); sent.push(await send()); return out; };
  let id;
  await trace('a', (h) => ((id = h.id), agent()), { dir, meta: { input: 'q' } });
  const opts = { dir, pass, inputs: ['q'], times: 2, freeze: ['send'] };
  await check(agent, { ...opts, recordings: new Map([['"q"', id]]) });
  assert.deepEqual(ran, { read: 3, send: 1 });
  assert.deepEqual(sent, ['sent', 'sent', 'sent']);
  await check(agent, opts);
  assert.deepEqual([ran.send, sent.at(-1)], [1, null], 'still not run without a recording');
  rmSync(dir, { recursive: true });
});

test('check: a failed model call or the spending limit is not a worse agent', async () => {
  const client = wrap({ messages: { create: async () => { throw new Error('429 rate limited'); } } });
  const report = await checking(() => client.messages.create({}), { inputs: ['q'], baseline: base('q') });
  assert.match(report.stopped, /429/);
  assert.equal(report.worse, false);
  const limited = await checking(script([1]), { inputs: ['a', 'b'], baseline: base('a', 'b'), maxReruns: 7 });
  assert.match(limited.stopped, /7 reruns/);
  assert.equal(limited.inputs.length, 1);
});

test('the check command: baseline, exit codes, CI and --save', () => {
  const dir = tmp();
  const file = join(dir, 'demo.mjs');
  const saved = join(dir, 'demo.baseline.json');
  const write = (inputs) => writeFileSync(file, `
    export const inputs = ${JSON.stringify(inputs)};
    export const agent = async () => (process.env.BROKEN ? 'wrong' : 'right');
    export const pass = (out) => out === 'right';
  `);
  write(['q']);
  const cli = (args = [], env = {}) => {
    const { CI, ...rest } = process.env;
    const r = spawnSync(process.execPath, ['src/cli.js', 'check', file, '--dir', join(dir, 't'), ...args], { encoding: 'utf8', env: { ...rest, ...env } });
    return [r.status, r.stdout + r.stderr];
  };
  let [code, out] = cli([], { CI: 'true' });
  assert.equal(code, 2);
  assert.match(out, /no baseline/);
  assert.equal(existsSync(saved), false);

  [code, out] = cli();
  assert.equal(code, 0);
  assert.ok(out.includes(`saved to ${saved}:`), 'the full path when it is outside this folder');
  const first = readFileSync(saved, 'utf8');
  assert.deepEqual(JSON.parse(first), { inputs: [{ input: 'q', passed: 5, total: 5 }] });

  assert.equal(cli([], { CI: 'true' })[0], 0);
  [code, out] = cli([], { BROKEN: '1' });
  assert.equal(code, 1);
  assert.match(out, /WORSE {2}0 of 5 passed, was 5 of 5 {2}q/);
  assert.equal(readFileSync(saved, 'utf8'), first, 'a failed check leaves the baseline alone');

  write(['q', 'new one']);
  [code, out] = cli([], { CI: 'true' });
  assert.equal(code, 2);
  assert.match(out, /missing some inputs/);
  assert.equal(cli()[0], 0);
  assert.equal(JSON.parse(readFileSync(saved, 'utf8')).inputs.length, 2);

  assert.equal(cli(['--save'], { BROKEN: '1' })[0], 0);
  assert.equal(JSON.parse(readFileSync(saved, 'utf8')).inputs[0].passed, 0);
  writeFileSync(file, `${readFileSync(file, 'utf8')}\nexport const freeze = ['send'];`);
  assert.match(cli()[1], /frozen tools \(send\) return null/);
  write([]);
  [code, out] = cli();
  assert.equal(code, 2, 'nothing was checked');
  assert.match(out, /inputs is empty/);
  writeFileSync(file, "export const agent = async () => (process.env.QUIT ? process.exit(0) : 'right'); export const pass = (out) => out === 'right';");
  assert.equal(cli(['--save'])[0], 0);
  [code, out] = cli([], { QUIT: '1' });
  assert.equal(code, 2, 'an agent that quits is not a passed check');
  assert.match(out, /process\.exit/);
  writeFileSync(saved, '{oops');
  [code, out] = cli();
  assert.equal(code, 2);
  assert.match(out, /damaged/);
  rmSync(dir, { recursive: true });
});
