import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configure, trace, span, llm, tool, plain, wrap, blame, flaky, prune } from '../src/index.js';
import { loadRun, listRuns } from '../src/store.js';
import { compareRates, lastResult, saveResult } from '../src/history.js';
import { diffRuns } from '../src/diff.js';
import { costOf } from '../src/usage.js';
import { costUnderPlans } from '../src/plans.js';
import { createServer } from '../src/server.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'tracewright-'));

test('records nested spans with usage and cost', async () => {
  const dir = tmp();
  configure({ prices: { m: { input: 2, output: 10 } } });
  const ask = llm('ask', async () => ({ usage: { input_tokens: 1000, output_tokens: 500 } }), { model: 'm' });
  const run = await trace('t', async ({ id }) => {
    await span('step', 'outer', async () => ask('hi'));
    return id;
  }, { dir });
  const r = loadRun(dir, run);
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.spans.map((s) => [s.seq, s.kind, s.parent]), [[0, 'step', null], [1, 'llm', 's0']]);
  assert.deepEqual(r.spans[1].usage, { input: 1000, output: 500 });
  assert.ok(Math.abs(r.spans[1].cost - 0.007) < 1e-9);
  assert.equal(r.spans[0].endSeq, 2);
  rmSync(dir, { recursive: true });
});

test('records errors and rethrows', async () => {
  const dir = tmp();
  const boom = tool('boom', async () => { throw new Error('nope'); });
  let id;
  await assert.rejects(trace('t', async (h) => { id = h.id; await boom(); }, { dir }), /nope/);
  const r = loadRun(dir, id);
  assert.equal(r.status, 'error');
  assert.equal(r.spans[0].status, 'error');
  assert.equal(r.spans[0].error.message, 'nope');
  rmSync(dir, { recursive: true });
});

test('span is a passthrough outside a trace', async () => {
  assert.equal(await span('tool', 'x', async () => 42), 42);
});

test('replay serves earlier steps from the old run and runs the rest live', async () => {
  const dir = tmp();
  const calls = { a: 0, b: 0, c: 0 };
  const a = tool('a', async () => ++calls.a);
  const b = tool('b', async () => ++calls.b);
  const c = tool('c', async () => ++calls.c);
  const agent = async () => [await a(), await b(), await c()];

  let first;
  await trace('t', async (h) => { first = h.id; return agent(); }, { dir });
  assert.deepEqual(calls, { a: 1, b: 1, c: 1 });

  let second;
  const out = await trace('t', async (h) => { second = h.id; return agent(); }, { dir, replay: first, from: 2 });
  assert.deepEqual(out, [1, 1, 2], 'a and b cached, c live');
  assert.deepEqual(calls, { a: 1, b: 1, c: 2 });
  const r = loadRun(dir, second);
  assert.equal(r.replayOf, first);
  assert.deepEqual(r.spans.map((s) => !!s.replayed), [true, true, false]);
  rmSync(dir, { recursive: true });
});

test('replay of a parent span copies its children and keeps seq aligned', async () => {
  const dir = tmp();
  let inner = 0;
  const agent = async () => {
    await span('step', 'group', async () => { await span('tool', 'in', async () => ++inner); });
    return span('tool', 'after', async () => 'x');
  };
  let first;
  await trace('t', async (h) => { first = h.id; return agent(); }, { dir });
  let second;
  await trace('t', async (h) => { second = h.id; return agent(); }, { dir, replay: first, from: 2 });
  assert.equal(inner, 1, 'inner tool not re-run');
  const r = loadRun(dir, second);
  assert.deepEqual(r.spans.map((s) => s.name), ['group', 'in', 'after']);
  assert.equal(r.spans[1].parent, 's0');
  rmSync(dir, { recursive: true });
});

test('diff aligns spans and finds first divergence', async () => {
  const dir = tmp();
  const t = (name) => tool(name, async (x) => x);
  const [p, q, r2] = [t('p'), t('q'), t('r')];
  let ia, ib;
  await trace('t', async (h) => { ia = h.id; await p(1); await q(1); }, { dir });
  await trace('t', async (h) => { ib = h.id; await p(1); await q(2); await r2(1); }, { dir });
  const d = diffRuns(loadRun(dir, ia), loadRun(dir, ib));
  assert.deepEqual(d.rows.map((x) => x.status), ['same', 'changed', 'added']);
  assert.deepEqual(d.rows[1].changes, ['input', 'output']);
  assert.equal(d.firstDivergence, 1);
  assert.equal(listRuns(dir).length, 2);
  rmSync(dir, { recursive: true });
});

