import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configure, tool, wrap } from '../src/index.js';
import { judge, pairsNeeded, prove } from '../src/prove.js';
import { saveRun } from '../src/learn.js';

/** How often a cut is called SAFE and WORSE, when the two agents really pass this often. */
function rates(original, cut, { limit = 0.1, pairs = 200, times = 1000 } = {}) {
  let seed = 7;
  const chance = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const seen = { SAFE: 0, WORSE: 0 };
  for (let t = 0; t < times; t++) {
    const verdictOf = judge(limit);
    let verdict = null;
    for (let i = 0; i < pairs && !verdict; i++) verdict = verdictOf(chance() < original, chance() < cut);
    if (verdict) seen[verdict]++;
  }
  return { safe: seen.SAFE / times, worse: seen.WORSE / times };
}

test('the scoring rule is right as often as it promises', () => {
  assert.equal(pairsNeeded(0.1), 83);
  const verdictOf = judge(0.1);
  const verdicts = Array.from({ length: 83 }, () => verdictOf(true, true));
  assert.deepEqual([verdicts[81], verdicts[82]], [null, 'SAFE']);
  assert.ok(rates(0.95, 0.95).safe > 0.9);
  assert.ok(rates(0.95, 0.8).worse > 0.95);
  assert.ok(rates(0.95, 0.6).worse > 0.99);
  // The promise itself: a cut that drops by the limit is hardly ever SAFE, and an equal one hardly ever WORSE.
  for (const [a, b] of [[1, 0.9], [0.95, 0.85], [0.7, 0.6], [0.5, 0.4]]) assert.ok(rates(a, b).safe <= 0.025, `${a} to ${b}`);
  assert.ok(rates(0.95, 0.9, { limit: 0.05, pairs: 377 }).safe <= 0.025);
  for (const p of [1, 0.9, 0.5]) assert.ok(rates(p, p).worse <= 0.05, `${p}`);
});

const line = (i) => `Line ${'abcdefgh'[i % 8]} says nothing of use here.\n`;
const page = (q) => [...Array.from({ length: 80 }, (_, i) => line(i)), `The ${q} plan is $${1000 + Number(q.slice(1))}.\n`, ...Array.from({ length: 80 }, (_, i) => line(i))].join('');

/** An agent that hands a saved page to a fake model. `reply(text, q)` is what the model says. */
async function proving({ reply, questions = 120, choose = 0, cost = 0, freeze, searched = (q) => q, ...opts }, look = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'shorn-'));
  const ran = { tool: 0, model: 0, most: 0 };
  let now = 0;
  const search = tool('search', async () => (ran.tool++, 'from the real tool'));
  const client = wrap({ messages: { create: async ({ messages }) => {
    ran.model++;
    ran.most = Math.max(ran.most, ++now);
    await new Promise((r) => setTimeout(r, Math.random() * 2));
    now--;
    const [q, text] = messages[0].content.split('\n\n');
    return { content: [{ type: 'text', text: await reply(text, q) }], usage: { input_tokens: text.length, output_tokens: 1 } };
  } } });
  const agent = async (q) => (await client.messages.create({ model: 'fake', messages: [{ role: 'user', content: `${q}\n\n${await search(q)}` }] })).content[0].text;
  configure({ prices: { fake: { input: cost, output: 0 } } });
  try {
    const cases = [];
    for (let i = 0; i < questions; i++) {
      const q = `p${i}`;
      const run = await saveRun(dir, 'a', { input: q, tools: [{ name: 'search', input: [searched(q)], output: page(q) }] });
      cases.push({ run, set: i < choose ? 'choose' : 'prove', must: [`$${1000 + i}`] });
    }
    const report = await prove(agent, { cases, dir, freeze, pass: (a) => a === 'right', ...opts });
    await look({ report, ran });
    return report;
  } finally {
    configure({ prices: { fake: { input: 0, output: 0 } } });
    rmSync(dir, { recursive: true });
  }
}
const lines = (text) => text.split('\n').length;

