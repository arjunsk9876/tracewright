import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { facts, llm, tool, trace, wrap } from '../src/index.js';
import { loadRun } from '../src/store.js';

/** The parts of the OpenAI SDK (7.83.0) that matter here: its helpers call create() through this._client. */
function fakeOpenAI() {
  const client = { calls: 0 };
  const streamOf = (chunks) => ({ controller: new AbortController(), async *[Symbol.asyncIterator]() { yield* chunks; } });
  const collect = async (stream, text) => {
    let all = '';
    for await (const chunk of stream) all += text(chunk);
    if (stream.controller.signal.aborted) throw new Error('aborted');
    return all;
  };
  class Completions {
    _client = client;
    async create({ stream, messages }) {
      client.calls++;
      const delta = (content) => ({ choices: [{ delta: { content } }] });
      if (stream) return streamOf([delta('It is '), delta('$24.')]);
      const found = messages.find((m) => m.role === 'tool');
      return { choices: [{ message: found ? { content: `It is ${found.content}.` } : { tool_calls: [{ id: 'c' }] } }], usage: { prompt_tokens: 10, completion_tokens: 2 } };
    }
    async parse() {
      client.calls++;
      return { choices: [{ message: { content: '{"price":24}', parsed: { price: 24 } } }], usage: { prompt_tokens: 10, completion_tokens: 2 } };
    }
    stream(body) {
      return { finalContent: async () => collect(await this._client.chat.completions.create({ ...body, stream: true }), (c) => c.choices[0].delta.content) };
    }
    runTools({ messages, tools }) {
      return { finalContent: async () => {
        await this._client.chat.completions.create({ messages, stream: false });
        const content = await tools[0].function.function();
        return (await this._client.chat.completions.create({ messages: [...messages, { role: 'tool', content }], stream: false })).choices[0].message.content;
      } };
    }
  }
  class Responses {
    _client = client;
    async create() {
      client.calls++;
      return streamOf([{ type: 'response.output_text.delta', delta: '$24' }, { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 2 } } }]);
    }
    stream(body) {
      return { finalText: async () => collect(await this._client.responses.create({ ...body, stream: true }), (e) => e.delta ?? '') };
    }
  }
  return Object.assign(client, { chat: { completions: new Completions() }, responses: new Responses() });
}