test('plain handles circular refs, bigint, shared refs, errors and truncation', () => {
  const o = { n: 1n };
  o.self = o;
  const shared = { v: 1 };
  assert.deepEqual(plain(o), { n: '1n', self: '[Circular]' });
  assert.deepEqual(plain({ a: shared, b: shared }), { a: { v: 1 }, b: { v: 1 } });
  assert.equal(plain(new Error('x')).message, 'x');
  assert.equal(plain(undefined), null);
  assert.equal(plain('x'.repeat(50), 10).__truncated, true);
});

test('server serves api and rejects non-loopback hosts', async () => {
  const dir = tmp();
  await trace('t', async () => span('tool', 'x', async () => 1), { dir });
  const server = createServer({ dir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const runs = await (await fetch(`${base}/api/runs`)).json();
  assert.equal(runs.length, 1);
  assert.equal((await fetch(`${base}/api/runs/..%2Fetc`)).status, 400);
  assert.equal((await fetch(`${base}/`)).status, 200);
  const evil = await new Promise((resolve) => {
    import('node:http').then(({ request }) => {
      const req = request({ host: '127.0.0.1', port: server.address().port, path: '/api/runs', headers: { host: 'evil.example' } }, (res) => resolve(res.statusCode));
      req.end();
    });
  });
  assert.equal(evil, 403);
  await new Promise((r) => server.close(r));
  rmSync(dir, { recursive: true });
});

const collect = async (stream) => {
  const out = [];
  for await (const c of stream) out.push(c);
  return out;
};

test('records a streamed call and replays it as a stream', async () => {
  const dir = tmp();
  configure({ prices: { m: { input: 2, output: 10, cacheRead: 1 } } });
  let calls = 0;
  const events = [
    { type: 'message_start', message: { usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 1000 } } },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hel' } },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: 'lo' } },
    { type: 'message_delta', usage: { output_tokens: 50 } },
  ];
  const ask = llm('s', async () => { calls++; return (async function* () { yield* events; })(); }, { model: 'm' });
  const agent = async () => collect(await ask('q'));
  let first;
  await trace('t', async (h) => { first = h.id; return agent(); }, { dir });
  const s = loadRun(dir, first).spans[0];
  assert.equal(s.output.text, 'hello');
  assert.deepEqual(s.usage, { input: 100, output: 50, cacheRead: 1000 });
  assert.ok(Math.abs(s.cost - 0.0017) < 1e-9);
  assert.equal(s.input[0], 'q');
  const again = await trace('t', agent, { dir, replay: first });
  assert.deepEqual(again, events);
  assert.equal(calls, 1);
  rmSync(dir, { recursive: true });
});

test('partly read and unread streams are partial and are not replayed', async () => {
  const dir = tmp();
  let calls = 0;
  const ask = llm('s', async () => { calls++; return (async function* () { yield 'a'; yield 'b'; })(); });
  const agent = async () => {
    for await (const _ of await ask(1)) break;
    await ask(2);
  };
  let first;
  await trace('t', async (h) => { first = h.id; await agent(); }, { dir });
  assert.deepEqual(loadRun(dir, first).spans.map((s) => [s.status, s.partial]), [['ok', true], ['ok', true]]);
  await trace('t', agent, { dir, replay: first });
  assert.equal(calls, 4);
  rmSync(dir, { recursive: true });
});

test('stream helpers like finalMessage are recorded and replayed', async () => {
  const dir = tmp();
  const final = { content: 'done', usage: { input_tokens: 3, output_tokens: 4 } };
  class Stream {
    #final = final;
    async *[Symbol.asyncIterator]() {}
    async finalMessage() { return this.#final; }
  }
  const ask = llm('s', async () => new Stream());
  const agent = async () => (await ask()).finalMessage();
  let first;
  await trace('t', async (h) => { first = h.id; await agent(); }, { dir });
  const s = loadRun(dir, first).spans[0];
  assert.deepEqual([s.output, s.usage, s.partial], [final, { input: 3, output: 4 }, false]);
  assert.deepEqual(await trace('t', agent, { dir, replay: first }), final);
  rmSync(dir, { recursive: true });
});

test('replay runs live when input changed or the recording is truncated', async () => {
  const dir = tmp();
  let calls = 0;
  const echo = tool('echo', async (x) => { calls++; return x; });
  const big = 'x'.repeat(200_000);
  let first;
  await trace('t', async (h) => { first = h.id; await echo('old'); await echo(big); }, { dir });
  let second;
  const out = await trace('t', async (h) => { second = h.id; return [await echo('new'), await echo(big)]; }, { dir, replay: first });
  assert.equal(out[0], 'new');
  assert.equal(out[1], big, 'agent must never receive the truncated preview');
  assert.equal(calls, 4);
  assert.deepEqual(loadRun(dir, second).spans.map((s) => s.replayMiss), ['input changed', 'no complete recording']);
  assert.equal(await trace('t', () => echo('new'), { dir, replay: first, match: 'position' }), 'old');
  rmSync(dir, { recursive: true });
});

test('OpenAI cached tokens are not counted twice', async () => {
  const dir = tmp();
  const ask = llm('a', async () => ({ usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 80 } } }));
  let id;
  await trace('t', async (h) => { id = h.id; await ask(); }, { dir });
  assert.deepEqual(loadRun(dir, id).spans[0].usage, { input: 20, output: 5, cacheRead: 80 });
  assert.equal(listRuns(dir)[0].tokens, 105);
  rmSync(dir, { recursive: true });
});

