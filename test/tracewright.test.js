import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configure, trace, span, llm, tool, plain } from '../src/index.js';
import { loadRun, listRuns } from '../src/store.js';
import { diffRuns } from '../src/diff.js';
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
