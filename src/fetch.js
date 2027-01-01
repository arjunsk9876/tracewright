import { AsyncLocalStorage } from 'node:async_hooks';
import { isStream } from './stream.js';

/** An API error, which the SDK must still get as the response it was. */
class Refused extends Error {}

// The requests that are recorded, by how their path ends. The names are the ones wrap() gives the same calls.
const CALLS = [['/messages', 'messages.create'], ['/chat/completions', 'chat.completions.create'], ['/responses', 'responses.create']];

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

/** Events as a response body again. OpenAI's chat format ends with a line of its own. */
function bodyOf(events, chat) {
  const iterator = events[Symbol.asyncIterator]();
  const encoder = new TextEncoder();
  const write = (to, event) => to.enqueue(encoder.encode(`${event.type ? `event: ${event.type}\n` : ''}data: ${JSON.stringify(event)}\n\n`));
  // The reader may pull from outside the trace, so keep the one that is active now.
  const next = AsyncLocalStorage.bind(() => iterator.next());
  return new ReadableStream({
    async pull(to) {
      try {
        const { done, value } = await next();
        if (!done) return write(to, value);
        if (chat) to.enqueue(encoder.encode('data: [DONE]\n\n'));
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
 * A fetch that records calls to the Anthropic and OpenAI APIs, and to others with the same paths.
 * `record(body, send, { name, url, headers })` records one call: send(body) does it, and returns the message or its
 * stream of events. When record is not wanted for a call, `skip()` says so.
 */
export const recordingFetch = (fetch, record, skip = () => false) => async (url, init) => {
  const address = new URL(typeof url === 'string' || url instanceof URL ? url : url.url);
  const name = CALLS.find(([ending]) => address.pathname.endsWith(ending))?.[1];
  if (!name || typeof init?.body !== 'string' || skip()) return fetch(url, init);
  let headers = { 'content-type': 'application/json' };
  const send = async (body) => {
    const response = await fetch(url, { ...init, body: JSON.stringify(body) });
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
    return body.stream ? eventsOf(response.body) : response.json();
  };
  try {
    const result = await record(JSON.parse(init.body), send, { name, url: address, headers: new Headers(init.headers) });
    if (!isStream(result)) return new Response(JSON.stringify(result), { headers });
    return new Response(bodyOf(result, name.startsWith('chat.')), { headers: { ...headers, 'content-type': 'text/event-stream' } });
  } catch (err) {
    if (err instanceof Refused) return err.response;
    throw err;
  }
};
