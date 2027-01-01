import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { facts, llm, tool, trace, wrap } from '../src/index.js';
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

test('facts --fix finds an instruction that makes the answer follow, for each kind of client', async () => {
  const reply = { 'messages.create': (text) => ({ content: [{ type: 'text', text }] }), 'chat.completions.create': (text) => ({ choices: [{ message: { content: text } }] }), 'responses.create': (text) => ({ output_text: text }) };
  const own = { 'messages.create': { system: 'Be kind.', messages: [{ role: 'user', content: 'q' }] }, 'chat.completions.create': { messages: [{ role: 'system', content: 'Be kind.' }, { role: 'user', content: 'q' }] }, 'responses.create': { instructions: 'Be kind.', input: 'q' } };
  for (const path of Object.keys(reply)) {
    const dir = mkdtempSync(join(tmpdir(), 'tracewright-'));
    const look = tool('look', async () => 'The capital is Canberra.');
    const bodies = [];
    let found;
    const create = async (body) => {
      bodies.push(body);
      return reply[path](JSON.stringify(body).includes('GOOD') ? found : 'The capital is Canberra.');
    };
    const client = wrap(path.split('.').slice(0, -1).reduceRight((inner, key) => ({ [key]: inner }), { create }));
    const agent = async () => {
      found = await look();
      const r = await path.split('.').slice(0, -1).reduce((c, key) => c[key], client).create(own[path]);
      return r.output_text ?? r.choices?.[0].message.content ?? r.content[0].text;
    };
    try {
      let id;
      await trace('a', (h) => ((id = h.id), agent()), { dir });
      const { fix } = await facts(agent, { runs: [id], dir, times: 2, pass: (a) => a.includes('capital'), fix: ['BAD', 'GOOD', 'UNUSED'] });
      assert.deepEqual([fix.before.follows, fix.tried.map((t) => [t.text, t.follows, t.passed, t.of]), fix.best.text], [0, [['BAD', 0, 2, 2], ['GOOD', 2, 2, 2]], 'GOOD'], path);
      assert.ok(JSON.stringify(bodies.at(-1)).includes('q\\n\\nGOOD'), path);
      assert.ok(!JSON.stringify(own[path]).includes('GOOD'), 'the agent\'s own request is not changed');
    } finally {
      rmSync(dir, { recursive: true });
    }
  }
});

test('facts --fix rejects an instruction that breaks normal answers, and says when it cannot add one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tracewright-'));
  const look = tool('look', async () => 'The capital is Canberra.');
  let strict;
  const client = wrap({ messages: { create: async ({ messages }) => ({ content: [{ text: messages[0].content.includes('X') ? strict : 'Canberra' }] }) } });
  const agent = async () => {
    const r = await look();
    strict = r.includes('Marlow') ? 'Marlow' : 'I cannot say.';
    return (await client.messages.create({ messages: [{ role: 'user', content: 'q' }] })).content[0].text;
  };
  try {
    let id;
    await trace('a', (h) => ((id = h.id), agent()), { dir });
    const { fix } = await facts(agent, { runs: [id], dir, times: 2, pass: (a) => a === 'Canberra', fix: 'X' });
    assert.deepEqual([fix.tried[0].follows, fix.tried[0].passed, fix.best], [2, 0, undefined]);
  } finally {
    rmSync(dir, { recursive: true });
  }
  const { report } = await testing({ result: 'The capital is Canberra.', say: () => 'It is Canberra.', fix: true });
  assert.match(report.fix.reason, /wrap/);
});

test('audit says what to do, and writes nothing next to the check file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tracewright-'));
  const audit = (file, ...more) => spawnSync(process.execPath, ['src/cli.js', 'audit', file, '--dir', join(dir, 't'), ...more], { encoding: 'utf8' });
  try {
    const before = readdirSync('examples');
    const good = audit('examples/agent.js').stdout;
    assert.match(good, /6 of 6 runs passed\nuses tools  2 of 2 values/);
    assert.match(good, /70% fewer\)\n\nwhat to do:\n  1\. save those tokens, without search_news, fetch_reviews:\n       tracewright slim examples\/agent\.js --off/);
    assert.match(audit('examples/memory.js').stdout, /not always use its tools for Canberra.*\n       tracewright facts examples\/memory\.js --fix/);
    const json = JSON.parse(audit('examples/agent.js', '--json').stdout);
    assert.equal(json.reruns, json.flaky.reruns + json.facts.reruns + json.slim.reruns);
    const broken = audit('examples/flaky.js');
    assert.match(broken.stdout, /did not pass once|fails \d of 3/);
    assert.deepEqual(readdirSync('examples'), before);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('an extra instruction goes after every user message and tool result, or joins the system prompt', async () => {
  const seen = [];
  const create = async (body) => (seen.push(body), {});
  const client = wrap({ messages: { create }, chat: { completions: { create } }, responses: { create } });
  const dir = mkdtempSync(join(tmpdir(), 'tracewright-'));
  const user = (content) => ({ role: 'user', content });
  const result = { type: 'tool_result', tool_use_id: 't', content: 'r' };
  const send = (where) => trace('a', async () => {
    await client.messages.create({ system: [{ type: 'text', text: 's' }], messages: [user('q'), { role: 'assistant', content: 'a' }, user([result])] });
    await client.chat.completions.create({ messages: [{ role: 'system', content: 's' }, user('q'), { role: 'tool', content: 'r' }] });
    await client.chat.completions.create({ messages: [user('q')] });
    await client.responses.create({ input: [user('q'), { type: 'function_call_output', output: 'r' }] });
  }, { dir, instruct: { text: 'X', where } });
  try {
    await send('end');
    const text = { type: 'text', text: 'X' };
    assert.deepEqual(seen.splice(0), [
      { system: [{ type: 'text', text: 's' }], messages: [user('q\n\nX'), { role: 'assistant', content: 'a' }, user([result, text])] },
      { messages: [{ role: 'system', content: 's' }, user('q\n\nX'), { role: 'tool', content: 'r\n\nX' }] },
      { messages: [user('q\n\nX')] },
      { input: [user('q\n\nX'), { type: 'function_call_output', output: 'r\n\nX' }] },
    ]);
    await send('system');
    assert.deepEqual(seen.map((b) => b.system ?? b.instructions ?? b.messages[0]), [
      [{ type: 'text', text: 's' }, text], { role: 'system', content: 's\n\nX' }, { role: 'system', content: 'X' }, 'X',
    ]);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
