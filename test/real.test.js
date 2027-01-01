import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { blame, check, flaky, tool, trace, wrap } from '../src/index.js';
import { unwrapped } from '../src/real.js';
import { loadRun } from '../src/store.js';

const inTemp = async (work) => {
  const dir = mkdtempSync(join(tmpdir(), 'tracewright-'));
  try {
    await work(dir);
  } finally {
    rmSync(dir, { recursive: true });
  }
};

async function recordRun(dir, agent, input = 'q') {
  let id;
  await trace('a', (h) => ((id = h.id), agent(input)), { dir, meta: { input } });
  return id;
}

let ids = 0;
/** A model that asks for `name` once, then repeats what it was told. */
const fakeClient = (name) => wrap({
  messages: {
    async create({ messages }) {
      const told = messages.at(-1).content?.[0];
      return told?.type === 'tool_result'
        ? { content: [{ type: 'text', text: told.content }], usage: { input_tokens: 1, output_tokens: 1 } }
        : { content: [{ type: 'tool_use', id: `c${ids++}`, name, input: {} }], usage: { input_tokens: 1, output_tokens: 1 } };
    },
  },
});

/** An agent loop around that model. `run` does what the tool does. */
const loop = (name, run, offered = name) => async (question) => {
  const client = fakeClient(name);
  const tools = [{ name: offered }];
  const messages = [{ role: 'user', content: question }];
  const { content } = await client.messages.create({ model: 'm', tools, messages });
  const result = await run();
  messages.push({ role: 'assistant', content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: content[0].id, content: result }] });
  return (await client.messages.create({ model: 'm', tools, messages })).content[0].text;
};

const pass = (answer) => answer === '$24';

test('a tool whose input changes every time is reported as run for real', () => inTemp(async (dir) => {
  let n = 0;
  let ran = 0;
  const price = tool('price-changing', async () => (ran++, '$24'));
  const agent = () => price({ plan: 'pro', at: n++ });
  const run = await recordRun(dir, agent);
  const report = await flaky(agent, { run, pass, dir, times: 3 });
  assert.equal(ran, 4);
  const [{ example, ...found }, ...others] = report.realTools;
  assert.deepEqual(found, {
    name: 'price-changing', calls: 3, runs: 3, reason: 'called with something new',
    input: [{ plan: 'pro', at: 1 }], recorded: [{ plan: 'pro', at: 0 }],
  });
  assert.equal(others.length, 0);
  assert.ok(loadRun(dir, example));
}));

test('nothing is reported when every tool answers from the recording, is frozen, or runs in check', () => inTemp(async (dir) => {
  let n = 0;
  const same = tool('same', async () => '$24');
  const sent = tool('sent', async () => 'ok');
  const agent = async () => (await sent(n++), same('pro'));
  const run = await recordRun(dir, agent);
  const report = await flaky(agent, { run, pass, dir, times: 2, freeze: ['sent'] });
  assert.equal('realTools' in report, false);
  assert.equal('unwrapped' in report, false);
  assert.equal('realTools' in await check(agent, { pass, dir, times: 2 }), false);
}));

test('the reason says why the recording could not be used', () => inTemp(async (dir) => {
  const reasonOf = async (record, rerun = record) => {
    const run = await recordRun(dir, record);
    return (await flaky(rerun, { run, pass: () => true, dir, times: 1 })).realTools[0].reason;
  };
  const one = tool('one', async () => '$24');
  const two = tool('two', async () => '$24');
  const fails = tool('fails', async () => { throw new Error('down'); });
  const outer = tool('outer', () => one());
  assert.equal(await reasonOf(() => one(), () => two()), 'not in the recording');
  assert.equal(await reasonOf(() => one(), async () => (await one(), await one(), one())), 'called more often than in the recording');
  assert.equal(await reasonOf(() => fails().catch(() => 'x')), 'it failed in the recording');
  assert.equal(await reasonOf(() => outer()), 'it has steps inside it, so its own code runs again');
}));

test('blame reports real tool runs too', () => inTemp(async (dir) => {
  let n = 0;
  const price = tool('price-blame', async () => '$58');
  const agent = () => price(n++);
  const run = await recordRun(dir, agent);
  const report = await blame(agent, { good: run, bad: run, pass, dir });
  assert.equal(report.realTools[0].name, 'price-blame');
}));

