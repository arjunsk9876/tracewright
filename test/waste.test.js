import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { check, flaky, llm, tool, trace } from '../src/index.js';
import { usesMore } from '../src/waste.js';

const pass = (out) => out === 'right';
const model = (tokens) => llm('m', async () => ({ usage: { input_tokens: tokens, output_tokens: 0 } }));

async function inTmp(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'tracewright-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true });
  }
}

test('flaky and check count the runs that repeat a tool call, even when every answer is right', () => inTmp(async (dir) => {
  const search = tool('search', async (q) => `about ${q}`);
  let n = 0;
  const agent = async () => {
    await search('a');
    if (n++ % 2) await search('a');
    return 'right';
  };
  const { inputs: [now] } = await check(agent, { dir, pass, inputs: ['q'], times: 4 });
  assert.deepEqual([now.passed, now.repeats.runs, now.repeats.tools], [4, 2, ['search']]);
  assert.equal(now.tokens, undefined, 'no model call, so no token count');

  let id;
  await trace('a', (h) => ((id = h.id), agent()), { dir, meta: { input: 'q' } });
  const { inputs: [seen] } = await flaky(agent, { run: id, dir, pass, times: 4 });
  assert.deepEqual([seen.passed.length, seen.repeats.runs], [4, 2]);
}));

test('another input, or a new result for the same input, is not a repeat', () => inTmp(async (dir) => {
  let n = 0;
  const search = tool('search', async (q) => `about ${q}`);
  const status = tool('status', async () => n++);
  const agent = async () => {
    await search('a');
    await search('b');
    await status();
    await status();
    return 'right';
  };
  const { inputs: [now] } = await check(agent, { dir, pass, inputs: ['q'], times: 2 });
  assert.equal(now.repeats, undefined);
}));

test('check reports more tokens than the baseline, without failing', () => inTmp(async (dir) => {
  const run = async (tokens) => check(async () => (await model(tokens)(), 'right'), {
    dir, pass, inputs: ['q'], times: 4, baseline: [{ input: 'q', passed: 4, total: 4, tokens: 100 }],
  });
  const more = await run(150);
  assert.deepEqual([more.worse, more.inputs[0].moreTokens, more.inputs[0].before.tokens], [false, true, 100]);
  assert.equal((await run(110)).inputs[0].moreTokens, undefined);
}));

test('one long run is not using more', () => {
  assert.equal(usesMore(100, [100, 100, 100, 100, 900]), false);
  assert.equal(usesMore(100, [130, 125, 140, 99, 150]), true);
});

test('the check command saves tokens, reads older baselines, and prints both kinds of waste', () => inTmp((dir) => {
  const file = join(dir, 'a.mjs');
  const saved = join(dir, 'a.baseline.json');
  writeFileSync(file, `
    import { llm, tool } from ${JSON.stringify(resolve('src/index.js'))};
    const search = tool('search', async () => 'page');
    const ask = llm('m', async () => ({ usage: { input_tokens: process.env.LONG ? 300 : 100, output_tokens: 0 } }));
    export const inputs = ['q'];
    export const agent = async () => { await search('a'); if (process.env.LONG) await search('a'); await ask(); return process.env.BAD ? 'wrong' : 'right'; };
    export const pass = (out) => out === 'right';
  `);
  const cli = (env = {}) => {
    const { CI, ...rest } = process.env;
    return spawnSync(process.execPath, ['src/cli.js', 'check', file, '--dir', join(dir, 't')], { encoding: 'utf8', env: { ...rest, ...env } });
  };
  assert.match(cli().stdout, /100 tok per run\n/);
  assert.deepEqual(JSON.parse(readFileSync(saved, 'utf8')).inputs, [{ input: 'q', passed: 5, total: 5, tokens: 100 }]);
  const { status, stdout } = cli({ LONG: '1' });
  assert.equal(status, 0);
  assert.match(stdout, /300 tok per run, was 100: 200% MORE\n +5 of 5 runs repeated a tool call and got the same result: search/);
  assert.match(cli({ LONG: '1', BAD: '1' }).stdout, /see one:  tracewright show \S+\n +see a failure:  tracewright show/);
  writeFileSync(saved, JSON.stringify({ inputs: [{ input: 'q', passed: 5, total: 5 }] }));
  assert.match(cli().stdout, /100 tok per run\n/);
}));