test('OpenAI helpers are recorded call by call, and replay without calling the API', async () => {
  const real = fakeOpenAI();
  const client = wrap(real);
  const messages = [{ role: 'user', content: 'How much?' }];
  const price = tool('price', async () => '$24');
  const cases = {
    parse: [async () => (await client.chat.completions.parse({ messages })).choices[0].message.parsed, { price: 24 }, ['llm chat.completions.parse']],
    stream: [() => client.chat.completions.stream({ messages }).finalContent(), 'It is $24.', ['llm chat.completions.create']],
    runTools: [() => client.chat.completions.runTools({ messages, tools: [{ function: { function: price } }] }).finalContent(), 'It is $24.',
      ['llm chat.completions.create', 'tool price', 'llm chat.completions.create']],
    responses: [() => client.responses.stream({ input: 'q' }).finalText(), '$24', ['llm responses.create']],
  };
  const dir = mkdtempSync(join(tmpdir(), 'tracewright-'));
  try {
    for (const [name, [run, expected, steps]] of Object.entries(cases)) {
      let id;
      assert.deepEqual(await trace('a', (h) => ((id = h.id), run()), { dir }), expected, name);
      assert.deepEqual(loadRun(dir, id).spans.map((s) => `${s.kind} ${s.name}`), steps, name);
      const before = real.calls;
      assert.deepEqual(await trace('a', run, { dir, replay: id }), expected, `${name} replayed`);
      assert.equal(real.calls, before, `${name} replayed without a call`);
      assert.deepEqual(await run(), expected, `${name} outside a trace`);
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});

/** The parts of the Anthropic SDK (1.25.0) its tool runner needs: a client that can be copied with another fetch. */
function fakeAnthropic(fetch) {
  const client = { fetch, _supportsMessageThreads: true, withOptions: (options) => fakeAnthropic(options.fetch) };
  const post = async (body) => {
    const response = await client.fetch('https://api.anthropic.com/v1/messages?beta=true', { method: 'POST', body: JSON.stringify(body) });
    if (!response.ok) throw new Error(`API said ${response.status}`);
    if (!body.stream) return response.json();
    const events = (await response.text()).trim().split(/\r?\n\r?\n/).map((e) => JSON.parse(e.match(/^data: (.*)$/m)[1]));
    const failed = events.find((e) => e.type === 'error');
    if (failed) throw new Error(failed.error.message);
    return { content: events.filter((e) => e.type === 'content_block').map((e) => e.block) };
  };
  const toolRunner = async ({ tools, thread, ...body }) => {
    assert.ok(thread === undefined || thread === false);
    for (let messages = body.messages; ;) {
      const { content } = await post({ ...body, messages, ...(thread === false ? {} : { previous_message_id: null }) });
      const call = content.find((b) => b.type === 'tool_use');
      if (!call) return content[0].text;
      const result = await tools[0].run(call.input, { toolUse: call, toolUseBlock: call });
      messages = [...messages, { role: 'assistant', content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: result }] }];
    }
  };
  /** A thread that sends whatever is new, or everything when it does not run on the server. */
  const threadOf = ({ thread, messages = [], ...body }, options = {}) => {
    const all = [...messages];
    return {
      update: (_params, more) => Object.assign(options, more),
      options,
      async send(content) {
        all.push({ role: 'user', content });
        const { content: reply } = await post({ ...body, messages: thread === false ? all : all.slice(-1) });
        all.push({ role: 'assistant', content: reply });
        return reply[0];
      },
    };
  };
  return Object.assign(client, { beta: { messages: {
    _client: client, toolRunner, thread: threadOf, _toolRunnerThread: (body) => ({ thread: threadOf(body), settings: {} }),
  } } });
}

