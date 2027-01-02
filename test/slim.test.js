import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { slim, tool, trace, useSlim, wrap } from '../src/index.js';
import { shorten } from '../src/slim.js';
import { listRuns, loadRun } from '../src/store.js';

const filler = (n) => Array.from({ length: n }, (_, i) => `Line ${i} is about something else.\n`);
const page = [...filler(20), 'The Pro plan is $20.\n', ...filler(20)].join('');

test('shorten keeps the lines that match, in order, and at most as many as asked', () => {
  const out = shorten(page, ['pro plans'], 3);
  assert.equal(out, 'Line 19 is about something else.\nThe Pro plan is $20.\nLine 0 is about something else.\n[38 of 41 lines were left out. Other search words may find them.]');
});

test('shorten cuts nothing when nothing matches, or the result is small', () => {
  assert.equal(shorten(page, ['zebra'], 3), page);
  assert.equal(shorten('Pro.\nTeam.\nFree.\nMore.\n', ['pro'], 3), 'Pro.\nTeam.\nFree.\nMore.\n');
  assert.equal(shorten(null, ['pro'], 3), null);
});

test('shorten keeps the shape of objects, lists and JSON text, and does not change the original', () => {
  const data = { total: 40, items: Array.from({ length: 40 }, (_, id) => ({ id, title: id === 31 ? 'Pro price' : 'Other thing' })) };
  const copy = structuredClone(data);
  const out = shorten(data, [{ query: 'pro' }], 3);
  assert.deepEqual(out, { total: 40, items: [data.items[0], data.items[1], data.items[31]] });
  assert.deepEqual(data, copy);
  assert.deepEqual(JSON.parse(shorten(JSON.stringify(data), ['pro'], 3)), out);
  const when = { at: new Date(0), text: page };
  assert.ok(shorten(when, ['pro'], 3).at instanceof Date);
});

test('useSlim shortens tool results outside traces, and the trace keeps the full one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shorn-'));
  const search = tool('search', () => page);
  const other = tool('other', () => page);
  try {
    useSlim({ tools: { search: { keep: 3 } } });
    assert.ok((await search('pro')).length < 180);
    assert.equal(await other('pro'), page);
    let id;
    assert.ok((await trace('a', (h) => ((id = h.id), search('pro')), { dir })).length < 180);
    assert.equal(loadRun(dir, id).spans[0].output, page);
    assert.throws(() => useSlim({ tools: { search: { keep: 0 } } }), /slim rules/);
    assert.throws(() => useSlim({ tools: { search: { off: true } } }), /slim rules/, 'must say what to return');
    useSlim(null);
    assert.equal(await search('pro'), page);
  } finally {
    useSlim(null);
    rmSync(dir, { recursive: true });
  }
});

const long = [...filler(80), 'The Pro plan is $20.\n', ...filler(80)].join('');

