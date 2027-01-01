import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { llm, recordFetch, trace } from '../src/index.js';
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