test('prove says SAFE with the evidence, and no tool runs for real', () => proving({ reply: () => 'right' }, ({ report, ran }) => {
  assert.deepEqual([report.verdict, report.rules], ['SAFE', { tools: { search: { keep: 30 } } }]);
  const [only] = report.tries;
  assert.deepEqual([only.pairs, only.original.passed, only.cut.passed, report.tries.length], [83, 83, 83, 1]);
  assert.ok(only.cut.tokens < only.original.tokens / 2);
  assert.equal(ran.tool, 0);
  assert.equal(ran.most, 4, 'four runs at a time');
}));

test('a cut that is WORSE is eased once, and tested on new questions, however many run at once', async () => {
  for (const parallel of [1, 4, 8]) {
    // Just enough questions for a second try: runs that were started too many must not use them up.
    const report = await proving({ questions: 93, parallel, reply: (text) => (lines(text) < 50 ? 'wrong' : 'right') });
    assert.deepEqual([report.verdict, report.rules], ['SAFE', { tools: { search: { keep: 100 } } }]);
    assert.deepEqual(report.tries.map((t) => [t.verdict, t.pairs]), [['WORSE', 9], ['SAFE', 83]]);
  }
});

test('the verdict is the same however many run at once', async () => {
  // Wrong on a fixed set of questions, and slower on some.
  const reply = (text, q) => (lines(text) < 120 && Number(q.slice(1)) % 4 === 0 ? 'wrong' : 'right');
  const seen = [];
  for (const parallel of [1, 4, 7]) {
    const { verdict, tries } = await proving({ reply, parallel, questions: 90 });
    seen.push({ verdict, tries: tries.map(({ example, ...t }) => t) });
  }
  assert.equal(seen[0].verdict, 'WORSE');
  assert.deepEqual(seen[1], seen[0]);
  assert.deepEqual(seen[2], seen[0]);
});

test('with too few questions, or a no, no model is asked', async () => {
  await proving({ reply: () => 'right', questions: 40 }, ({ report, ran }) => {
    assert.equal(report.verdict, 'NOT PROVEN');
    assert.match(report.reason, /10 points needs 83 questions.*there are 40/);
    assert.equal(ran.model, 0);
  });
  let asked;
  await proving({ reply: () => 'right', questions: 90, maxCost: 3, confirm: (about) => ((asked = about), false) }, ({ report, ran }) => {
    assert.deepEqual([report.verdict, report.reason, ran.model], ['NOT PROVEN', 'nothing was run', 0]);
    assert.deepEqual(asked, { pairs: 90, maxCost: 3, live: ['search'] });
  });
});