/** An agent that searches, then hands the result to a fake model that counts tokens. */
async function slimming({ reply, find = () => long, freeze, runs = 1, ...opts }) {
  const dir = mkdtempSync(join(tmpdir(), 'shorn-'));
  let ran = 0;
  const search = tool('search', async (q) => (ran++, find(q)));
  const client = wrap({ messages: { create: async ({ messages }) => {
    const text = messages[0].content;
    return { content: [{ type: 'text', text: reply(text) }], usage: { input_tokens: text.length, output_tokens: 1 } };
  } } });
  const agent = async (q) => (await client.messages.create({ model: 'm', messages: [{ role: 'user', content: await search(q) }] })).content[0].text;
  try {
    const ids = [];
    for (let i = 0; i < runs; i++) await trace('a', (h) => (ids.push(h.id), agent('pro')), { dir, meta: { input: 'pro' } });
    const report = await slim(agent, { runs: ids, dir, times: 3, freeze, pass: (a) => a === 'right', ...opts });
    return { report, ran, runs: listRuns(dir) };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

test('slim finds the smallest size that passes, without running the tool again', async () => {
  const { report, ran, runs } = await slimming({ reply: (t) => (t.split('\n').length > 50 ? 'right' : 'wrong') });
  assert.equal(report.ok, true);
  assert.deepEqual(report.rules, { tools: { search: { keep: 100 } } });
  assert.deepEqual([report.before.passed, report.after.passed, ran], [3, 3, 1]);
  assert.ok(report.after.tokens < report.before.tokens);
  assert.equal(runs.filter((r) => r.experiment === 'slim').length, report.reruns);
});

test('slim changes nothing when every shorter result breaks the answer', async () => {
  const { report } = await slimming({ reply: (t) => (t === long ? 'right' : 'wrong') });
  assert.equal(report.ok, false);
  assert.match(report.reason, /no tool result/);
});

test('slim refuses rules that only passed by luck', async () => {
  let short = 0;
  const { report } = await slimming({ reply: (t) => (t === long || short++ === 0 ? 'right' : 'wrong') });
  assert.deepEqual([report.ok, report.before.passed, report.after.passed], [false, 3, 0]);
});

test('slim forgives one miss, but not two', async () => {
  const missing = (misses) => {
    let short = 0;
    return (t) => (t.split('\n').length < 50 && misses.includes(short++) ? 'wrong' : 'right');
  };
  assert.deepEqual((await slimming({ reply: missing([0]) })).report.rules, { tools: { search: { keep: 30 } } });
  assert.deepEqual((await slimming({ reply: missing([0, 2]) })).report.rules, { tools: { search: { keep: 100 } } });
});

test('slim tries the next size up when the final check fails', async () => {
  let short = 0;
  const { report } = await slimming({ reply: (t) => (t.split('\n').length < 50 && short++ > 0 ? 'wrong' : 'right') });
  assert.deepEqual([report.ok, report.rules, report.after.passed], [true, { tools: { search: { keep: 100 } } }, 3]);
});

/** An agent with a tool it needs and two it does not. */
async function withExtras(opts, work) {
  const dir = mkdtempSync(join(tmpdir(), 'shorn-'));
  const ran = { search: 0, news: 0, save: 0 };
  const search = tool('search', async () => (ran.search++, long));
  const news = tool('news', async () => (ran.news++, { items: ['old', 'news'] }));
  const save = tool('save', async () => (ran.save++, 'saved'));
  const client = wrap({ messages: { create: async ({ messages }) => {
    const text = messages[0].content;
    return { content: [{ type: 'text', text: text.includes('$20') ? 'right' : 'wrong' }], usage: { input_tokens: text.length, output_tokens: 1 } };
  } } });
  const agent = async (q) => {
    const found = [await search(q), (await news(q)).items.join(), await save(q)].join();
    return (await client.messages.create({ model: 'm', messages: [{ role: 'user', content: found }] })).content[0].text;
  };
  const record = async () => {
    let id;
    await trace('a', (h) => ((id = h.id), agent('pro')), { dir, meta: { input: 'pro' } });
    return id;
  };
  const run = async (id, more) => slim(agent, { runs: [id], dir, times: 2, pass: (a) => a === 'right', ...opts, ...more });
  try {
    await work({ dir, ran, agent, record, run });
  } finally {
    useSlim(null);
    rmSync(dir, { recursive: true });
  }
}

test('slim switches tools off only when asked, and never a frozen one', () => withExtras({ freeze: ['save'] }, async ({ ran, agent, record, run }) => {
  const id = await record();
  assert.deepEqual((await run(id)).rules, { tools: { search: { keep: 30 } } });
  const { ok, rules } = await run(id, { off: true });
  assert.deepEqual([ok, rules], [true, { tools: { search: { keep: 30 }, news: { off: true, returns: { items: [] } } } }]);
  assert.deepEqual(ran, { search: 1, news: 1, save: 1 }, 'testing runs no tool again');
  useSlim(rules);
  assert.equal(await agent('pro'), 'right');
  assert.deepEqual(ran, { search: 2, news: 1, save: 2 }, 'the tool no longer runs');
}));

test('a recording made with a tool switched off is not taken for what the tool returns', () => withExtras({}, async ({ ran, record, run }) => {
  useSlim({ tools: { search: { off: true, returns: '' } } });
  const id = await record();
  assert.equal(ran.search, 0);
  const { before } = await run(id);
  assert.equal(before.passed, 2);
  assert.ok(ran.search > 0);
}));

test('slim stops at the limits and says so', async () => {
  const { report } = await slimming({ reply: () => 'right', maxReruns: 4 });
  assert.equal(report.ok, false);
  assert.match(report.stopped, /after 4 reruns/);
});

test('the slim command saves rules only when they hold up', () => {
  const dir = mkdtempSync(join(tmpdir(), 'shorn-'));
  const file = join(dir, 'a.js');
  const run = (...args) => spawnSync('node', [resolve('src/cli.js'), ...args, '--dir', join(dir, 'runs')], { encoding: 'utf8' });
  try {
    writeFileSync(file, readFileSync('examples/agent.js', 'utf8').replace('../src/index.js', resolve('src/index.js')));
    run('record', file);
    const { stdout, stderr } = run('slim', file, '--times', '1');
    assert.match(stdout, /2 of 2 passed[^]*2 of 2 passed[^]*fewer tokens[^]*useSlim/, stderr);
    const saved = () => JSON.parse(readFileSync(join(dir, 'a.slim.json'), 'utf8')).tools;
    assert.deepEqual(saved(), { search_docs: { keep: 30 } });
    assert.match(run('slim', file, '--times', '1', '--off').stdout, /no longer run: search_news, fetch_reviews\nIf one of them saves/);
    assert.deepEqual(saved().search_news, { off: true, returns: '' });
  } finally {
    rmSync(dir, { recursive: true });
  }
});
