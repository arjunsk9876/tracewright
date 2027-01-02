import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import { appendEvent, defaultDir, loadRun } from './store.js';
import { createCollector, wrapStream, replayStream, pendingStream, isStream } from './stream.js';
import { normUsage, costOf } from './usage.js';
import { readSettings } from './plans.js';
import { billingOf } from './billing.js';
import { readRules, shorten } from './slim.js';
import { FETCH_CALLS, recordingFetch } from './fetch.js';
import { wrapped } from './real.js';

export { blame, flaky, prune } from './blame.js';
export { check } from './check.js';
export { slim } from './slim.js';
export { facts } from './facts.js';
export { prove } from './prove.js';
export { learned } from './learn.js';

const als = new AsyncLocalStorage();

const config = {
  dir: null,
  /**
   * { [model]: { input, output, cacheRead?, cacheWrite? } } in USD per 1M tokens.
   * Cache prices fall back to the input price. Empty by default: set your own.
   */
  prices: {},
  /** Fields larger than this (serialized chars) are stored as a truncated preview. */
  maxField: 100_000,
  slim: null,
};

export function configure(options = {}) {
  if (options.dir !== undefined) config.dir = options.dir;
  if (options.prices) config.prices = { ...config.prices, ...options.prices };
  if (options.maxField !== undefined) config.maxField = options.maxField;
}

/**
 * Shorten tool results, or switch tools off, from now on, inside and outside traces, by the rules `shorn slim` saved.
 * Takes the file's path or URL, or the rules themselves. null turns it off.
 */
export function useSlim(rules) {
  config.slim = rules === null ? null : readRules(rules);
}