test('the free check rules out a cut that loses the answer, without a model', async () => {
  // The words of the search are not in the line that answers it, and are in many that do not.
  const output = [...Array.from({ length: 110 }, () => 'You can cancel a plan, and ask about a refund, in your settings.\n'),
    'Money back is given within 14 days of purchase.\n', ...Array.from({ length: 90 }, (_, i) => line(i))].join('');
  const dir = mkdtempSync(join(tmpdir(), 'shorn-'));
  let asked = 0;
  const steps = [];
  try {
    const cases = [];
    for (let i = 0; i < 100; i++) {
      const run = await saveRun(dir, 'a', { input: i, tools: [{ name: 'search', input: ['cancel plan refund'], output }] });
      cases.push({ run, set: i < 10 ? 'choose' : 'prove', must: ['14'] });
    }
    const report = await prove(async () => asked++, { cases, dir, pass: () => true, onStep: (s) => steps.push(s) });
    assert.deepEqual([report.verdict, asked], ['NOT PROVEN', 0]);
    assert.match(report.reason, /without losing what an answer needs/);
    assert.deepEqual(steps.map((s) => [s.rule.keep, s.lost, s.runs]), [[30, 10, 10], [100, 10, 10]]);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('a frozen tool never runs, also not in parallel or when called with something new', async () => {
  await proving({ reply: () => 'right', freeze: ['search'], parallel: 8, off: true, searched: (q) => `${q} now` }, ({ report, ran }) => {
    assert.equal(ran.tool, 0);
    assert.deepEqual([report.verdict, report.rules], ['SAFE', { tools: { search: { keep: 30 } } }]);
  });
});

test('a frozen tool that is not wrapped stops everything before the first run', async () => {
  let ran = 0;
  await assert.rejects(proving({ freeze: ['send_it'], reply: () => (ran++, 'right') }), /send_it is in freeze, but not wrapped/);
  assert.equal(ran, 0);
});

test('a frozen tool that is called with something else after the cut does not hide that', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shorn-'));
  const find = tool('find', () => assert.fail('ran for real'));
  const priceOf = tool('price_of', () => assert.fail('ran for real'));
  // The id is on a line that the cut loses. The saved price would come back whatever the id is.
  const agent = async (q) => `It costs ${await priceOf((await find(q)).match(/id (\w+)/)?.[1] ?? 'unknown')}`;
  try {
    const cases = [];
    for (let i = 0; i < 95; i++) {
      const text = `${'This is about red shoes.\n'.repeat(60)}See id x${i}.\n${'This is about red shoes.\n'.repeat(20)}`;
      const tools = [{ name: 'find', input: [`red shoes ${i}`], output: text }, { name: 'price_of', input: [`x${i}`], output: '$20' }];
      cases.push({ run: await saveRun(dir, 'a', { input: `red shoes ${i}`, tools }), set: 'prove' });
    }
    const report = await prove(agent, { cases, dir, freeze: ['price_of'], pass: (a) => a.includes('$20') });
    assert.equal(report.verdict, 'WORSE');
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('a cut that never happened is not proven', async () => {
  // This agent remembers its answers, so the cut one never searches.
  const memory = new Map();
  const dir = mkdtempSync(join(tmpdir(), 'shorn-'));
  const search = tool('remembered', () => assert.fail('ran for real'));
  const agent = async (q) => memory.get(q) ?? (memory.set(q, await search(q)), 'right');
  try {
    const cases = [];
    for (let i = 0; i < 90; i++) cases.push({ run: await saveRun(dir, 'a', { input: `p${i}`, tools: [{ name: 'remembered', input: [`p${i}`], output: page(`p${i}`) }] }), set: 'prove' });
    const report = await prove(agent, { cases, dir, parallel: 1, pass: () => true });
    assert.deepEqual([report.verdict, report.reason], ['NOT PROVEN', 'the cut agent never got a shorter result, so nothing was tested']);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('the spending limit holds with runs at the same time', async () => {
  // About 5,500 characters at $10 per million: 5 cents for an original run.
  const cost = 10;
  await proving({ reply: () => 'right', cost, maxCost: 1, parallel: 8 }, ({ report }) => {
    assert.equal(report.verdict, 'NOT PROVEN');
    assert.match(report.reason, /a pair costs about \$.* is not enough for the 83/);
    assert.ok(report.spent <= 1, `${report.spent}`);
  });
  await proving({ reply: (text, q) => (Number(q.slice(1)) % 3 ? 'right' : 'wrong'), cost, maxCost: 5.3, parallel: 8 }, ({ report }) => {
    assert.ok(report.spent <= 5.3, `${report.spent}`);
  });
  await proving({ reply: () => 'right', cost, maxCost: 0.01, parallel: 8 }, ({ ran }) => {
    assert.equal(ran.model, 1, 'nobody knows the price before the first run, so only one goes');
  });
});

test('a failed model call is not a worse agent, and an agent that never passes is never SAFE', async () => {
  let calls = 0;
  const broken = await proving({ reply: () => { if (++calls > 30) throw new Error('rate limit'); return 'right'; } });
  assert.deepEqual([broken.verdict, broken.tries.length], ['NOT PROVEN', 1]);
  assert.match(broken.reason, /a model call failed: .*rate limit/);
  await proving({ reply: () => 'wrong' }, ({ report, ran }) => {
    assert.equal(report.verdict, 'NOT PROVEN');
    assert.match(report.reason, /passed none of the first 10/);
    assert.ok(ran.model <= 24);
  });
  const mostly = await proving({ reply: (text, q) => (Number(q.slice(1)) % 5 === 0 ? 'right' : 'wrong') });
  assert.deepEqual(mostly.verdict, 'NOT PROVEN');
  assert.match(mostly.reason, /only 17 of 83/);
});
