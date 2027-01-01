import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { facts, llm, tool, trace } from '../src/index.js';
import { listRuns } from '../src/store.js';

/** An agent that looks something up and hands it to `say`, its fake model. */
async function testing({ result, say, pass = () => true, input = 'q', ...opts }) {
  const dir = mkdtempSync(join(tmpdir(), 'tracewright-'));
  let ran = 0;
  const look = tool('look', async () => (ran++, result));
  const model = llm('m', async (found) => say(found));
  const agent = async () => model(await look());
  try {
    let id;
    await trace('a', (h) => ((id = h.id), agent()), { dir, meta: { input } });
    const report = await facts(agent, { runs: [id], dir, pass, times: 2, ...opts });
    return { ...report.inputs[0], report, ran, listed: listRuns(dir) };
  } finally {
    rmSync(dir, { recursive: true });
  }
}
const price = (text) => `It is $${text.match(/\$([\d,]+)/)[1]}.`;

test('facts sees an answer follow the tool, without running the tool again', async () => {
  const { facts: [f, ...more], ran, report, listed } = await testing({ result: 'Pro is $1,240 a month.', say: price, pass: (a) => a.includes('1,240') });
  assert.deepEqual([f.value, f.tools, f.follows, f.ignores, f.accepted, more.length, ran], ['1240', ['look'], 2, 0, 0, 0, 1]);
  assert.equal(listed.filter((r) => r.experiment === 'facts').length, report.reruns);
});

test('facts catches an answer that does not come from the tool', async () => {
  const { facts: [f] } = await testing({ result: { price: 24 }, say: () => 'It is $24.' });
  assert.deepEqual([f.follows, f.ignores, typeof f.example], [0, 2, 'string']);
});

test('facts changes numbers inside data, and catches a pass() that accepts them', async () => {
  const { facts: [f] } = await testing({ result: { plans: [{ price: 24 }] }, say: (d) => `It is $${d.plans[0].price}.`, pass: (a) => a.includes('$') });
  assert.deepEqual([f.follows, f.accepted], [2, 2]);
});

test('facts leaves numbers from the question, dates and versions alone, and lists numbers without a source', async () => {
  const r = await testing({ input: 'for 3 people?', result: '3 seats, v2.0, since 2024-01-05', say: () => 'For 3 people since 2024-01-05 on v2.0 it is 99.' });
  assert.deepEqual([r.facts, r.unsourced], [[], ['99']]);
});

test('facts changes a name everywhere, and sees the answer follow', async () => {
  const seen = [];
  const { facts: [f, ...more] } = await testing({
    result: { owner: 'Priya Shah', mail: 'priya@acme.com', note: 'Ask Priya about billing.' },
    say: (d) => (seen.push(d), `Contact ${d.owner}.`),
  });
  assert.deepEqual([f.kind, f.value, f.changedTo, f.follows, more.length], ['name', 'Priya Shah', 'Marlow Kestrel', 2, 0]);
  assert.deepEqual(seen.at(-1), { owner: 'Marlow Kestrel', mail: 'marlow@acme.com', note: 'Ask Marlow about billing.' });
});

test('facts catches a name that does not come from the tool', async () => {
  const { facts: [f] } = await testing({ result: 'The capital is Canberra.', say: () => "It is Canberra, Australia's capital." });
  assert.deepEqual([f.value, f.follows, f.ignores], ['Canberra', 0, 2]);
});

test('facts catches a model that argues with the tool', async () => {
  const { facts: [f] } = await testing({ result: 'The capital is Canberra.', say: (r) => (r.includes('Canberra') ? 'It is Canberra.' : 'It is Canberra, not Marlow.') });
  assert.deepEqual([f.follows, f.ignores], [0, 2]);
});

test('facts leaves plain words, days and names from the question alone', async () => {
  const r = await testing({
    input: 'Who is Priya?', result: 'The Billing page: Priya runs billing on Monday. Uses the API, Node.js.',
    say: () => "The answer: Priya runs Billing on Monday. She doesn't use the API or Node.js. Don't ask.",
  });
  assert.deepEqual(r.facts, []);
});

test('facts says so when the agent never passes', async () => {
  const r = await testing({ result: '24', say: () => '24', pass: () => false });
  assert.match(r.reason, /did not pass/);
});

test('the facts command names ignored tools and weak checks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tracewright-'));
  const file = join(dir, 'a.mjs');
  try {
    writeFileSync(file, `
      import { llm, tool } from ${JSON.stringify(resolve('src/index.js'))};
      const look = tool('look', async () => 'Pro is $24, Team is $58.');
      const model = llm('m', async (q, found) => (q === 'Pro' ? 'It is $24.' : 'It is ' + found.match(/Team is (\\$\\d+)/)[1]));
      export const inputs = ['Pro', 'Team'];
      export const agent = async (q) => model(q, await look());
      export const pass = (a) => a.includes('$');
    `);
    const { stdout, stderr } = spawnSync(process.execPath, ['src/cli.js', 'facts', file, '--dir', join(dir, 't')], { encoding: 'utf8' });
    assert.match(stdout, /IGNORED   24 from look, changed to 57: the answer still said 24 in 3 of 3 runs/, stderr);
    assert.match(stdout, /used      58 from look, changed to 81: the answer followed in 3 of 3 runs\n  WEAK TEST/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('the memory example ignores its tool until the prompt is fixed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tracewright-'));
  const run = (env, name) => spawnSync(process.execPath, ['src/cli.js', 'facts', 'examples/memory.js', '--dir', join(dir, name)], { encoding: 'utf8', env: { ...process.env, ...env } }).stdout;
  try {
    assert.match(run({ FIXED: '' }, 'a'), /IGNORED   Canberra from look_up, changed to Marlow/);
    assert.match(run({ FIXED: '1' }, 'b'), /used      Canberra from look_up, changed to Marlow: the answer followed in 3 of 3 runs\n\n/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