test('in-flight spans are visible, and a dead process shows as interrupted', async () => {
  const dir = tmp();
  let id;
  await trace('t', async (h) => {
    id = h.id;
    await span('tool', 'slow', async () => {
      const r = loadRun(dir, id);
      assert.deepEqual([r.status, r.spans[0].status, r.spans[0].end], ['running', 'running', null]);
    });
  }, { dir });
  const script = `import { trace, span } from ${JSON.stringify(new URL('../src/index.js', import.meta.url).href)};
    await trace('k', () => span('tool', 'hang', async () => process.exit(0)), { dir: ${JSON.stringify(dir)}, id: 'killed' });`;
  execFileSync(process.execPath, ['--input-type=module', '-e', script]);
  const r = loadRun(dir, 'killed');
  assert.deepEqual([r.status, r.spans[0].status], ['interrupted', 'interrupted']);
  rmSync(dir, { recursive: true });
});

test('wrap traces client calls, streamed or not, without recording request options', async () => {
  const dir = tmp();
  class Messages {
    #reply = 'hi';
    create(params) {
      const reply = this.#reply;
      if (params.stream) return Promise.resolve((async function* () { yield reply; })());
      return Object.assign(Promise.resolve({ reply, usage: { input_tokens: 1, output_tokens: 2 } }), { withResponse: () => 'raw' });
    }
  }
  class Client {
    messages = new Messages();
    #key = 'k';
    whoami() { return this.#key; }
  }
  const client = wrap(new Client());
  assert.equal(client.whoami(), 'k');
  assert.equal(client.messages.create({}).withResponse(), 'raw', 'untraced calls pass through');
  let id;
  await trace('t', async (h) => {
    id = h.id;
    await client.messages.create({ model: 'x' }, { headers: { authorization: 'secret' } });
    await collect(await client.messages.create({ model: 'x', stream: true }));
  }, { dir });
  const { spans } = loadRun(dir, id);
  assert.deepEqual(spans.map((s) => [s.kind, s.name, s.model]), [['llm', 'messages.create', 'x'], ['llm', 'messages.create', 'x']]);
  assert.equal(spans[1].output.text, 'hi');
  assert.ok(!JSON.stringify(spans).includes('secret'));
  rmSync(dir, { recursive: true });
});

test('override swaps one result and only dependent steps run live', async () => {
  const dir = tmp();
  const calls = [];
  const find = tool('find', async () => { calls.push('find'); return 'real'; });
  const other = tool('other', async () => { calls.push('other'); return 1; });
  const use = tool('use', async (x) => { calls.push('use'); return `got ${x}`; });
  const agent = async () => {
    const found = await find();
    await other();
    return use(found);
  };
  let first;
  await trace('t', async (h) => { first = h.id; await agent(); }, { dir });
  calls.length = 0;
  let second;
  const out = await trace('t', async (h) => { second = h.id; return agent(); }, { dir, replay: first, override: { 0: 'fake' } });
  assert.equal(out, 'got fake');
  assert.deepEqual(calls, ['use']);
  assert.equal(loadRun(dir, second).spans[0].overridden, true);
  rmSync(dir, { recursive: true });
});

test('Claude models are priced without configuration', () => {
  const usage = { input: 1_000_000, output: 0 };
  assert.equal(costOf({}, 'claude-sonnet-5-6', usage), 2);
  assert.equal(costOf({}, 'claude-haiku-4-5-20251001', usage), 1);
  assert.equal(costOf({}, 'claude-haiku-5-5', usage), 0.5);
  assert.equal(costOf({}, 'claude-haiku-5-5', { input: 1000, output: 0 }), 0.0001);
  assert.equal(costOf({}, 'unknown-model', usage), null);
});

test('plans decide what a run costs you', () => {
  const spans = [
    { kind: 'llm', model: 'claude-x', usage: {}, cost: 1 },
    { kind: 'llm', model: 'gpt-x', usage: {}, cost: 2 },
  ];
  assert.equal(costUnderPlans(spans, {}).label, '$3.00');
  assert.equal(costUnderPlans(spans, { anthropic: { type: 'subscription' } }).label, '$2.00 + plan ($1.00 api)');
  assert.equal(costUnderPlans(spans.slice(0, 1), { anthropic: { type: 'subscription' } }).label, 'plan ($1.00 api)');
});

test('billing is detected from the client credential and never stored', async () => {
  const dir = tmp();
  const make = (extra) => wrap({ messages: { create: async () => ({ usage: { input_tokens: 1, output_tokens: 1 } }) }, ...extra });
  let id;
  await trace('t', async (h) => {
    id = h.id;
    await make({ apiKey: 'sk-ant-api03-SECRET' }).messages.create({ model: 'claude-sonnet-5-6' });
    await make({ authToken: 'sk-ant-oat01-SECRET' }).messages.create({ model: 'claude-sonnet-5-6' });
    await make({ apiKey: 'sk-ant-api03-SECRET', baseURL: 'http://localhost:4000' }).messages.create({ model: 'x' });
  }, { dir });
  const { spans } = loadRun(dir, id);
  assert.deepEqual(spans.map((s) => s.billing), ['api', undefined, undefined]);
  assert.ok(!JSON.stringify(spans).includes('SECRET'));
  assert.equal(costUnderPlans(spans.slice(0, 1), { anthropic: { type: 'subscription' } }).value, 0, 'an API key is never covered by a plan');
  rmSync(dir, { recursive: true });
});

test('blame finds the step that broke the run', async () => {
  const dir = tmp();
  let stale = false;
  const calls = { a: 0 };
  const a = tool('a', async () => { calls.a++; return stale ? 'other wording' : 'wording'; });
  const price = tool('price', async () => (stale ? 10 : 20));
  const write = tool('write', async (x, p) => `${x}: ${p}`);
  const agent = () => span('step', 'root', async () => write(await a(), await price()));
  let good, bad;
  await trace('t', (h) => ((good = h.id), agent()), { dir });
  stale = true;
  await trace('t', (h) => ((bad = h.id), agent()), { dir });
  calls.a = 0;
  const report = await blame(agent, { good, bad, dir, pass: (out) => out.endsWith('20') });
  assert.equal(report.culprit.name, 'price');
  assert.deepEqual(report.tried.map((t) => [t.name, t.fixes]), [['a', false], ['price', true]]);
  assert.equal(calls.a, 0, 'unchanged steps come from the recording');
  const flaky = await blame(agent, { good, bad, dir, pass: () => true });
  assert.equal(flaky.culprit, null);
  rmSync(dir, { recursive: true });
});

test('prune finds steps that are safe to drop together', async () => {
  const dir = tmp();
  // Either source alone is enough, so only one of the two may be dropped.
  const a = tool('a', async () => 'x');
  const b = tool('b', async () => 'x');
  const noise = tool('noise', async () => ({ hits: ['n'] }));
  const join2 = tool('join', async (p, q) => p + q);
  const agent = async () => {
    const [p, q] = [await a(), await b()];
    await noise();
    return join2(p, q);
  };
  let run;
  await trace('t', (h) => ((run = h.id), agent()), { dir });
  const report = await prune(agent, { run, dir, pass: (out) => out.includes('x') });
  assert.deepEqual(report.removable.map((s) => s.name), ['a', 'noise']);
  rmSync(dir, { recursive: true });
});

const recordAll = async (dir, agent, inputs) => {
  const runs = [];
  for (const input of inputs) await trace('t', (h) => (runs.push(h.id), agent(input)), { dir, meta: { input } });
  return runs;
};

test('prune keeps a step that only one input needs', async () => {
  const dir = tmp();
  const extra = tool('extra', async (x) => `extra ${x}`);
  const noise = tool('noise', async () => 'n');
  const agent = async (x) => { const e = await extra(x); await noise(); return x === 'hard' ? e : 'easy'; };
  const pass = (out, x) => (x === 'hard' ? out === 'extra hard' : out === 'easy');
  const [easy, hard] = await recordAll(dir, agent, ['easy', 'hard']);
  const names = (r) => r.removable.map((s) => s.name);
  assert.deepEqual(names(await prune(agent, { runs: [easy], dir, pass })), ['extra', 'noise']);
  assert.deepEqual(names(await prune(agent, { runs: [easy, hard], dir, pass })), ['noise']);
  rmSync(dir, { recursive: true });
});

test('frozen tools are never executed during prune, even with new input', async () => {
  const dir = tmp();
  let sent = 0;
  const draft = tool('draft', async () => 'hello');
  const send = tool('send', async (text) => { sent++; return `sent ${text}`; });
  const agent = async () => { await send(await draft()); return 'done'; };
  const runs = await recordAll(dir, agent, [1]);
  const report = await prune(agent, { runs, dir, pass: (out) => out === 'done', freeze: ['send'] });
  assert.equal(sent, 1);
  assert.deepEqual(report.removable.map((s) => s.name), ['draft']);
  rmSync(dir, { recursive: true });
});

test('prune does not credit a step the rerun never reached', async () => {
  const dir = tmp();
  const route = tool('route', async () => 'long');
  const work = tool('work', async () => 'w');
  const agent = async () => { if ((await route()) === 'long') await work(); return 'ok'; };
  const runs = await recordAll(dir, agent, [1]);
  const report = await prune(agent, { runs, dir, pass: (out) => out === 'ok' });
  // Emptying route already skips work, so work has no separate evidence.
  assert.deepEqual([report.removable, report.needed, report.untested].map((l) => l.map((s) => s.name)), [['route'], [], ['work']]);
  rmSync(dir, { recursive: true });
});

test('prune drops a whole parent step at once and measures tokens saved downstream', async () => {
  const dir = tmp();
  const inner = tool('inner', async () => 'x'.repeat(100));
  const ask = llm('ask', async (ctx) => ({ text: 'yes', usage: { input_tokens: ctx.length, output_tokens: 1 } }));
  const agent = async () => (await ask(await span('step', 'research', () => inner()))).text;
  const runs = await recordAll(dir, agent, [1]);
  const report = await prune(agent, { runs, dir, pass: (out) => out === 'yes' });
  assert.deepEqual(report.removable.map((s) => s.name), ['research']);
  assert.equal(report.saved.drop.tokens, 100);
  rmSync(dir, { recursive: true });
});

test('prune trims a needed result down to the part the answer uses', async () => {
  const dir = tmp();
  const rows = Array.from({ length: 32 }, (_, i) => ({ id: i, note: 'some text here' }));
  const query = tool('query', async () => ({ rows, total: 32 }));
  const agent = async () => ((await query()).rows.some((r) => r.id === 21) ? 'found' : 'missing');
  const runs = await recordAll(dir, agent, [1]);
  const report = await prune(agent, { runs, dir, pass: (out) => out === 'found' });
  assert.deepEqual(report.needed.map((s) => s.name), ['query']);
  assert.equal(report.trimmed.length, 1);
  assert.ok(report.trimmed[0].used < 0.1, `used ${report.trimmed[0].used}`);
  assert.equal((await prune(agent, { runs, dir, pass: (out) => out === 'found', trim: false })).trimmed.length, 0);
  rmSync(dir, { recursive: true });
});

test('prune moves calls to a cheaper model only where the answer still passes', async () => {
  const dir = tmp();
  const seen = [];
  const client = wrap({ messages: { create: async ({ model, ask }) => {
    seen.push(`${ask} ${model}`);
    if (model === 'broken') throw new Error('unknown model');
    const text = ask === 'hard' && model.includes('haiku') ? 'bad' : 'good';
    return { text, usage: { input_tokens: 1000, output_tokens: 10 } };
  } } });
  const call = async (ask) => (await client.messages.create({ model: 'claude-sonnet-5-6', ask })).text;
  const agent = async () => `${await call('easy')} ${await call('hard')}`;
  const runs = await recordAll(dir, agent, [1]);
  const events = [];
  const report = await prune(agent, {
    runs, dir, pass: (out) => out === 'good good', onStep: (s) => events.push(s.verdict),
    models: ['claude-opus-5-6', 'broken', 'claude-haiku-5-5'],
  });
  assert.deepEqual(report.cheaper.map((s) => [s.key, s.to]), [['llm messages.create #1', 'claude-haiku-5-5']]);
  assert.ok(events.includes('error'), 'an API error is not reported as a quality problem');
  assert.ok(!seen.some((s) => s.includes('opus')), 'pricier models are never called');
  assert.ok(report.saved.models.cost > 0);
  rmSync(dir, { recursive: true });
});

test('reruns reuse identical calls, except between tries, and stop at the limits', async () => {
  const dir = tmp();
  let asked = 0;
  const a = tool('a', async () => 'A');
  const b = tool('b', async () => 'B');
  const ask = llm('ask', async (x) => { asked++; return { text: x ? 'yes' : 'no', usage: { input_tokens: 1000, output_tokens: 0 } }; }, { model: 'claude-sonnet-5-6' });
  // Emptying a or b leads to the same question, asked once.
  const agent = async () => (await ask(((await a()) && (await b())) ? 1 : 0)).text;
  const runs = await recordAll(dir, agent, [1]);
  const pass = (out) => out === 'yes';
  asked = 0;
  await prune(agent, { runs, dir, pass });
  assert.equal(asked, 1);
  const capped = await prune(agent, { runs, dir, pass, maxCost: 0.001 });
  assert.match(capped.stopped, /spending limit/);
  assert.match((await prune(agent, { runs, dir, pass, maxReruns: 2 })).stopped, /2 reruns/);

  let flips = 0;
  const vary = llm('vary', async () => { flips++; return 'v'; });
  const agent2 = async () => { await vary(await a()); return 'ok'; };
  const [run] = await recordAll(dir, agent2, [1]);
  flips = 0;
  await prune(agent2, { run, dir, pass: () => true, tries: 3 });
  assert.equal(flips, 3, 'every try samples the model again');
  rmSync(dir, { recursive: true });
});

test('wrap handles withOptions, unbound SDK helpers and messages.stream()', async () => {
  const dir = tmp();
  let calls = 0;
  const reply = { role: 'assistant', content: [{ type: 'text', text: 'hi there' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 2 } };
  // Like the SDK: stream() needs its own create(), returns at once, and emits events later.
  class Messages {
    #raw() { calls++; return reply; }
    create() { return Promise.resolve(this.#raw()); }
    stream() {
      const listeners = [];
      const done = Promise.resolve().then(() => new Promise((r) => setTimeout(r, 5))).then(() => {
        const m = this.#raw();
        listeners.forEach(([e, f]) => e === 'text' && f('hi there', 'hi there'));
        return m;
      });
      return {
        on(e, f) { listeners.push([e, f]); return this; },
        finalMessage: () => done,
        async *[Symbol.asyncIterator]() { await done; yield { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi there' } }; },
      };
    }
  }
  class Client { messages = new Messages(); withOptions() { return new Client(); } }
  const client = wrap(new Client());
  const uses = {
    options: async () => (await client.withOptions({}).messages.create({})).content[0].text,
    finalText: () => client.messages.stream({}).finalText(),
    iterate: async () => (await collect(client.messages.stream({})))[0].delta.text,
    events: async () => { let t = ''; await client.messages.stream({}).on('text', (d) => (t += d)).done(); return t; },
  };
  for (const [name, use] of Object.entries(uses)) {
    let id;
    assert.equal(await trace(name, (h) => ((id = h.id), use()), { dir }), 'hi there', name);
    const { spans } = loadRun(dir, id);
    assert.deepEqual([spans.length, spans[0].status, spans[0].usage], [1, 'ok', { input: 5, output: 2 }], name);
    calls = 0;
    assert.equal(await trace(name, use, { dir, replay: id }), 'hi there', `${name} replayed`);
    assert.equal(calls, 0, `${name} replay makes no call`);
  }
  rmSync(dir, { recursive: true });
});

test('prune empties a model reply without breaking its shape, and separates API errors', async () => {
  const dir = tmp();
  let down = false;
  const client = wrap({ messages: { create: async ({ ask }) => {
    if (down && ask !== 'plan') throw new Error('429 rate limited');
    return { content: [{ type: 'text', text: `re: ${ask}` }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } };
  } } });
  const say = async (ask) => (await client.messages.create({ ask })).content.find((b) => b.type === 'text').text;
  const agent = async () => { await say('chatter'); return say('answer'); };
  const runs = await recordAll(dir, agent, [1]);
  const report = await prune(agent, { runs, dir, pass: (out) => out === 're: answer' });
  assert.deepEqual([report.removable.map((s) => s.key), report.needed.map((s) => s.key)], [['llm messages.create #1'], ['llm messages.create #2']]);

  const chained = async () => say(await say('plan'));
  const [run] = await recordAll(dir, chained, [1]);
  down = true;
  const blocked = await prune(chained, { run, dir, pass: (out) => out.startsWith('re:') });
  assert.match(blocked.untested[0].error, /429/);
  assert.ok(!blocked.needed.some((s) => s.key.endsWith('#1')), 'a rate limit is not proof the step is needed');
  rmSync(dir, { recursive: true });
});

test('prune keeps a JSON model reply parseable when it empties it', async () => {
  const dir = tmp();
  const client = wrap({ chat: { completions: { create: async ({ ask }) => ({
    choices: [{ message: { role: 'assistant', content: JSON.stringify({ answer: `re: ${ask}` }) }, finish_reason: 'stop' }],
  }) } } });
  const say = async (ask) => JSON.parse((await client.chat.completions.create({ ask })).choices[0].message.content).answer;
  const agent = async () => { await say('chatter'); return say('answer'); };
  const [run] = await recordAll(dir, agent, [1]);
  const report = await prune(agent, { run, dir, pass: (out) => out === 're: answer' });
  assert.deepEqual([report.removable.length, report.needed.length], [1, 1]);
  rmSync(dir, { recursive: true });
});

test('prune runs the final agent fresh and reports cuts that only passed by luck', async () => {
  const dir = tmp();
  // Right every time with the hint; without it, right once and then wrong.
  let lucky = 1;
  const client = wrap({ messages: { create: async ({ hint }) => ({ content: [{ type: 'text', text: hint || lucky-- > 0 ? 'right' : 'wrong' }] }) } });
  const hint = tool('hint', async () => 'the hint');
  const agent = async () => (await client.messages.create({ hint: await hint() })).content[0].text;
  const [run] = await recordAll(dir, agent, [1]);
  const opts = { run, dir, pass: (out) => out === 'right' };
  const report = await prune(agent, opts);
  assert.equal(report.removable[0].name, 'hint');
  assert.deepEqual(report.confirmed, { runs: 3, passed: 0, applied: 3, original: 3 });

  lucky = Infinity;
  assert.deepEqual((await prune(agent, opts)).confirmed, { runs: 3, passed: 3, applied: 3 });
  assert.equal((await prune(agent, { ...opts, confirm: 0 })).confirmed, undefined);
  rmSync(dir, { recursive: true });
});

test('flaky measures the pass rate and names the step that varies', async () => {
  const dir = tmp();
  // The first call sometimes picks the wrong plan; the second always reports what it is given.
  let n = 0;
  let down = false;
  let lookups = 0;
  const client = wrap({ messages: { create: async ({ ask }) => {
    if (down) throw new Error('429 rate limited');
    return { content: [{ type: 'text', text: ask === 'which plan?' ? (n++ % 3 === 2 ? 'Team' : 'Pro') : `answer: ${ask}` }] };
  } } });
  const lookup = tool('lookup', async (plan) => (lookups++, `${plan} costs money`));
  const say = async (ask) => (await client.messages.create({ ask })).content[0].text;
  const agent = async () => say(await lookup(await say('which plan?')));
  const [run] = await recordAll(dir, agent, ['q']);
  lookups = 0;
  const opts = { run, dir, times: 5, pass: (out) => out.includes('Pro') };

  const { inputs: [result] } = await flaky(agent, opts);
  assert.deepEqual([result.passed.length, result.failed.length], [3, 2]);
  assert.deepEqual([result.blame.culprit.seq, result.blame.culprit.sameInput], [0, true]);
  assert.equal(result.input, 'q');
  assert.ok(listRuns(dir).filter((r) => r.experiment === 'flaky').length === 5);

  down = true;
  const blocked = await flaky(agent, opts);
  assert.match(blocked.stopped, /429/);
  assert.deepEqual([blocked.inputs[0].passed.length, blocked.inputs[0].failed.length], [0, 0], 'a rate limit is not a failed run');
  rmSync(dir, { recursive: true });
});

test('compareRates tells a real change from luck', () => {
  const rate = (passed, total) => ({ passed, total });
  assert.equal(compareRates(rate(1, 6), rate(6, 6)), 'better');
  assert.equal(compareRates(rate(6, 6), rate(1, 6)), 'worse');
  assert.equal(compareRates(rate(4, 5), rate(5, 5)), 'unclear');
  assert.equal(compareRates(rate(3, 5), rate(6, 10)), 'same');
  assert.equal(compareRates(rate(0, 1), rate(1, 1)), 'unclear');
});

test('flaky history remembers the last result per agent and input, and survives a damaged file', () => {
  const dir = tmp();
  assert.equal(lastResult(dir, 'a', 'q'), undefined);
  saveResult(dir, 'a', 'q', { passed: 1, total: 6 });
  saveResult(dir, 'a', { q: 2 }, { passed: 5, total: 5 });
  saveResult(dir, 'a', 'q', { passed: 6, total: 6 });
  assert.equal(lastResult(dir, 'a', 'q').passed, 6);
  assert.equal(lastResult(dir, 'a', { q: 2 }).total, 5);
  assert.equal(lastResult(dir, 'b', 'q'), undefined);
  writeFileSync(join(dir, 'flaky.json'), '{oops');
  assert.equal(lastResult(dir, 'a', 'q'), undefined);
  rmSync(dir, { recursive: true });
});

test('the flaky command compares with the last time it ran', () => {
  const dir = tmp();
  const file = join(dir, 'check.mjs');
  // Always wrong until FIXED is set, like an agent before and after a prompt change.
  writeFileSync(file, `
    export const name = 'demo';
    export const inputs = ['q'];
    export const agent = async () => (process.env.FIXED ? 'right' : 'wrong');
    export const pass = (out) => out === 'right';
  `);
  const cli = (args, env = {}) => execFileSync(process.execPath, ['src/cli.js', ...args, '--dir', dir], { encoding: 'utf8', env: { ...process.env, ...env } });
  cli(['record', file]);
  assert.doesNotMatch(cli(['flaky', file]), /last time/);
  assert.match(cli(['flaky', file], { FIXED: '1' }), /5 of 5 passed {2}q\n {2}last time 0 of 5: better/);
  assert.match(cli(['flaky', file], { FIXED: '1' }), /last time 5 of 5: no change/);
  assert.equal(JSON.parse(cli(['flaky', file, '--json'])).inputs[0].before.change, 'worse');
  rmSync(dir, { recursive: true });
});

test('prune reports which part of a big result was enough, for each input', async () => {
  const dir = tmp();
  const facts = Array.from({ length: 40 }, (_, i) => `Fact ${i} is about something else.`);
  const read = tool('read', async () => [...facts, 'Pro is $24.', ...facts, 'Team is $58.'].join('\n'));
  const agent = async (plan) => (await read()).match(new RegExp(`${plan} is (\\$\\d+)`))?.[1] ?? 'unknown';
  const runs = await recordAll(dir, agent, ['Pro', 'Team']);
  const report = await prune(agent, { runs, dir, pass: (out, plan) => out === { Pro: '$24', Team: '$58' }[plan] });
  assert.deepEqual(report.trimmed[0].enough.map((e) => [e.input, e.output.trim()]), [['Pro', 'Pro is $24.'], ['Team', 'Team is $58.']]);
  rmSync(dir, { recursive: true });
});
