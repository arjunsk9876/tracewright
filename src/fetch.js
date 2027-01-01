import { AsyncLocalStorage } from 'node:async_hooks';
import { isStream } from './stream.js';

/** An API error, which the SDK must still get as the response it was. */
class Refused extends Error {}

const same = { read: ({ body }) => body, write: (body) => ({ body }) };

/**
 * The requests that are recorded, by how their path ends. The first three names are the ones wrap() gives the same calls.
 * `named` and `last` say how its streams are written: with a line for the type of each event, and with a closing line.
 * Some APIs keep the model and whether to stream outside the body: `read` adds those to it, and `write` takes them out again.
 */
const APIS = [
  { path: /\/messages$/, name: 'messages.create', named: true, ...same },
  { path: /\/chat\/completions$/, name: 'chat.completions.create', last: '[DONE]', ...same },
  { path: /\/responses$/, name: 'responses.create', named: true, ...same },
  { // Google's Gemini API. Its stream is only one of events with alt=sse.
    path: /\/models\/[^/]+:(?:generateContent|streamGenerateContent)$/,
    name: 'models.generateContent',
    applies: (url) => !url.pathname.endsWith(':streamGenerateContent') || url.searchParams.get('alt') === 'sse',
    read: ({ body, url }) => ({
      model: decodeURIComponent(url.pathname.match(/([^/]+):\w+$/)[1]), stream: url.pathname.endsWith(':streamGenerateContent'), ...body,
    }),
    write: ({ model, stream, ...body }, { url }) => {
      const to = new URL(url);
      to.pathname = to.pathname.replace(/[^/]+(:\w+)$/, (_, call) => encodeURIComponent(model) + call);
      return { body, url: to };
    },
  },
  { // The Vercel AI Gateway
    path: /\/language-model$/,
    name: 'gateway.languageModel',
    applies: (_url, headers) => headers.has('ai-language-model-id'),
    read: ({ body, headers }) => ({ model: headers.get('ai-language-model-id'), stream: headers.get('ai-language-model-streaming') === 'true', ...body }),
    write: ({ model, stream, ...body }, { headers }) => {
      const to = new Headers(headers);
      to.set('ai-language-model-id', model);
      return { body, headers: to };
    },
  },
];
export const FETCH_CALLS = APIS.map(({ name }) => name);

/** The events of a server-sent event stream. An error event ends it with a throw, so the step is recorded as failed. */
async function* eventsOf(body) {
  const decoder = new TextDecoder();
  let rest = '';
  for await (const bytes of body) {
    rest += decoder.decode(bytes, { stream: true });
    const parts = rest.split(/\r?\n\r?\n/);
    rest = parts.pop();
    for (const part of parts) {
      const data = part.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
      if (!data || data === '[DONE]') continue;
      const event = JSON.parse(data);
      if (event.type === 'error' || event.error) throw Object.assign(new Error(event.error?.message ?? event.message ?? 'the stream failed'), { event });
      yield event;
    }
  }
}

/** Events as a response body again. */
function bodyOf(events, { named, last }) {
  const iterator = events[Symbol.asyncIterator]();
  const encoder = new TextEncoder();
  const write = (to, event) => to.enqueue(encoder.encode(`${named && event.type ? `event: ${event.type}\n` : ''}data: ${JSON.stringify(event)}\n\n`));
  // The reader may pull from outside the trace, so keep the one that is active now.
  const next = AsyncLocalStorage.bind(() => iterator.next());
  return new ReadableStream({
    async pull(to) {
      try {
        const { done, value } = await next();
        if (!done) return write(to, value);
        if (last) to.enqueue(encoder.encode(`data: ${last}\n\n`));
        to.close();
      } catch (err) {
        if (!err.event) return to.error(err);
        write(to, err.event);
        to.close();
      }
    },
    cancel: async () => void (await iterator.return?.()),
  });
}

/**
 * A fetch that records calls to the APIs above. `record(body, send, { name, url, headers })` records one call: send(body)
 * does it, and returns the message or its stream of events. Where skip() is true, calls go straight through.
 */
export const recordingFetch = (fetch, record, skip = () => false) => async (url, init) => {
  const address = new URL(typeof url === 'string' || url instanceof URL ? url : url.url);
  const api = APIS.find(({ path }) => path.test(address.pathname));
  if (!api || typeof init?.body !== 'string' || skip()) return fetch(url, init);
  const sent = new Headers(init.headers);
  if (api.applies && !api.applies(address, sent)) return fetch(url, init);
  let headers = { 'content-type': 'application/json' };
  const send = async (request) => {
    const { body, ...changed } = api.write(request, { url: address, headers: sent });
    const response = await fetch(changed.url ?? url, { ...init, ...(changed.headers ? { headers: changed.headers } : {}), body: JSON.stringify(body) });
    if (!response.ok) {
      const text = await response.clone().text();
      let message;
      try {
        message = JSON.parse(text).error?.message;
      } catch {
        // Not JSON: the status has to do.
      }
      throw Object.assign(new Refused(`${response.status} ${message ?? response.statusText}`), { response });
    }
    headers = Object.fromEntries(['content-type', 'request-id', 'x-request-id'].flatMap((name) => (response.headers.has(name) ? [[name, response.headers.get(name)]] : [])));
    return request.stream ? eventsOf(response.body) : response.json();
  };
  try {
    const result = await record(api.read({ body: JSON.parse(init.body), url: address, headers: sent }), send, { name: api.name, url: address, headers: sent });
    if (!isStream(result)) return new Response(JSON.stringify(result), { headers });
    return new Response(bodyOf(result, api), { headers: { ...headers, 'content-type': 'text/event-stream' } });
  } catch (err) {
    if (err instanceof Refused) return err.response;
    throw err;
  }
};
