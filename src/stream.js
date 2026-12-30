/** Recording and replaying of streamed (async iterable) results. */

const FINALS = ['finalMessage', 'finalChatCompletion', 'finalResponse'];

export const isStream = (v) => v != null && typeof v[Symbol.asyncIterator] === 'function';

/** Text carried by one chunk: plain strings, OpenAI chat and responses, Anthropic events. */
function textOf(c) {
  if (typeof c === 'string') return c;
  if (c?.type === 'content_block_delta') return c.delta?.text ?? c.delta?.partial_json ?? '';
  if (c?.type === 'response.output_text.delta') return c.delta ?? '';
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
      const u = chunk?.usage ?? chunk?.message?.usage ?? chunk?.response?.usage;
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
    async *[Symbol.asyncIterator]() {
      yield* structuredClone(prior.chunks ?? []);
    },
  };
  if (prior.final !== undefined) {
    for (const name of FINALS) out[name] = async () => structuredClone(prior.final);
  }
  return out;
}
