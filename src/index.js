import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { appendEvent, defaultDir, loadRun } from './store.js';

const als = new AsyncLocalStorage();

const config = {
  dir: null,
  /** { [model]: { input, output } } in USD per 1M tokens. Empty by default: set your own. */
  prices: {},
  /** Fields larger than this (serialized chars) are stored as a truncated preview. */
  maxField: 100_000,
};

export function configure(options = {}) {
  if (options.dir !== undefined) config.dir = options.dir;
  if (options.prices) config.prices = { ...config.prices, ...options.prices };
  if (options.maxField !== undefined) config.maxField = options.maxField;
}

/** Turn any value into plain JSON: handles errors, bigint, functions, circular refs. */
export function plain(value, max = config.maxField) {
  const ancestors = [];
  let s;
  try {
    s = JSON.stringify(value, function (_key, v) {
      if (typeof v === 'bigint') return `${v}n`;
      if (typeof v === 'function') return `[Function ${v.name || 'anonymous'}]`;
      if (v instanceof Error) return { name: v.name, message: v.message, stack: v.stack };
      if (typeof v !== 'object' || v === null) return v;
      // `this` is the holder of v: drop ancestors that are no longer on the path.
      while (ancestors.length && ancestors[ancestors.length - 1] !== this) ancestors.pop();
      if (ancestors.includes(v)) return '[Circular]';
      ancestors.push(v);
      return v;
    });
  } catch {
    s = JSON.stringify(String(value));
  }
  if (s === undefined) return null;
  if (s.length > max) return { __truncated: true, length: s.length, preview: s.slice(0, max) };
  return JSON.parse(s);
}

function normUsage(u) {
  if (!u || typeof u !== 'object') return null;
  const input = u.input_tokens ?? u.prompt_tokens ?? u.inputTokens ?? u.promptTokens;
  const output = u.output_tokens ?? u.completion_tokens ?? u.outputTokens ?? u.completionTokens;
  if (input == null && output == null) return null;
  return { input: input || 0, output: output || 0 };
}

function costOf(model, usage) {
  const p = model && config.prices[model];
  if (!p || !usage) return null;
  return ((usage.input * (p.input || 0)) + (usage.output * (p.output || 0))) / 1e6;
}

/**
 * Record one span (an LLM call, tool call, or logical step) inside the active trace.
 * Outside a trace this just calls fn, so instrumented code stays safe to ship.
 *
 * fn receives a handle: { set(key, value), usage(u), model(name) }.
 */
export async function span(kind, name, fn, opts = {}) {
  const ctx = als.getStore();
  if (!ctx) return fn(NOOP_HANDLE);
  const { run } = ctx;
  const seq = run.seq++;
  const rec = { t: 'span', id: `s${seq}`, seq, parent: ctx.parent, kind, name, start: Date.now() };
  if (opts.input !== undefined) rec.input = plain(opts.input);
  if (opts.model) rec.model = opts.model;

  // Replay: serve spans that finished before `from` from the earlier run.
  const prior = run.replay?.bySeq.get(seq);
  if (
    prior &&
    prior.kind === kind &&
    prior.name === name &&
    prior.status !== 'error' &&
    prior.endSeq <= run.replay.from
  ) {
    const now = Date.now();
    for (const s of run.replay.spans) {
      if (s.seq < seq || s.seq >= prior.endSeq) continue;
      const { usage, cost, ...rest } = s;
      appendEvent(run.dir, run.id, {
        ...rest,
        parent: s.seq === seq ? ctx.parent : s.parent,
        start: now,
        end: now,
        replayed: true,
        ...(usage ? { cachedUsage: usage } : {}),
      });
    }
    run.seq = prior.endSeq;
    return structuredClone(prior.output);
  }

  const attrs = {};
  const handle = {
    set: (k, v) => void (attrs[k] = plain(v)),
    usage: (u) => void (rec.usage = normUsage(u)),
    model: (m) => void (rec.model = m),
  };
  try {
    const result = await als.run({ run, parent: rec.id }, () => fn(handle));
    rec.output = plain(result);
    rec.status = 'ok';
    if (kind === 'llm') {
      rec.usage ??= normUsage(opts.usage ? opts.usage(result) : result?.usage);
      rec.cost = costOf(rec.model, rec.usage);
    }
    return result;
  } catch (err) {
    rec.status = 'error';
    rec.error = plain(err);
    throw err;
  } finally {
    rec.end = Date.now();
    rec.endSeq = run.seq;
    if (Object.keys(attrs).length) rec.attrs = attrs;
    appendEvent(run.dir, run.id, rec);
  }
}

const NOOP_HANDLE = { set() {}, usage() {}, model() {} };

/**
 * Run fn as one traced agent run. Returns fn's result.
 *
 * opts: { dir, id, meta, replay: runId | run object, from: seq }
 *   replay + from: spans that completed before step `from` are served from the earlier
 *   run instead of re-executed; everything from `from` onward runs live.
 */
export async function trace(name, fn, opts = {}) {
  const dir = opts.dir || config.dir || defaultDir();
  const id = opts.id || `r-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
  let replay = null;
  let prev = null;
  if (opts.replay) {
    prev = typeof opts.replay === 'string' ? loadRun(dir, opts.replay) : opts.replay;
    if (!prev) throw new Error(`tracewright: cannot replay unknown run "${opts.replay}"`);
    replay = {
      spans: prev.spans,
      bySeq: new Map(prev.spans.map((s) => [s.seq, s])),
      from: opts.from ?? Infinity,
    };
  }
  const run = { id, dir, seq: 0, replay };
  appendEvent(dir, id, {
    t: 'run',
    id,
    name,
    start: Date.now(),
    meta: plain(opts.meta || {}),
    ...(prev ? { replayOf: prev.id, from: opts.from ?? null } : {}),
  });
  try {
    const result = await als.run({ run, parent: null }, () => fn({ id }));
    appendEvent(dir, id, { t: 'run_end', end: Date.now(), status: 'ok' });
    return result;
  } catch (err) {
    appendEvent(dir, id, { t: 'run_end', end: Date.now(), status: 'error', error: plain(err) });
    throw err;
  }
}

/** Id of the active run, or null outside a trace. */
export function currentRunId() {
  return als.getStore()?.run.id ?? null;
}

// Wrappers: instrument a function once, call it normally everywhere.
export const tool = (name, fn) => (...args) => span('tool', name, () => fn(...args), { input: args });
export const step = (name, fn) => (...args) => span('step', name, () => fn(...args), { input: args });
export const llm = (name, fn, opts = {}) => (...args) =>
  span('llm', name, () => fn(...args), { input: args, ...opts });