test('a tool the model used that was never recorded is found', () => inTemp(async (dir) => {
  const seen = async (agent) => unwrapped(loadRun(dir, await recordRun(dir, agent)).spans);
  assert.deepEqual(await seen(loop('bare', async () => '$24')), ['bare']);
  // Wrapped, but the agent calls the original by mistake.
  tool('raw', async () => '$24');
  assert.deepEqual(await seen(loop('raw', async () => '$24')), ['raw']);
  // Recorded, under its own name or another one.
  assert.deepEqual(await seen(loop('wrapped-same', tool('wrapped-same', async () => '$24'))), []);
  assert.deepEqual(await seen(loop('model-name', tool('code-name', async () => '$24'))), []);
  // The model made this tool up, so nothing ran.
  assert.deepEqual(await seen(loop('made-up', async () => 'no such tool', 'other')), []);
}));

test('OpenAI calls and streamed calls are understood too', () => {
  const chat = (first, second) => [
    { id: 's0', seq: 0, parent: null, kind: 'llm', name: 'x', ...first },
    { id: 's1', seq: 1, parent: null, kind: 'llm', name: 'x', ...second },
  ];
  const input = [{ tools: [{ type: 'function', function: { name: 'find' } }], messages: [] }];
  const answered = { input: [{ messages: [{ role: 'tool', tool_call_id: 'c1', content: 'x' }] }] };
  const call = { id: 'c1', type: 'function', function: { name: 'find', arguments: '{}' } };
  assert.deepEqual(unwrapped(chat({ input, output: { choices: [{ message: { tool_calls: [call] } }] } }, answered)), ['find']);
  assert.deepEqual(unwrapped(chat({ input, output: { text: '{}' }, chunks: [{ choices: [{ delta: { tool_calls: [{ index: 0, ...call }] } }] }] }, answered)), ['find']);
  assert.deepEqual(unwrapped(chat(
    { input: [{ tools: [{ type: 'function', name: 'find' }] }], output: { output: [{ type: 'function_call', call_id: 'c1', name: 'find', arguments: '{}' }] } },
    { input: [{ input: [{ type: 'function_call_output', call_id: 'c1', output: 'x' }] }] },
  )), ['find']);
  // Asked for, but never answered.
  assert.deepEqual(unwrapped(chat({ input, output: { choices: [{ message: { tool_calls: [call] } }] } }, { input: [{ messages: [] }] })), []);
});

test('a frozen tool that is not wrapped stops the test before it runs again', () => inTemp(async (dir) => {
  let sent = 0;
  const agent = loop('send_bare', async () => (sent++, '$24'));
  const run = await recordRun(dir, agent);
  assert.equal(sent, 1);
  const options = { pass, dir, times: 3, freeze: ['send_bare'] };
  await assert.rejects(flaky(agent, { run, ...options }), /send_bare is in freeze, but not wrapped with tool\(\)/);
  await assert.rejects(check(agent, { inputs: ['q'], recordings: new Map([['"q"', run]]), ...options }), /send_bare is in freeze/);
  assert.equal(sent, 1);
  // Without a recording it is noticed after one run.
  await assert.rejects(check(agent, options), /send_bare is in freeze/);
  assert.equal(sent, 2);
}));

test('record and audit print it', () => inTemp(async (dir) => {
  const cli = new URL('../src/cli.js', import.meta.url).pathname;
  const lib = pathToFileURL(new URL('../src/index.js', import.meta.url).pathname).href;
  const file = join(dir, 'check.mjs');
  writeFileSync(file, `
    import { tool, wrap } from ${JSON.stringify(lib)};
    const client = wrap({ messages: { create: async ({ messages }) => messages.length > 1
      ? { content: [{ type: 'text', text: 'It is $24.' }] }
      : { content: [{ type: 'tool_use', id: 'c' + Math.random(), name: 'bare', input: {} }] } } });
    const price = tool('price', async () => '$24');
    export const agent = async (q) => {
      await price({ note: 'a long enough part that stays the same', at: process.hrtime.bigint() });
      const messages = [{ role: 'user', content: q }];
      const { content } = await client.messages.create({ tools: [{ name: 'bare' }], messages });
      messages.push({ role: 'assistant', content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: content[0].id, content: 'x' }] });
      return (await client.messages.create({ tools: [{ name: 'bare' }], messages })).content[0].text;
    };
    export const pass = (a) => a.includes('$24');
    export const inputs = ['how much?'];
  `);
  const run = async (...args) => (await promisify(execFile)(process.execPath, [cli, ...args, '--dir', join(dir, 'runs')], { cwd: dir })).stdout;
  assert.match(await run('record', file), /used without tool\(\), so tests probably run it for real: bare/);
  const out = await run('audit', file);
  assert.match(out, /these tools ran for real, not from the recording:\n {2}price {2}\d+ times in \d+ runs: called with something new\n {4}recorded {2}\.\.\..*\n {4}now {7}\.\.\./);
  assert.doesNotMatch(out, /nothing to fix/);
  assert.match(out, /used without tool\(\), so tests probably run it for real: bare/);
}));
