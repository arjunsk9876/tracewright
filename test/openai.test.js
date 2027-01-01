import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { tool, trace, wrap } from '../src/index.js';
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
