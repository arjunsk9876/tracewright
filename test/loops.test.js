// Agents where the model picks the tools, so the path can change from run to run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trace, tool, wrap, blame, flaky, prune } from '../src/index.js';
import { loadRun } from '../src/store.js';
import { diffRuns } from '../src/diff.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'tracewright-'));

/**
 * A tool loop in the OpenAI format. `decide(seen)` plays the model: it gets the tool results so far as
 * [{ name, result }] and returns { use, query } or { say }. Like a real API, every reply has fresh ids.
 */
function loop(decide, tools) {
  let n = 0;
  const live = Object.fromEntries(Object.keys(tools).map((k) => [k, 0]));
  const client = wrap({ chat: { completions: { create: async ({ messages }) => {
    const calls = new Map(messages.flatMap((m) => m.tool_calls ?? []).map((c) => [c.id, c.function.name]));
    const d = decide(messages.filter((m) => m.role === 'tool').map((m) => ({ name: calls.get(m.tool_call_id), result: m.content })));
    const message = d.use
      ? { role: 'assistant', content: null, tool_calls: [{ id: `call_${++n}`, type: 'function', function: { name: d.use, arguments: JSON.stringify({ query: d.query ?? 'q' }) } }] }
      : { role: 'assistant', content: d.say };
    return { id: `chat_${++n}`, created: n, choices: [{ message, finish_reason: d.use ? 'tool_calls' : 'stop' }] };
  } } } });
  const traced = Object.fromEntries(Object.entries(tools).map(([name, fn]) => [name, tool(name, async (args) => (live[name]++, fn(args)))]));
  const agent = async (question) => {
    const messages = [{ role: 'user', content: question }];
    for (let turn = 0; turn < 8; turn++) {
      const { message } = (await client.chat.completions.create({ model: 'm', messages })).choices[0];
      if (!message.tool_calls) return message.content;
      messages.push(message);
      for (const c of message.tool_calls) {
        messages.push({ role: 'tool', tool_call_id: c.id, content: await traced[c.function.name](JSON.parse(c.function.arguments)) });
      }
    }
    return 'gave up';
  };
  return { agent, live };
}

async function record(dir, agent) {
  let id;
  await trace('loop', (h) => ((id = h.id), agent('q')), { dir, meta: { input: 'q' } });
  return id;
}

const docs = async () => 'Pro is $24';
const blog = async () => 'We moved office';
const pass = (out) => out.includes('$24');

test('diff ignores ids that change on every model call', async () => {
  const dir = tmp();
  const { agent } = loop((seen) => (seen.length ? { say: seen[0].result } : { use: 'docs' }), { docs });
  const [a, b] = [loadRun(dir, await record(dir, agent)), loadRun(dir, await record(dir, agent))];
  assert.equal(diffRuns(a, b).firstDivergence, -1);
  rmSync(dir, { recursive: true });
});

test('prune: a tool the agent simply calls again is needed', async () => {
  const dir = tmp();
  const { agent } = loop((seen) => {
    const good = seen.find((s) => s.result);
    return good ? { say: good.result } : { use: 'docs' };
  }, { docs });
  const report = await prune(agent, { run: await record(dir, agent), dir, pass, trim: false });
  assert.deepEqual(report.removable, []);
  assert.ok(report.needed.find((s) => s.name === 'docs').extraSteps, 'and it says why');
  rmSync(dir, { recursive: true });
});

test('prune: the final check applies cuts even when the tools come in another order', async () => {
  const dir = tmp();
  let first = 'blog';
  const sawBlog = [];
  const { agent } = loop((seen) => {
    const has = (n) => seen.some((s) => s.name === n);
    if (seen.length === 2) sawBlog.push(seen.find((s) => s.name === 'blog').result);
    if (seen.length === 2) return { say: seen.find((s) => s.name === 'docs').result };
    return { use: has(first) ? (first === 'blog' ? 'docs' : 'blog') : first };
  }, { docs, blog });
  const run = await record(dir, agent);
  sawBlog.length = 0;
  const report = await prune(agent, { run, dir, pass, trim: false, onStep: (s) => {
    if (s.verdict === 'final check') { first = 'docs'; sawBlog.length = 0; }
  } });
  assert.deepEqual(report.removable.map((s) => s.name), ['blog']);
  assert.deepEqual(sawBlog, ['', '', ''], 'the blog result stays empty in every fresh run');
  assert.deepEqual(report.confirmed, { runs: 3, passed: 3, applied: 3 });
  rmSync(dir, { recursive: true });
});

test('prune: the final check says when fresh runs never reached the cuts', async () => {
  const dir = tmp();
  let useBlog = true;
  const { agent } = loop((seen) => {
    if (useBlog && !seen.some((s) => s.name === 'blog')) return { use: 'blog' };
    const found = seen.find((s) => s.name === 'docs');
    return found ? { say: found.result } : { use: 'docs' };
  }, { docs, blog });
  const run = await record(dir, agent);
  const report = await prune(agent, { run, dir, pass, trim: false, onStep: (s) => { if (s.verdict === 'final check') useBlog = false; } });
  assert.deepEqual(report.confirmed, { runs: 3, passed: 3, applied: 0 });
  rmSync(dir, { recursive: true });
});

test('fresh runs answer a tool call from the recording wherever it comes in the run', async () => {
  const dir = tmp();
  let first = 'blog';
  const { agent, live } = loop((seen) => {
    if (seen.length === 2) return { say: seen.find((s) => s.name === 'docs').result };
    return { use: seen.length ? (first === 'blog' ? 'docs' : 'blog') : first };
  }, { docs, blog });
  const run = await record(dir, agent);
  first = 'docs';
  await flaky(agent, { run, dir, pass, times: 2 });
  assert.deepEqual(live, { docs: 1, blog: 1 }, 'only the recording ran the tools');
  rmSync(dir, { recursive: true });
});

test('blame: a lucky second try later in the run is not credited to an earlier step', async () => {
  const dir = tmp();
  // The first call words its query differently each time, which changes nothing.
  // The last call is what varies: wrong once, then right.
  let answers = 0;
  let q = 0;
  const { agent } = loop((seen) => (seen.length ? { say: answers++ === 1 ? 'no idea' : seen[0].result } : { use: 'docs', query: `price ${++q}` }), { docs });
  const good = await record(dir, agent);
  const bad = await record(dir, agent);
  const { culprit } = await blame(agent, { good, bad, dir, pass });
  assert.equal(culprit.seq, 2);
  rmSync(dir, { recursive: true });
});

test('blame: names the step where the model picked the wrong tool', async () => {
  const dir = tmp();
  let picks = 0;
  const { agent } = loop((seen) => (seen.length ? { say: seen[0].result } : { use: picks++ === 0 ? 'docs' : 'blog' }), { docs, blog });
  const good = await record(dir, agent);
  const bad = await record(dir, agent);
  const { culprit } = await blame(agent, { good, bad, dir, pass });
  assert.deepEqual([culprit.seq, culprit.sameInput], [0, true]);
  rmSync(dir, { recursive: true });
});

test('prune: points out a tool call that repeats an earlier one', async () => {
  const dir = tmp();
  // Searches twice for the same thing, and again if the second result is empty.
  const { agent } = loop((seen) => (seen.filter((s) => s.result).length < 2 ? { use: 'docs' } : { say: seen[0].result }), { docs });
  const report = await prune(agent, { run: await record(dir, agent), dir, pass, trim: false });
  const uses = report.needed.filter((s) => s.name === 'docs');
  assert.deepEqual(uses.map((s) => Boolean(s.repeated)), [false, true]);
  rmSync(dir, { recursive: true });
});
