import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { facts, llm, tool, trace, wrap } from '../src/index.js';
import { changeDate, datesIn } from '../src/dates.js';
import { listRuns } from '../src/store.js';

/** An agent that looks something up and hands it to `say`, its fake model. */
async function testing({ result, say, pass = () => true, input = 'q', ...opts }) {
  const dir = mkdtempSync(join(tmpdir(), 'shorn-'));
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

test('facts knows a number written with other decimals, or with a minus', async () => {
  const seen = [];
  const say = (text) => (d) => (seen.push(d), text(d));
  const half = await testing({ result: { price: 24.5 }, say: say((d) => `It is $${d.price.toFixed(2)}.`) });
  assert.deepEqual([half.facts.map((f) => [f.value, f.follows]), half.unsourced], [[['24.5', 2]], []]);
  const whole = await testing({ result: 'Costs $1,200.00 a year', say: say((d) => `It is $${Number(d.match(/[\d,.]+/)[0].replace(',', ''))}.`) });
  assert.deepEqual([whole.facts.map((f) => [f.value, f.follows]), whole.unsourced], [[['1200', 2]], []]);
  assert.match(seen.at(-1), /^Costs \$\d,\d{3}\.00 a year$/);
  const fell = await testing({ result: { change: -24 }, say: say((d) => `It fell by ${-d.change}%.`) });
  assert.deepEqual([fell.facts[0].follows, seen.at(-1)], [2, { change: -57 }]);
});

test('facts does not blame a tool when a name is a key, which it cannot change', async () => {
  const { facts: found } = await testing({ result: { Priya: 'billing', Tom: 'sales' }, say: (d) => `Ask the billing lead, ${Object.keys(d)[0]}.` });
  assert.deepEqual(found, []);
});

test('facts leaves numbers from the question, times and versions alone, and lists numbers without a source', async () => {
  const r = await testing({ input: 'for 3 people?', result: '3 seats, v2.0, opens 9:30, 5-7 March', say: () => 'For 3 people at 9:30 on v2.0 it is 99.' });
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

test('facts changes a date however it is written, and sees the answer follow', async () => {
  const seen = [];
  const say = (d) => {
    seen.push(d);
    const [y, m, day] = d.due.split('T')[0].split('-').map(Number);
    return `It is due on ${new Date(Date.UTC(y, m - 1, day)).toLocaleDateString('en-GB', { dateStyle: 'long', timeZone: 'UTC' })}.`;
  };
  const { facts: found } = await testing({ result: { due: '2024-01-05T10:00:00Z', note: 'Due Jan 5th, not 2024-02-05.', amount: 5 }, say });
  assert.deepEqual(found.map((f) => [f.kind, f.value, f.changedTo, f.follows]), [['date', '5 January 2024', '17 June 2024', 2]]);
  assert.deepEqual(seen.at(-1), { due: '2024-06-17T10:00:00Z', note: 'Due Jun 17th, not 2024-02-05.', amount: 5 });
});

test('facts catches a date from memory, lists one without a source, and skips one from the question', async () => {
  const landed = await testing({ result: 'Apollo 11 landed on July 20, 1969.', say: () => 'It landed on 20 July 1969.' });
  assert.deepEqual(landed.facts.map((f) => [f.value, f.follows, f.ignores]), [['20 July 1969', 0, 2]]);
  const made = await testing({ input: 'What happened on 3 March 2020?', result: 'Nothing.', say: () => 'Nothing on 2020-03-03, ask again on 4 May 2021.' });
  assert.deepEqual([made.facts, made.unsourced], [[], ['4 May 2021']]);
});

test('facts changes a year to another year, in dates too', async () => {
  const seen = [];
  const { facts: [f, ...more] } = await testing({ result: 'Founded 1998-03-02, in 1998.', say: (r) => (seen.push(r), `In ${r.slice(8, 12)}.`) });
  assert.deepEqual([f.value, f.changedTo, f.follows, more.length, seen.at(-1)], ['1998', '1991', 2, 0, 'Founded 1991-03-02, in 1991.']);
});

test('dates are read in every form, and rewritten in the same one', () => {
  const rewritten = (text) => {
    const [{ options: [o] }] = datesIn(text);
    return changeDate(text, o, { ...o, m: 9, ...(o.d ? { d: 22 } : {}) });
  };
  for (const [text, expected] of [
    ['on 2024-01-05.', 'on 2024-09-22.'], ['2024/01/05', '2024/09/22'], ['5 January 2024', '22 September 2024'],
    ['the 5th of January', 'the 22nd of September'], ['Jan. 5, 2024,', 'Sep. 22, 2024,'], ['JAN 5', 'SEP 22'],
    ['January 2024', 'September 2024'], ['25/01/2024', '22/09/2024'], ['01/25/2024', '09/22/2024'], ['"2024-01-05T00:00"', '"2024-09-22T00:00"'],
  ]) assert.equal(rewritten(text), expected);
  for (const text of ['v1.2.2024.1', '5-7 March 2024', 'March 5-7', 'march 5', '2024-13-45', 'May I?', '10:05', '192.168.1.2024', 'Marching 5']) assert.deepEqual(datesIn(text), [], text);
  assert.equal(changeDate('July 20, 20/07/1969', { m: 7, d: 20 }, { m: 12, d: 4 }), 'December 4, 04/12/1969');
  // Either way round, whichever fits.
  assert.equal(changeDate('1/5/2024', { y: 2024, m: 5, d: 1 }, { m: 9, d: 22 }), '22/9/2024');
  assert.equal(changeDate('1/5/2024', { y: 2024, m: 1, d: 5 }, { m: 9, d: 22 }), '9/22/2024');
});

test('facts says so when the agent never passes', async () => {
  const r = await testing({ result: '24', say: () => '24', pass: () => false });
  assert.match(r.reason, /did not pass/);
});

test('the facts command names ignored tools and weak checks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'shorn-'));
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
  const dir = mkdtempSync(join(tmpdir(), 'shorn-'));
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
    const dir = mkdtempSync(join(tmpdir(), 'shorn-'));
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
  const dir = mkdtempSync(join(tmpdir(), 'shorn-'));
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
  const dir = mkdtempSync(join(tmpdir(), 'shorn-'));
  const audit = (file, ...more) => spawnSync(process.execPath, ['src/cli.js', 'audit', file, '--dir', join(dir, 't'), ...more], { encoding: 'utf8' });
  try {
    const before = readdirSync('examples');
    const good = audit('examples/agent.js').stdout;
    assert.match(good, /6 of 6 runs passed\nuses tools  2 of 2 values/);
    assert.match(good, /70% fewer\)\n\nwhat to do:\n  1\. save those tokens, without search_news, fetch_reviews:\n       shorn slim examples\/agent\.js --off/);
    assert.match(audit('examples/memory.js').stdout, /not always use its tools for Canberra.*\n       shorn facts examples\/memory\.js --fix/);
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
  const dir = mkdtempSync(join(tmpdir(), 'shorn-'));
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