/** Serialize any value to a JSON string: handles errors, bigint, functions, circular refs. */
function serialize(value) {
  const ancestors = [];
  try {
    return JSON.stringify(value, function (_key, v) {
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
    return JSON.stringify(String(value));
  }
}

function fromJson(s, max) {
  if (s === undefined) return null;
  if (s.length > max) return { __truncated: true, length: s.length, preview: s.slice(0, max) };
  return JSON.parse(s);
}

/** Turn any value into plain JSON, truncating oversized values to a preview. */
export function plain(value, max = config.maxField) {
  return fromJson(serialize(value), max);
}

/** Hash of the full serialized value, so changes past the truncation point are still seen. */
const hashOf = (json) => createHash('sha256').update(json ?? '').digest('hex').slice(0, 16);

/** A recorded span can stand in for a live call only if it holds the complete result. */
export function replayable(prior, kind, name) {
  if (!prior || prior.kind !== kind || prior.name !== name) return false;
  if (prior.status !== 'ok' || prior.partial) return false;
  if (prior.attrs?.off && kind === 'tool') return false; // switched off by slim: not what the tool really returns
  if (prior.output?.__truncated) return false;
  if (prior.stream && (prior.chunks?.__truncated || prior.final?.__truncated)) return false;
  return true;
}

function sameInput(prior, hash, input) {
  if (prior.inputHash) return prior.inputHash === hash;
  // Runs recorded before input hashes existed.
  return JSON.stringify(prior.input ?? null) === JSON.stringify(input ?? null);
}

/** Spans nested under `root`, in start order. */
function descendants(spans, root) {
  const ids = new Set([root.id]);
  return spans.filter((s) => {
    if (!ids.has(s.parent)) return false;
    ids.add(s.id);
    return true;
  });
}

/** A model call that failed and was sent again unchanged counts as one step: the try that worked. */
function afterRetries(run, prior) {
  if (prior?.kind !== 'llm' || prior.status !== 'error' || !prior.inputHash) return prior;
  for (let at = prior.seq + 1; ; at++) {
    const next = run.replay.bySeq.get(at);
    if (next?.kind !== 'llm' || next.name !== prior.name || next.parent !== prior.parent || next.inputHash !== prior.inputHash) return prior;
    if (next.status === 'error') continue;
    // Skip the numbers of the failed tries, so later steps still line up.
    run.seq = at + 1;
    return next;
  }
}

/** Copy a recorded span (and its children) into the current run without executing it. */
function serveRecorded(run, prior, rec) {
  const now = Date.now();
  const ids = new Map();
  const copy = (s, id, seq, parent) => {
    const { usage, cost, cachedUsage, replayMiss, ...rest } = s;
    const used = usage ?? cachedUsage;
    appendEvent(run.dir, run.id, {
      ...rest,
      id,
      seq,
      parent,
      start: now,
      end: now,
      endSeq: run.seq,
      replayed: true,
      ...(used ? { cachedUsage: used } : {}),
    });
  };
  const children = descendants(run.replay.spans, prior);
  const assigned = children.map(() => run.seq++);
  ids.set(prior.id, rec.id);
  children.forEach((s, i) => ids.set(s.id, `s${assigned[i]}`));
  copy(prior, rec.id, rec.seq, rec.parent);
  children.forEach((s, i) => copy(s, ids.get(s.id), assigned[i], ids.get(s.parent)));
  if (prior.stream) return replayStream(prior);
  return structuredClone(prior.output);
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
  run.parents.add(ctx.parent);
  const seq = run.seq++;
  const rec = { t: 'span', id: `s${seq}`, seq, parent: ctx.parent, kind, name, start: Date.now() };
  let inputHash;
  if (opts.input !== undefined) {
    const json = serialize(opts.input);
    inputHash = hashOf(opts.same ? serialize(opts.same) : json);
    rec.input = fromJson(json, config.maxField);
    rec.inputHash = inputHash;
  }
  if (opts.model) rec.model = opts.model;
  if (opts.billing) rec.billing = opts.billing;

  const prior = afterRetries(run, run.replay?.bySeq.get(seq));
  // Changes are placed by step number, or as "the 2nd call to search" when the path can vary.
  const type = `${kind} ${name}`;
  const nthOfType = (run.typeCounts.get(type) ?? 0) + 1;
  run.typeCounts.set(type, nthOfType);
  const at = run.byOccurrence ? `${type} #${nthOfType}` : seq;

  // Swap: serve this step's result from another run's recording (used by blame).
  // Only if it is still the same step: a changed result can send the agent down another path.
  if (run.swap[at]?.kind === kind && run.swap[at].name === name) {
    const from = run.swap[at];
    if (prior?.kind === kind && prior.name === name) run.seq += descendants(run.replay.spans, prior).length;
    const { output, stream, chunks, final } = from;
    const usage = from.usage ?? from.cachedUsage;
    appendEvent(run.dir, run.id, {
      ...rec, ...(from.model ? { model: from.model } : {}), output, status: 'ok', end: rec.start, endSeq: run.seq, overridden: true,
      ...(stream ? { stream, chunks, final } : {}), ...(usage ? { cachedUsage: usage } : {}),
    });
    return stream ? replayStream(from) : structuredClone(output);
  }

  // Frozen: never executed, whatever its input. Answers from the recording, matched by occurrence.
  if (run.freeze.has(name)) {
    const nth = run.frozen.get(name) ?? 0;
    run.frozen.set(name, nth + 1);
    const recorded = run.replay?.spans.filter((s) => s.kind === kind && s.name === name)[nth];
    const output = recorded?.output ?? null;
    const usage = recorded?.usage ?? recorded?.cachedUsage;
    appendEvent(run.dir, run.id, {
      ...rec, output, status: 'ok', end: rec.start, endSeq: run.seq, replayed: true, ...(usage ? { cachedUsage: usage } : {}),
    });
    return recorded?.stream ? replayStream(recorded) : structuredClone(output);
  }

  // Override: the caller supplies this step's result; nothing runs.
  if (Object.hasOwn(run.override, seq)) {
    // Skip the numbers its children used, so later steps still line up.
    if (prior) run.seq += descendants(run.replay.spans, prior).length;
    const value = run.override[seq];
    appendEvent(run.dir, run.id, { ...rec, output: plain(value), status: 'ok', end: rec.start, endSeq: run.seq, overridden: true });
    return structuredClone(value);
  }

  // Remodel: make this one call with another model (used by prune).
  const other = run.models[at];
  if (other?.kind === kind && other.name === name && opts.withModel) {
    fn = opts.withModel(other.model);
    rec.model = other.model;
    rec.remodeled = true;
  }

  // Replay: serve spans that finished before `from` from the earlier run.
  // When a result has been changed, a cached parent would hide the change from everything inside it,
  // and a span with no recorded input cannot be checked for staleness. Run both live.
  const unsafe = run.whatIf && prior && (!prior.inputHash || run.replay.spans.some((s) => s.parent === prior.id));
  if (prior && !unsafe && !rec.remodeled && !(kind === 'llm' && seq > run.freshAfter) && prior.endSeq <= run.replay.from) {
    if (!replayable(prior, kind, name)) rec.replayMiss = 'no complete recording';
    else if (run.replay.matchInput && !sameInput(prior, inputHash, rec.input)) rec.replayMiss = 'input changed';
    else return serveRecorded(run, prior, rec);
  }

  // Memo: an earlier rerun already made this exact call, so do not pay for it again.
  let memoKey = null;
  if (run.memo && inputHash && !rec.remodeled) {
    const call = `${kind}|${name}|${inputHash}`;
    const nth = run.memoSeen.get(call) ?? 0;
    run.memoSeen.set(call, nth + 1);
    memoKey = `${call}|${nth}`;
    const hit = run.memo.get(memoKey);
    if (hit) {
      const { usage, cost, ...rest } = hit;
      appendEvent(run.dir, run.id, {
        ...rest, id: rec.id, seq, parent: rec.parent, start: rec.start, end: rec.start, endSeq: run.seq, replayed: true,
        ...(usage ? { cachedUsage: usage } : {}),
      });
      return hit.stream ? replayStream(hit) : structuredClone(hit.output);
    }
  }

  // Written up front so the viewer can show the step while it is still running.
  appendEvent(run.dir, run.id, { ...rec, t: 'span_start' });

  const attrs = {};
  const handle = {
    set: (k, v) => void (attrs[k] = plain(v)),
    usage: (u) => void (rec.usage = normUsage(u)),
    model: (m) => void (rec.model = m),
  };
  const inside = { run, parent: rec.id, kind };

  const finish = (status) => {
    rec.status = status;
    rec.end = Date.now();
    rec.endSeq = run.seq;
    if (kind === 'llm') rec.cost = costOf({ ...run.prices, ...config.prices }, rec.model, rec.usage);
    if (Object.keys(attrs).length) rec.attrs = attrs;
    // Only leaf steps: a parent stands for everything that ran inside it.
    if (memoKey && !run.parents.has(rec.id) && replayable(rec, kind, name)) run.memo.set(memoKey, { ...rec });
    // The input is already on disk in span_start.
    const { input, ...done } = rec;
    appendEvent(run.dir, run.id, done);
  };
  const fail = (err) => {
    rec.error = plain(err);
    finish('error');
  };
  const usageFrom = (result, fallback) => {
    if (kind === 'llm') rec.usage ??= normUsage(opts.usage ? opts.usage(result) : result?.usage ?? result?.usageMetadata) ?? fallback;
  };

  try {
    const result = await als.run(inside, () => fn(handle));
    if (isStream(result)) {
      rec.stream = true;
      const collector = createCollector(config.maxField, plain);
      const done = (final, partial = false) => {
        run.open.delete(flush);
        const out = collector.result();
        rec.output = plain(final ?? out.output);
        rec.chunks = out.chunks;
        if (final !== undefined) rec.final = plain(final);
        rec.partial = partial;
        usageFrom(final, normUsage(out.usage));
        finish('ok');
      };
      const flush = () => done(undefined, true);
      run.open.add(flush);
      return wrapStream(result, {
        context: (f) => als.run(inside, f),
        chunk: collector.add,
        done,
        fail: (err) => {
          run.open.delete(flush);
          rec.output = plain(collector.result().output);
          fail(err);
        },
      });
    }
    rec.output = plain(result);
    usageFrom(result, null);
    finish('ok');
    return result;
  } catch (err) {
    fail(err);
    throw err;
  }
}

const NOOP_HANDLE = { set() {}, usage() {}, model() {} };

/**
 * Run fn as one traced agent run. Returns fn's result.
 *
 * opts: { dir, id, meta, replay: runId | run object, from: seq, match: 'input' | 'position',
 *         override: { [seq]: value } }
 *   replay + from: spans that completed before step `from` are served from the earlier
 *   run instead of re-executed; everything from `from` onward runs live. A span whose
 *   input changed also runs live, unless match is 'position'.
 */
export async function trace(name, fn, opts = {}) {
  const dir = opts.dir || config.dir || defaultDir();
  const id = opts.id || `r-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
  let replay = null;
  let prev = null;
  if (opts.replay) {
    prev = typeof opts.replay === 'string' ? loadRun(dir, opts.replay) : opts.replay;
    if (!prev) throw new Error(`shorn: cannot replay unknown run "${opts.replay}"`);
    replay = {
      spans: prev.spans,
      bySeq: new Map(prev.spans.map((s) => [s.seq, s])),
      from: opts.from ?? Infinity,
      matchInput: opts.match !== 'position',
    };
  }
  const run = {
    id,
    dir,
    seq: 0,
    replay,
    override: opts.override || {},
    whatIf: Boolean(opts.override || opts.swap),
    open: new Set(),
    parents: new Set(),
    prices: readSettings().prices,
    // Used by blame and prune.
    swap: opts.swap || {},
    models: opts.models || {},
    freeze: new Set(opts.freeze),
    slim: opts.slim, // instead of the useSlim() rules
    edit: opts.edit, // changes every tool result on its way to the agent (used by facts)
    instruct: opts.instruct, // { text, where: 'end' | 'system' }, added to every model call made through wrap() (used by facts)
    frozen: new Map(),
    memo: opts.memo || null,
    // Ask models again after this step number, even when the input is unchanged. `true` means all of them.
    freshAfter: opts.fresh === true ? -1 : opts.fresh ?? Infinity,
    byOccurrence: Boolean(opts.byOccurrence),
    typeCounts: new Map(),
    memoSeen: new Map(),
  };
  appendEvent(dir, id, {
    t: 'run',
    id,
    name,
    start: Date.now(),
    pid: process.pid,
    meta: plain(opts.meta || {}),
    ...(prev ? { replayOf: prev.id, from: opts.from ?? null } : {}),
  });
  // Streams nobody finished reading are recorded as partial.
  const flushOpen = () => run.open.forEach((flush) => flush());
  try {
    const result = await als.run({ run, parent: null }, () => fn({ id }));
    flushOpen();
    appendEvent(dir, id, { t: 'run_end', end: Date.now(), status: 'ok' });
    return result;
  } catch (err) {
    flushOpen();
    appendEvent(dir, id, { t: 'run_end', end: Date.now(), status: 'error', error: plain(err) });
    throw err;
  }
}

// Client methods that make a model call.
const CREATE_CALLS = [
  'messages.create', 'messages.parse', 'beta.messages.create', 'beta.messages.parse',
  'chat.completions.create', 'chat.completions.parse', 'responses.create', 'responses.parse',
];
const STREAM_CALLS = new Set(['messages.stream', 'beta.messages.stream']);
export const MODEL_CALLS = new Set([...CREATE_CALLS, ...STREAM_CALLS, ...FETCH_CALLS]);
// OpenAI helpers that call create() on the client themselves, so each of those calls is recorded instead.
const HELPERS = new Set(['chat.completions.stream', 'chat.completions.runTools', 'responses.stream']);
const NAMESPACES = new Set(['messages', 'beta', 'beta.messages', 'chat', 'chat.completions', 'responses']);

/** Records one model request that is made with fetch. */
/**
 * Google often sends tool calls without an id. Clients then make one up, another one every time, so for telling whether
 * two requests are the same the ids are numbered in order.
 */
function withNumberedCalls(request) {
  const ids = [];
  const numbered = (call) => {
    if (!call?.id) return call;
    if (!ids.includes(call.id)) ids.push(call.id);
    return { ...call, id: ids.indexOf(call.id) };
  };
  return { ...request, contents: request.contents.map((c) => ({ ...c, parts: c.parts?.map((part) => ({
    ...part,
    ...(part.functionCall ? { functionCall: numbered(part.functionCall) } : {}),
    ...(part.functionResponse ? { functionResponse: numbered(part.functionResponse) } : {}),
  })) })) };
}

function recordRequest(name, request, send, billing) {
  const { instruct } = als.getStore().run;
  if (instruct) request = withInstruction(name, request, instruct);
  return span('llm', name, () => send(request), {
    input: [request], model: request.model, billing, withModel: (model) => () => send({ ...request, model }),
    ...(name === 'models.generateContent' && Array.isArray(request.contents) ? { same: [withNumberedCalls(request)] } : {}),
  });
}

// Outside a trace nothing is recorded, and a call inside a recorded model call is already part of that one.
const notRecorded = () => !als.getStore() || als.getStore().kind === 'llm';

/** An Anthropic client whose requests are recorded as they are sent, for SDK helpers that send several by themselves. */
const recordingClient = (client, billing) => client.withOptions({
  fetch: recordingFetch(client.fetch ?? globalThis.fetch, (request, send) => recordRequest('beta.messages.create', request, send, billing), notRecorded),
});

/**
 * A fetch that records every model call made with it, for libraries that wrap() does not know:
 *   const openai = createOpenAI({ fetch: recordFetch() });
 * Knows the paths of Anthropic's messages and of OpenAI's chat completions and responses, which many others use too,
 * and those of Google's Gemini API and the Vercel AI Gateway.
 */
export const recordFetch = (fetch = (...args) => globalThis.fetch(...args)) => recordingFetch(fetch, (request, send, { name, url, headers }) =>
  recordRequest(name, request, send, billingOf({ baseURL: url.href, apiKey: headers.get('x-api-key') ?? headers.get('authorization')?.replace(/^Bearer /i, '') })), notRecorded);

/**
 * Trace every model call made through an Anthropic or OpenAI style client:
 *   const client = wrap(new Anthropic());
 * The client is not modified, and outside a trace calls go straight through.
 */
export function wrap(client, path = '', billing = billingOf(client)) {
  return new Proxy(client, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof prop !== 'string') return value;
      const full = path ? `${path}.${prop}` : prop;
      if (typeof value === 'function') {
        if (full === 'withOptions') return (...args) => wrap(value.apply(target, args));
        if (HELPERS.has(full) && target._client) {
          return (...args) => {
            if (!als.getStore()) return value.apply(target, args);
            const inside = wrap(target._client, '', billing);
            return value.apply(new Proxy(target, { get: (t, key) => (key === '_client' ? inside : Reflect.get(t, key, t)) }), args);
          };
        }
        if ((full === 'beta.messages.toolRunner' || full === 'beta.messages.thread') && typeof target._client?.withOptions === 'function') {
          return (body, options) => {
            if (!als.getStore()) return value.call(target, body, options);
            const messages = recordingClient(target._client, billing).beta.messages;
            // Message threads keep the conversation on the server. A recording needs all of it in each request.
            const whole = target._client._supportsMessageThreads ? { ...body, thread: false } : body;
            if (prop === 'toolRunner') return messages.toolRunner(whole, options);
            if (typeof messages._toolRunnerThread !== 'function') return value.call(target, body, options);
            const { thread } = messages._toolRunnerThread(whole);
            if (options) thread.update({}, options);
            return thread;
          };
        }
        // Bound to the real object: SDK helpers call each other and must not go through the proxy.
        if (!MODEL_CALLS.has(full)) return value.bind(target);
        return (...args) => {
          // Untraced, keep the SDK's own return type (it has extras like withResponse()).
          const run = als.getStore()?.run;
          if (!run) return value.apply(target, args);
          if (run.instruct) args = [withInstruction(full, args[0], run.instruct), ...args.slice(1)];
          // Only the request body is recorded: per-request options can carry credentials.
          const result = span('llm', full, () => value.apply(target, args), {
            input: [args[0]],
            model: args[0]?.model,
            billing,
            withModel: (model) => () => value.apply(target, [{ ...args[0], model }, ...args.slice(1)]),
          });
          return STREAM_CALLS.has(full) ? pendingStream(result) : result;
        };
      }
      return value && typeof value === 'object' && NAMESPACES.has(full) ? wrap(value, full, billing) : value;
    },
  });
}

/**
 * The same request with one more instruction for the model, in the system prompt or at the end of its messages.
 * At the end means after every user message and tool result, not only the last: each call then repeats the earlier
 * ones unchanged, which Claude requires when thinking is sent back.
 */
function withInstruction(path, body, { text, where }) {
  if (!body || typeof body !== 'object') return body;
  const plus = (old) => (old ? `${old}\n\n${text}` : text);
  if (path === 'models.generateContent') {
    const add = (content) => ({ ...content, parts: [...(content?.parts ?? []), { text }] });
    return where === 'end'
      ? { ...body, contents: (body.contents ?? []).map((c) => (c.role === 'model' ? c : add(c))) }
      : { ...body, systemInstruction: add(body.systemInstruction) };
  }
  if (path === 'gateway.languageModel') return { ...body, prompt: promptWith(body.prompt ?? [], text, where, plus) };
  const responses = path.startsWith('responses.');
  const list = responses ? 'input' : 'messages';
  if (where === 'end') {
    if (typeof body[list] === 'string') return { ...body, [list]: plus(body[list]) };
    const add = (m) => {
      if (m?.type === 'function_call_output') return typeof m.output === 'string' ? { ...m, output: plus(m.output) } : m;
      if (m?.role !== 'user' && m?.role !== 'tool') return m;
      if (typeof m.content === 'string') return { ...m, content: plus(m.content) };
      const block = { type: responses ? 'input_text' : 'text', text };
      return Array.isArray(m.content) ? { ...m, content: [...m.content, block] } : m;
    };
    return Array.isArray(body[list]) ? { ...body, [list]: body[list].map(add) } : body;
  }
  if (responses) return { ...body, instructions: plus(body.instructions) };
  if (!path.startsWith('chat.')) {
    return { ...body, system: Array.isArray(body.system) ? [...body.system, { type: 'text', text }] : plus(body.system) };
  }
  const messages = body.messages ?? [];
  // With any system messages of its own: some models only accept those at the start.
  const first = messages.findIndex((m) => m.role !== 'system' && m.role !== 'developer');
  const own = first === -1 ? messages.length : first;
  const last = messages[own - 1];
  return { ...body, messages: typeof last?.content === 'string'
    ? messages.with(own - 1, { ...last, content: plus(last.content) })
    : [...messages.slice(0, own), { role: 'system', content: text }, ...messages.slice(own)] };
}

/** The same for the messages of the Vercel AI Gateway, where a tool's answer can only hold its result. */
function promptWith(prompt, text, where, plus) {
  if (where === 'system') {
    const at = prompt.findLastIndex((m) => m.role === 'system');
    return at === -1 ? [{ role: 'system', content: text }, ...prompt] : prompt.with(at, { ...prompt[at], content: plus(prompt[at].content) });
  }
  const added = (output) => {
    if (output?.type === 'text') return { ...output, value: plus(output.value) };
    if (output?.type === 'json') return { type: 'text', value: plus(JSON.stringify(output.value)) };
    return output?.type === 'content' ? { ...output, value: [...output.value, { type: 'text', text }] } : output;
  };
  return prompt.map((m) => {
    if (m.role === 'user') return { ...m, content: [...m.content, { type: 'text', text }] };
    if (m.role !== 'tool') return m;
    return { ...m, content: m.content.map((part, i) => (i === m.content.length - 1 && part.type === 'tool-result' ? { ...part, output: added(part.output) } : part)) };
  });
}

/** Every price you have set, on disk or through configure(). */
export const priceList = () => ({ ...readSettings().prices, ...config.prices });

/** Id of the active run, or null outside a trace. */
export function currentRunId() {
  return als.getStore()?.run.id ?? null;
}

/**
 * A tool's own arguments. The SDKs' tool loops also pass the runner, or the call that asked for the tool. Those hold
 * ids that are new every time, so with them a rerun would never find the recorded result, and run the tool for real.
 */
const ownArgs = (args) => args.filter((a, i) => i === 0 || !(a?.controller instanceof AbortController || a?.toolUseBlock || a?.toolCall || a?.toolCallId));

// Wrappers: instrument a function once, call it normally everywhere.
export const tool = (name, fn) => {
  wrapped.add(name);
  return async (...args) => {
    const run = als.getStore()?.run;
    const rule = (run?.slim ?? config.slim)?.tools[name];
    const off = rule?.off === true;
    let result = await span('tool', name, (s) => (off ? (s.set('off', true), rule.returns) : fn(...args)), { input: ownArgs(args) });
    if (off) return structuredClone(rule.returns);
    // After recording: the trace keeps the full result, so it can be replayed with other rules.
    if (run?.edit && !isStream(result)) result = run.edit(result);
    return rule?.keep && !isStream(result) ? shorten(result, ownArgs(args), rule.keep) : result;
  };
};
export const step = (name, fn) => {
  wrapped.add(name);
  return (...args) => span('step', name, () => fn(...args), { input: args });
};
export const llm = (name, fn, opts = {}) => (...args) =>
  span('llm', name, () => fn(...args), { input: args, ...opts });
