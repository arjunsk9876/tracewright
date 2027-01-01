import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { llm, prune, recordFetch, trace } from '../src/index.js';
import { unwrapped } from '../src/real.js';
import { loadRun } from '../src/store.js';

const sse = (lines) => new Response(lines.map((l) => `${l}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream', 'x-request-id': 'r1' } });
const chunk = (content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}`;

/** What an OpenAI-style API answers, by path and model. */
function api(sent) {
  return async (url, init) => {
    sent.push({ url: String(url), body: init?.body && JSON.parse(init.body) });
    const { model, stream } = sent.at(-1).body ?? {};
    if (model === 'bad') return Response.json({ error: { message: 'no such model' } }, { status: 400 });
    if (model === 'dies') return sse([chunk('It'), 'data: {"error":{"message":"overloaded"}}']);
    if (stream) return sse([chunk('It is '), chunk('$24.'), 'data: [DONE]']);
    return Response.json({ choices: [{ message: { content: 'It is $24.' } }], usage: { prompt_tokens: 9, completion_tokens: 3 } });
  };
}

async function inTemp(work) {
  const dir = mkdtempSync(join(tmpdir(), 'tracewright-'));
  try {
    await work(dir);
  } finally {
    rmSync(dir, { recursive: true });
  }
}

const post = (fetch, url, body, headers) => fetch(url, { method: 'POST', body: JSON.stringify(body), headers });
const CHAT = 'https://api.openai.com/v1/chat/completions';

test('recordFetch records a call, and a replay gives the same response without sending it', () => inTemp(async (dir) => {
  const sent = [];
  const fetch = recordFetch(api(sent));
  for (const [stream, expected] of [[false, /It is \$24/], [true, /^data: \{.*\n\ndata: \{.*\n\ndata: \[DONE\]\n\n$/]]) {
    const run = async () => {
      const response = await post(fetch, CHAT, { model: 'm', stream }, { authorization: 'Bearer sk-proj-secret' });
      return [response.status, response.headers.get('content-type'), await response.text()];
    };
    const outside = await run();
    let id;
    const live = await trace('a', (h) => ((id = h.id), run()), { dir });
    assert.match(live[2], expected);
    assert.deepEqual(live, outside);
    const calls = sent.length;
    assert.deepEqual(await trace('a', run, { dir, replay: id }), live);
    assert.equal(sent.length, calls);
    const [span, ...more] = loadRun(dir, id).spans;
    assert.deepEqual([span.kind, span.name, span.model, span.billing, more.length], ['llm', 'chat.completions.create', 'm', 'api', 0]);
    assert.ok(!JSON.stringify(span).includes('secret'), 'the key is not stored');
    if (!stream) assert.deepEqual(span.usage, { input: 9, output: 3 });
  }
}));

test('recordFetch passes API errors on, and records them', () => inTemp(async (dir) => {
  const fetch = recordFetch(api([]));
  let id;
  const refused = await trace('a', (h) => ((id = h.id), post(fetch, CHAT, { model: 'bad' })), { dir });
  assert.deepEqual([refused.status, (await refused.json()).error.message], [400, 'no such model']);
  assert.match(loadRun(dir, id).spans[0].error.message, /400 no such model/);
  const text = await trace('a', async (h) => ((id = h.id), (await post(fetch, CHAT, { model: 'dies', stream: true })).text()), { dir });
  assert.match(text, /"error":\{"message":"overloaded"\}/);
  assert.equal(loadRun(dir, id).spans[0].status, 'error');
}));

test('recordFetch leaves other requests alone, and does not record a call twice', () => inTemp(async (dir) => {
  const sent = [];
  const fetch = recordFetch(api(sent));
  const ask = llm('ask', async () => (await post(fetch, CHAT, { model: 'm' })).json());
  let id;
  await trace('a', async (h) => {
    id = h.id;
    await fetch('https://example.com/prices');
    await post(fetch, 'https://api.openai.com/v1/embeddings', { model: 'm' });
    await ask();
  }, { dir });
  assert.equal(sent.length, 3);
  assert.deepEqual(loadRun(dir, id).spans.map((s) => s.name), ['ask']);
}));

test('recordFetch uses the global fetch of that moment, and can move a call to another model', () => inTemp(async (dir) => {
  const sent = [];
  const original = globalThis.fetch;
  const fetch = recordFetch();
  globalThis.fetch = api(sent);
  try {
    const run = () => post(fetch, 'http://127.0.0.1:1/v1/responses', { model: 'big', input: 'q' });
    await trace('a', run, { dir, byOccurrence: true, models: { 'llm responses.create #1': { kind: 'llm', name: 'responses.create', model: 'small' } } });
    assert.equal(sent[0].body.model, 'small');
  } finally {
    globalThis.fetch = original;
  }
}));

const events = (list) => sse(list.map((e) => `data: ${JSON.stringify(e)}`));
const textOf = async (response, pick) => (response.headers.get('content-type').includes('event-stream')
  ? (await response.text()).trim().split('\n\n').map((e) => pick(JSON.parse(e.slice(6)))).join('') : pick(await response.json()));

/** Google and the Vercel AI Gateway: how to ask, what comes back, and where the model is. The model asks for a tool first. */
const OTHERS = {
  google: {
    name: 'models.generateContent',
    modelOf: ({ url }) => decodeURIComponent(url.match(/models\/([^:]+):/)[1]),
    ask: (fetch, model, stream, found) => post(fetch, `https://generativelanguage.googleapis.com/v1beta/models/${model}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`, {
      tools: [{ functionDeclarations: [{ name: 'look' }] }],
      contents: [{ role: 'user', parts: [{ text: 'q' }] }, ...(found ? [{ role: 'model', parts: [{ functionCall: { name: 'look', args: {} } }] }, { role: 'user', parts: [{ functionResponse: { name: 'look', response: { found } } }] }] : [])],
    }),
    reply: (text, stream) => {
      const usageMetadata = { promptTokenCount: 9, cachedContentTokenCount: 4, candidatesTokenCount: 2, thoughtsTokenCount: 1 };
      const say = (parts) => ({ candidates: [{ content: { role: 'model', parts } }], usageMetadata });
      if (!text) return stream ? events([say([{ functionCall: { name: 'look', args: {} } }])]) : Response.json(say([{ functionCall: { name: 'look', args: {} } }]));
      return stream ? events([say([{ text: text.slice(0, 4) }]), say([{ text: text.slice(4) }])]) : Response.json(say([{ text }]));
    },
    pick: (e) => e.candidates[0].content.parts.map((p) => p.text ?? '').join(''),
  },
  gateway: {
    name: 'gateway.languageModel',
    modelOf: ({ headers }) => headers.get('ai-language-model-id'),
    ask: (fetch, model, stream, found) => post(fetch, 'https://ai-gateway.vercel.sh/v4/ai/language-model', {
      tools: [{ type: 'function', name: 'look' }],
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'q' }] }, ...(found ? [{ role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c1', toolName: 'look', output: { type: 'json', value: { found } } }] }] : [])],
    }, { 'ai-language-model-id': model, 'ai-language-model-streaming': String(stream), authorization: 'Bearer secret' }),
    reply: (text, stream) => {
      const end = { finishReason: { unified: text ? 'stop' : 'tool-calls' }, usage: { inputTokens: { total: 9, noCache: 5, cacheRead: 4 }, outputTokens: { total: 3 } } };
      const call = { type: 'tool-call', toolCallId: 'c1', toolName: 'look', input: '{}' };
      if (!stream) return Response.json({ content: [text ? { type: 'text', text } : call], ...end });
      return events([...(text ? [{ type: 'text-delta', id: '1', delta: text }] : [call]), { type: 'finish', ...end }]);
    },
    pick: (e) => (e.type === 'text-delta' ? e.delta : e.content?.map((c) => c.text ?? '').join('') ?? ''),
  },
};

test('Google and the Vercel AI Gateway are recorded, replayed, moved to another model and given instructions', async () => {
  for (const [label, { name, modelOf, ask, reply, pick }] of Object.entries(OTHERS)) {
    for (const stream of [false, true]) {
      await inTemp(async (dir) => {
        const sent = [];
        const fetch = recordFetch(async (url, init) => {
          const body = JSON.parse(init.body);
          sent.push({ model: modelOf({ url: String(url), headers: new Headers(init.headers) }), body, text: init.body });
          const price = init.body.match(/\$\d+/)?.[0];
          // Takes the price from memory, unless it is told to trust the tool.
          return reply(price && `It is ${init.body.includes('TRUST') ? price : '$24'}.`, stream);
        });
        const look = async () => '$24';
        const agent = async () => {
          await textOf(await ask(fetch, 'big', stream), pick); // a stream nobody reads is not kept
          return textOf(await ask(fetch, 'big', stream, await look()), pick);
        };
        let id;
        assert.equal(await trace('a', (h) => ((id = h.id), agent()), { dir }), 'It is $24.', label);
        const { spans } = loadRun(dir, id);
        assert.deepEqual(spans.map((s) => [s.name, s.model, s.usage]), Array(2).fill([name, 'big', { input: 5, output: 3, cacheRead: 4 }]));
        assert.deepEqual(unwrapped(spans), ['look'], `${label} tool calls are understood`);
        assert.ok(!JSON.stringify(spans).includes('secret'));
        assert.ok(!('model' in sent[0].body) && !('stream' in sent[0].body), 'the body is sent as it was');
        const calls = sent.length;
        assert.equal(await trace('a', agent, { dir, replay: id }), 'It is $24.');
        assert.equal(sent.length, calls);

        await trace('a', agent, { dir, byOccurrence: true, models: { [`llm ${name} #1`]: { kind: 'llm', name, model: 'small' } } });
        assert.deepEqual(sent.slice(calls).map((s) => s.model), ['small', 'big']);

        for (const [where, times] of [['end', 2], ['system', 1]]) {
          await trace('a', agent, { dir, instruct: { text: 'TRUST', where } });
          assert.equal(sent.at(-1).text.split('TRUST').length - 1, times, `${label} ${where}`);
        }
      });
    }
  }
});

test('Google calls with ids the client made up are replayed, tuned models too', () => inTemp(async (dir) => {
  let calls = 0;
  const fetch = recordFetch(async () => (calls++, Response.json({
    candidates: [{ content: { parts: [{ text: 'ok' }] } }], usageMetadata: { promptTokenCount: 9, toolUsePromptTokenCount: 5, candidatesTokenCount: 2 },
  })));
  let n = 0;
  const agent = (q, answers = [0, 1]) => async () => {
    const ids = [`made-up-${n++}`, `made-up-${n++}`];
    await (await post(fetch, 'https://generativelanguage.googleapis.com/v1beta/tunedModels/mine:generateContent', {
      tools: [{ functionDeclarations: [{ name: 'look' }] }],
      contents: [
        { role: 'model', parts: ids.map((id) => ({ functionCall: { id, name: 'look', args: { q } } })) },
        { role: 'user', parts: answers.map((i) => ({ functionResponse: { id: ids[i], name: 'look', response: {} } })) },
      ],
    })).json();
  };
  let id;
  await trace('a', (h) => ((id = h.id), agent('x')()), { dir });
  const [s] = loadRun(dir, id).spans;
  assert.deepEqual([s.model, s.usage], ['mine', { input: 14, output: 2 }]);
  assert.equal(s.input[0].contents[0].parts[0].functionCall.id, 'made-up-0', 'the recording keeps the real id');
  await trace('a', agent('x'), { dir, replay: id });
  assert.equal(calls, 1);
  await trace('a', agent('y'), { dir, replay: id });
  assert.equal(calls, 2, 'another request is not replayed');
  await trace('a', agent('x', [1, 0]), { dir, replay: id });
  assert.equal(calls, 3, 'nor are answers that belong to other calls');
}));

test('a Google call without an id is matched with its answer by name', () => {
  const call = { kind: 'llm', input: [{ tools: [{ functionDeclarations: [{ name: 'look' }] }] }], output: { candidates: [{ content: { parts: [{ functionCall: { name: 'look', args: {} } }] } }] } };
  const answer = { kind: 'llm', input: [{ contents: [{ role: 'user', parts: [{ functionResponse: { id: 'made-up', name: 'look', response: {} } }] }] }], output: {} };
  assert.deepEqual(unwrapped([call, answer]), ['look']);
});

test('a Google stream that is not made of events goes straight through', () => inTemp(async (dir) => {
  const fetch = recordFetch(async () => Response.json([{}]));
  let id;
  await trace('a', (h) => ((id = h.id), post(fetch, 'https://generativelanguage.googleapis.com/v1beta/models/m:streamGenerateContent', {})), { dir });
  assert.equal(loadRun(dir, id).spans.length, 0);
}));

test('prune empties a streamed reply without breaking the stream', () => inTemp(async (dir) => {
  const anthropic = [
    { type: 'message_start', message: { content: [] } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't', name: 'x', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } }, { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'It is $24.' } }, { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' } }, { type: 'message_stop' },
  ];
  const fetch = recordFetch(async () => events(anthropic));
  let seen;
  const ask = async (q) => {
    const text = await (await post(fetch, 'https://api.anthropic.com/v1/messages', { model: 'm', stream: true, q })).text();
    const list = text.trim().split('\n\n').map((e) => JSON.parse(e.split('data: ')[1]));
    assert.equal(list.at(-1)?.type, 'message_stop', 'a client needs the last event');
    return list;
  };
  const agent = async () => {
    const first = await ask('first');
    if (!JSON.stringify(first).includes('$24')) seen = first;
    return JSON.stringify(await ask('second'));
  };
  let id;
  await trace('a', (h) => ((id = h.id), agent()), { dir });
  const report = await prune(agent, { runs: [id], dir, pass: (a) => a.includes('$24'), confirm: 0 });
  assert.deepEqual([report.removable.map((s) => s.key), report.needed.map((s) => s.key)], [['llm messages.create #1'], ['llm messages.create #2']]);
  assert.deepEqual(seen.map((e) => e.type), ['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop']);
  assert.equal(seen[4].delta.stop_reason, 'end_turn');
}));
