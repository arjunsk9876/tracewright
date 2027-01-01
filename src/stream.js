/** Recording and replaying of streamed (async iterable) results. */

const FINALS = ['finalMessage', 'finalChatCompletion', 'finalResponse'];

export const isStream = (v) => v != null && typeof v[Symbol.asyncIterator] === 'function';

const partsOf = (v) => v?.candidates?.[0]?.content?.parts;

/** Text carried by one chunk: plain strings, OpenAI chat and responses, Anthropic events, Google, the Vercel AI Gateway. */
function textOf(c) {
  if (typeof c === 'string') return c;
  if (c?.type === 'content_block_delta') return c.delta?.text ?? c.delta?.partial_json ?? '';
  if (c?.type === 'response.output_text.delta') return c.delta ?? '';
  if (c?.type === 'text-delta') return c.delta ?? '';
  if (partsOf(c)) return partsOf(c).map((p) => (p.thought ? '' : p.text ?? '')).join('');
  const delta = c?.choices?.[0]?.delta;
  if (!delta) return '';
  return (delta.content ?? '') + (delta.tool_calls ?? []).map((t) => t.function?.arguments ?? '').join('');
}

/** Accumulate chunks, text and usage. Stops keeping chunks past `max` serialized chars. */
export function createCollector(max, plain) {
  const chunks = [];
  let size = 0;
  let text = '';
  let usage = null;
  return {
    add(chunk) {
      // Copy now: the consumer is free to mutate the chunk.
      const copy = plain(chunk, max);
      size += JSON.stringify(copy).length;
      if (size <= max) chunks.push(copy);
      text += textOf(chunk);
      // Anthropic splits usage over message_start and message_delta; merge the pieces.
      const u = chunk?.usage ?? chunk?.usageMetadata ?? chunk?.message?.usage ?? chunk?.response?.usage;
      if (u) usage = { ...usage, ...Object.fromEntries(Object.entries(u).filter(([, v]) => v != null)) };
    },
    result: () => ({
      output: { text },
      usage,
      chunks: size > max ? { __truncated: true, length: size } : chunks,
    }),
  };
}

/**
 * Observe a stream without changing how the caller uses it: other properties and
 * methods (abort, on, ...) still reach the original object.
 */
export function wrapStream(stream, { context, chunk, done, fail }) {
  const finalName = FINALS.find((n) => typeof stream[n] === 'function');

  const iterate = () => {
    const it = context(() => stream[Symbol.asyncIterator]());
    let closed = false;
    const close = async (partial) => {
      if (closed) return;
      closed = true;
      let final;
      if (!partial && finalName) final = await stream[finalName]().catch(() => undefined);
      done(final, partial);
    };
    return {
      async next(value) {
        let step;
        try {
          step = await context(() => it.next(value));
        } catch (err) {
          closed = true;
          fail(err);
          throw err;
        }
        if (step.done) await close(false);
        else chunk(step.value);
        return step;
      },
      async return(value) {
        await close(true);
        return it.return ? context(() => it.return(value)) : { done: true, value };
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  };

  return new Proxy(stream, {
    get(target, prop) {
      if (prop === Symbol.asyncIterator) return iterate;
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      if (prop !== finalName) return value.bind(target);
      return async (...args) => {
        try {
          const final = await context(() => value.apply(target, args));
          done(final);
          return final;
        } catch (err) {
          fail(err);
          throw err;
        }
      };
    },
  });
}

/** Stand-in for a recorded stream: yields the recorded chunks again. */
export function replayStream(prior) {
  const out = {
    controller: new AbortController(), // SDK helpers look at its signal
    async *[Symbol.asyncIterator]() {
      yield* structuredClone(prior.chunks ?? []);
    },
  };
  if (prior.final !== undefined) {
    for (const name of FINALS) out[name] = async () => structuredClone(prior.final);
  }
  return out;
}

const textIn = (message) => (message?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('');

/**
 * Anthropic's messages.stream() returns its stream right away, but whether to call the API or serve a
 * recording is decided asynchronously. This stands in until then. `ready` resolves to the real
 * (recorded) stream or to a replayed one.
 */
export function pendingStream(ready) {
  ready.catch(() => {}); // reported by whichever method the caller uses
  const attached = [];
  let final = null;
  const finalMessage = () => (final ??= (async () => {
    const stream = await ready;
    await Promise.all(attached);
    return stream.finalMessage();
  })());
  const out = {
    finalMessage,
    finalText: async () => textIn(await finalMessage()),
    done: async () => void (await finalMessage()),
    abort: () => void ready.then((s) => s.abort?.(), () => {}),
    on(event, listener) {
      attached.push(ready.then(async (stream) => {
        if (typeof stream.on === 'function') return void stream.on(event, listener);
        // A recording has no live events; give the common ones once, with the whole result.
        const message = await stream.finalMessage();
        if (event === 'text') listener(textIn(message), textIn(message));
        else if (event === 'message' || event === 'finalMessage') listener(message);
        else if (event === 'finalText') listener(textIn(message));
        else if (event === 'end') listener();
      }, (err) => void (event === 'error' && listener(err))));
      return out;
    },
    async *[Symbol.asyncIterator]() {
      yield* await ready;
    },
  };
  return out;
}