test('Anthropic\'s tool runner is recorded request by request, streamed or not', async () => {
  let ids = 0;
  const sent = [];
  const api = async (_url, { body }) => {
    const request = JSON.parse(body);
    sent.push(request);
    if (request.model === 'bad') return new Response('{"error":{"message":"no such model"}}', { status: 400 });
    const price = body.match(/\$\d+/)?.[0];
    const block = price ? { type: 'text', text: `It is ${price}. ✓` } : { type: 'tool_use', id: `id${ids++}`, input: { q: 'Pro' } };
    if (!request.stream) return Response.json({ content: [block], usage: { input_tokens: 9, output_tokens: 3 } });
    const events = request.model === 'dies' ? [{ type: 'error', error: { message: 'Overloaded' } }]
      : [{ type: 'message_start', message: { usage: { input_tokens: 9 } } }, { type: 'content_block', block }, { type: 'message_delta', usage: { output_tokens: 3 } }];
    const bytes = new TextEncoder().encode(events.map((e) => `event: ${e.type}\r\ndata: ${JSON.stringify(e)}\r\n\r\n`).join(''));
    // In small pieces, so events and even characters arrive split.
    return new Response(new ReadableStream({ start(to) { for (let i = 0; i < bytes.length; i += 7) to.enqueue(bytes.slice(i, i + 7)); to.close(); } }), { headers: { 'content-type': 'text/event-stream' } });
  };
  let ran = 0;
  const price = tool('price', async () => (ran++, '$24'));
  const client = wrap(fakeAnthropic(api));
  const ask = (model, stream) => client.beta.messages.toolRunner({ model, stream, messages: [{ role: 'user', content: 'q' }], tools: [{ run: price }] });
  const dir = mkdtempSync(join(tmpdir(), 'tracewright-'));
  try {
    for (const stream of [false, true]) {
      const run = () => ask('m', stream);
      assert.equal(await run(), 'It is $24. ✓', 'outside a trace');
      assert.ok('previous_message_id' in sent.at(-1), 'outside a trace nothing is changed');
      let id;
      assert.equal(await trace('a', (h) => ((id = h.id), run()), { dir }), 'It is $24. ✓');
      assert.ok(!('previous_message_id' in sent.at(-1)));
      const { spans } = loadRun(dir, id);
      assert.deepEqual(spans.map((s) => s.name), ['beta.messages.create', 'price', 'beta.messages.create']);
      assert.deepEqual([spans[0].usage, spans[1].input], [{ input: 9, output: 3 }, [{ q: 'Pro' }]]);
      const calls = sent.length;
      ran = 0;
      assert.equal(await trace('a', run, { dir, replay: id }), 'It is $24. ✓');
      assert.equal(sent.length, calls, 'a replay calls no model');
      // The model is asked again and gives new ids, but the tool must still answer from the recording.
      const { inputs } = await facts(run, { runs: [id], dir, times: 2, pass: (a) => a.includes('24') });
      assert.deepEqual([inputs[0].facts[0].follows, ran], [2, 0]);
    }
    let id;
    await assert.rejects(trace('a', (h) => ((id = h.id), ask('bad')), { dir }), /API said 400/);
    assert.match(loadRun(dir, id).spans[0].error.message, /400 no such model/);
    await assert.rejects(trace('a', (h) => ((id = h.id), ask('dies', true)), { dir }), /Overloaded/);
    assert.equal(loadRun(dir, id).spans[0].status, 'error');
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('a message thread is recorded with the whole conversation in each request', async () => {
  const sent = [];
  const client = wrap(fakeAnthropic(async (_url, { body }) => {
    sent.push(JSON.parse(body).messages.length);
    return Response.json({ content: [{ type: 'text', text: `reply ${sent.length}` }] });
  }));
  let options;
  const talk = async () => {
    const thread = client.beta.messages.thread({ model: 'm' }, { headers: { a: '1' } });
    options = thread.options;
    await thread.send('one');
    return (await thread.send('two')).text;
  };
  const dir = mkdtempSync(join(tmpdir(), 'tracewright-'));
  try {
    await talk();
    assert.deepEqual(sent.splice(0), [1, 1], 'outside a trace nothing is changed');
    let id;
    const live = await trace('a', (h) => ((id = h.id), talk()), { dir });
    assert.deepEqual([sent, options], [[1, 3], { headers: { a: '1' } }]);
    assert.equal(loadRun(dir, id).spans.length, 2);
    assert.equal(await trace('a', talk, { dir, replay: id }), live);
    assert.equal(sent.length, 2);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('a call that was retried replays as the try that worked, and later steps still line up', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tracewright-'));
  let calls = 0;
  let ran = 0;
  const model = llm('m', async (q) => {
    if (++calls < 3) throw new Error('429');
    return `${q}!`;
  });
  const look = tool('look', async () => ++ran);
  const agent = async () => {
    for (;;) {
      try {
        return [await model('q'), await look(), await look('b')];
      } catch {
        // Try again.
      }
    }
  };
  try {
    let id;
    const live = await trace('a', (h) => ((id = h.id), agent()), { dir });
    assert.deepEqual([live, calls], [['q!', 1, 2], 3]);
    let again;
    assert.deepEqual(await trace('a', (h) => ((again = h.id), agent()), { dir, replay: id }), live);
    assert.deepEqual([calls, ran], [3, 2]);
    assert.ok(loadRun(dir, again).spans.every((s) => s.replayed));
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('a tool is found in the recording although a tool loop passes it changing extras', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tracewright-'));
  let ran = 0;
  const look = tool('look', async (...args) => (ran++, args.length));
  const agent = () => look({ q: 1 }, { controller: new AbortController(), id: Math.random() });
  try {
    let id;
    assert.equal(await trace('a', (h) => ((id = h.id), agent()), { dir }), 2, 'the tool itself still gets them');
    await trace('a', agent, { dir, replay: id });
    assert.equal(ran, 1);
    await trace('a', () => look({ q: 1 }, { limit: 5 }), { dir, replay: id });
    assert.equal(ran, 2, 'an argument of your own still counts');
  } finally {
    rmSync(dir, { recursive: true });
  }
});
