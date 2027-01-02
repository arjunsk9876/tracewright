/**
 * Experiments on recorded runs: rerun an agent with some step results changed and see whether the
 * answer still passes. `blame` finds the step that broke a run; `prune` finds steps a run can lose.
 *
 * The agent is called as agent(input) and checked with pass(answer, input), where input is whatever
 * the recorded run stored in meta.input.
 */
import { trace, replayable, priceList, MODEL_CALLS } from './index.js';
import { loadRun, defaultDir } from './store.js';
import { diffRuns } from './diff.js';
import { totalTokens, costOf } from './usage.js';
import { isRepeat, useOf } from './waste.js';
import { createWatch, guardFrozen } from './real.js';

function mustLoad(dir, id) {
  const run = loadRun(dir, id);
  if (!run) throw new Error(`shorn: run not found: ${id}`);
  return run;
}

/** Thrown to end an experiment early; results so far still stand. */
export class LimitReached extends Error {}

/** A model call failed, so the experiment cannot say anything more. */
export class ModelFailed extends LimitReached {}

/** Counts reruns, live model spend and real tool runs across one experiment, and stops it at the limits. */
export function createMeter({ maxCost, maxReruns }) {
  const watch = createWatch();
  return {
    reruns: 0,
    spent: 0,
    unpriced: 0,
    running: 0,
    dearest: 0, // the most one run has cost
    /** Before every rerun. This one and those still going count as the dearest one so far, so together they stay under the limit. */
    start() {
      if (this.spent >= maxCost || this.spent + (this.running + 1) * this.dearest > maxCost) throw new LimitReached(`stopped at the $${maxCost} spending limit`);
      if (this.reruns >= maxReruns) throw new LimitReached(`stopped after ${maxReruns} reruns`);
      this.reruns++;
      this.running++;
    },
    /** After every rerun. */
    add(spans) {
      const before = this.spent;
      for (const s of spans) {
        if (s.kind !== 'llm' || s.replayed || s.overridden) continue;
        if (typeof s.cost === 'number') this.spent += s.cost;
        else if (s.status !== 'error') this.unpriced++;
      }
      this.running--;
      this.dearest = Math.max(this.dearest, this.spent - before);
    },
    watch,
    /** What every report ends with. */
    totals() {
      const { reruns, spent, unpriced } = this;
      return { reruns, spent, unpriced, ...watch.report() };
    },
  };
}

/**
 * Rerun `base` with some step results swapped (or calls moved to another model), and check the
 * answer `tries` times. Calls already made by an earlier rerun are reused, but never between tries:
 * those exist to sample a varying model again.
 */
export function rerunner(agent, base, { pass, dir, tries, freeze, label, meter }) {
  const input = base.meta?.input;
  guardFrozen(base.spans, freeze);
  // Tools answer from the recording even when the agent calls them in another order.
  const recorded = () => {
    const parents = new Set(base.spans.map((s) => s.parent));
    const seen = new Map();
    const memo = new Map();
    for (const s of base.spans) {
      if (s.kind === 'llm' || !s.inputHash) continue;
      const call = `${s.kind}|${s.name}|${s.inputHash}`;
      const nth = seen.get(call) ?? 0;
      seen.set(call, nth + 1);
      if (!parents.has(s.id) && replayable(s, s.kind, s.name)) memo.set(`${call}|${nth}`, s);
    }
    return memo;
  };
  const memos = Array.from({ length: tries }, recorded);
  const attempt = async (swap, models = {}) => {
    let id;
    for (let i = 0; i < tries; i++) {
      meter.start();
      let ok = false;
      let error = null;
      try {
        const answer = await trace(base.name, (h) => ((id = h.id), agent(input)), {
          dir, replay: base, swap, models, freeze, memo: memos[i], meta: { input, [label]: base.id },
        });
        ok = Boolean(await pass(answer, input));
      } catch (err) {
        error = err;
      }
      const { spans } = mustLoad(dir, id);
      meter.add(spans);
      meter.watch.add(spans, { id, base });
      guardFrozen(spans, freeze);
      if (!ok) return { ok: false, id, spans, error };
      // A changed result can send the agent down another path where a change never happens.
      // Passing then proves nothing about that step.
      const applied = (changes, flag) => Object.entries(changes).every(([seq, s]) =>
        spans.some((x) => x.seq === Number(seq) && x[flag] && x.kind === s.kind && x.name === s.name));
      if (!applied(swap, 'overridden') || !applied(models, 'remodeled')) return { ok: false, unreached: true, id, spans };
      if (i === tries - 1) return { ok: true, id, spans };
    }
  };
  /**
   * Run `times` times with every model call made again (or only those after step `fresh`). Changes are
   * keyed by occurrence, like "tool search #1", since a fresh run may take its steps in another order.
   * Returns the ids that passed and failed, and how many runs reached every change.
   */
  attempt.sample = async (times, { swap = {}, models = {}, slim, edit, instruct, fresh = true, untilPass = false, onRun } = {}) => {
    const out = { passed: [], failed: [], applied: 0 };
    for (let i = 0; i < times; i++) {
      meter.start();
      let id;
      let ok = false;
      let answer;
      try {
        answer = await trace(base.name, (h) => ((id = h.id), agent(input)), {
          dir, replay: base, swap, models, slim, edit, instruct, freeze, fresh, byOccurrence: true, memo: recorded(), meta: { input, [label]: base.id },
        });
        ok = Boolean(await pass(answer, input));
      } catch {
        // A crash is a failed run.
      }
      const { spans } = mustLoad(dir, id);
      meter.add(spans);
      meter.watch.add(spans, { id, base });
      guardFrozen(spans, freeze);
      // A bad key or a rate limit says nothing about how reliable the agent is.
      const error = ok ? undefined : apiError(spans);
      if (error) throw new ModelFailed(`a model call failed: ${error}`);
      out[ok ? 'passed' : 'failed'].push(id);
      const reached = byKey({ spans });
      if (Object.keys(swap).every((k) => reached.get(k)?.overridden) && Object.keys(models).every((k) => reached.get(k)?.remodeled)) out.applied++;
      onRun?.(ok, id, answer);
      if (ok && untilPass) break;
    }
    return out;
  };
  return attempt;
}

export const LIMITS = { maxCost: 1, maxReruns: 200 };

export async function blame(agent, options) {
  const { maxCost = LIMITS.maxCost, maxReruns = LIMITS.maxReruns } = options;
  const meter = options.meter ?? createMeter({ maxCost, maxReruns });
  const result = await findCulprit(agent, { ...options, meter });
  // With a shared meter the caller reports these.
  return options.meter ? result : { ...result, ...meter.watch.report() };
}

async function findCulprit(agent, { good, bad, pass, dir = defaultDir(), tries = 1, freeze = [], meter }) {
  const [a, b] = [good, bad].map((id) => mustLoad(dir, id));
  const attempt = rerunner(agent, b, { pass, dir, tries, freeze, label: 'blame', meter });

  // If the bad run passes with nothing changed, no single step can be blamed.
  try {
    if ((await attempt({})).ok) return { culprit: null, reason: 'the bad run passes when rerun, so it is flaky', tried: [] };
  } catch (err) {
    if (err instanceof LimitReached) return { culprit: null, reason: err.message, tried: [] };
    throw err;
  }

  // Only leaf steps: swapping a parent would replace everything inside it at once.
  const parents = new Set(b.spans.map((s) => s.parent));
  const suspects = diffRuns(a, b).rows.filter(
    ({ a: x, b: y, changes }) =>
      x && y && !parents.has(y.id) && changes.some((c) => c === 'output' || c === 'status') && replayable(x, y.kind, y.name),
  );

  const tried = [];
  for (const { a: x, b: y, changes } of suspects) {
    let result;
    let lucky = false;
    try {
      result = await attempt({ [y.seq]: x });
      // The swap made later model calls run again. If they can also pass without the swap, it proves nothing.
      if (result.ok && b.spans.some((s) => s.kind === 'llm' && s.seq > y.seq)) {
        lucky = (await attempt.sample(Math.max(3, tries), { fresh: y.seq, untilPass: true })).passed.length > 0;
      }
    } catch (err) {
      if (err instanceof LimitReached) return { culprit: null, reason: err.message, tried };
      throw err;
    }
    const { id } = result;
    const ok = result.ok && !lucky;
    tried.push({ seq: y.seq, kind: y.kind, name: y.name, fixes: ok, ...(lucky ? { lucky } : {}), run: id });
    if (ok) {
      // Same input, different result: the step itself varies, nothing before it is to blame.
      const sameInput = Boolean(x.inputHash) && !changes.includes('input');
      return { culprit: { seq: y.seq, kind: y.kind, name: y.name, bad: y.output ?? y.error, good: x.output, sameInput, run: id }, tried };
    }
  }
  return { culprit: null, reason: suspects.length ? 'no single step fixes it on its own' : 'no step output differs between the runs', tried };
}

/**
 * How often does the agent pass, and which step makes it fail? Every recorded input is run `times` times:
 * models are asked again, tools answer from the recording. Mixed results go to `blame`.
 */
export async function flaky(agent, {
  run, runs = [run], pass, dir = defaultDir(), times = 5, tries = 3, freeze = [],
  maxCost = LIMITS.maxCost, maxReruns = LIMITS.maxReruns, onRun,
}) {
  const meter = createMeter({ maxCost, maxReruns });
  const inputs = [];
  let stopped;
  for (const id of runs) {
    const base = mustLoad(dir, id);
    const seen = { passed: [], failed: [] };
    const result = { run: id, input: base.meta?.input, ...seen };
    inputs.push(result);
    try {
      await rerunner(agent, base, { pass, dir, tries: 1, freeze, label: 'flaky', meter }).sample(times, {
        onRun: (ok, r) => {
          seen[ok ? 'passed' : 'failed'].push(r);
          onRun?.(ok, r, result);
        },
      });
      Object.assign(result, useOf([...seen.passed, ...seen.failed].map((r) => mustLoad(dir, r))));
      if (seen.passed.length && seen.failed.length) {
        result.blame = await blame(agent, { good: seen.passed[0], bad: seen.failed[0], pass, dir, tries, freeze, meter });
      }
    } catch (err) {
      if (!(err instanceof LimitReached)) throw err;
      stopped = err.message;
      break;
    }
  }
  return { inputs, ...meter.totals(), ...(stopped ? { stopped } : {}) };
}

/** Same shape, no content: what a step would look like if it had found nothing. */
export function empty(v) {
  if (typeof v === 'string') return '';
  if (typeof v === 'number') return 0;
  if (typeof v === 'boolean') return false;
  if (Array.isArray(v)) return [];
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, empty(x)]));
  return null;
}

/** Empty some model text. JSON stays JSON, so an agent that parses the reply gets empty values, not a crash. */
function hush(text) {
  if (!/^\s*[{[]/.test(text)) return '';
  try {
    return JSON.stringify(empty(JSON.parse(text)));
  } catch {
    return '';
  }
}

/**
 * A model reply that says nothing. Ids, roles and stop reasons stay, so code that reads the reply
 * still works; text goes, and so do requests to call tools.
 */
function silent(v) {
  if (!v || typeof v !== 'object') return empty(v);
  const walk = (x, key) => {
    if (typeof x === 'string') return ['text', 'content', 'output_text', 'arguments'].includes(key) ? hush(x) : x;
    if (Array.isArray(x)) {
      return x.filter((i) => !i?.functionCall && ![...NOT_TEXT, 'tool-call'].includes(i?.type)).map((i) => walk(i));
    }
    if (!x || typeof x !== 'object') return x;
    const out = Object.fromEntries(Object.entries(x).filter(([k]) => k !== 'tool_calls').map(([k, i]) => [k, walk(i, k)]));
    if (out.stop_reason === 'tool_use') out.stop_reason = 'end_turn';
    if (out.finish_reason === 'tool_calls') out.finish_reason = 'stop';
    for (const key of ['unified', 'finishReason']) if (out[key] === 'tool-calls') out[key] = 'stop'; // Vercel AI SDK
    return out;
  };
  return walk(v);
}

const NOT_TEXT = ['tool_use', 'function_call', 'thinking', 'redacted_thinking', 'reasoning'];

/** The same for a stream: every event that opens or closes the reply stays, since clients fail without those. */
function silentChunks(chunks) {
  const dropped = new Set(); // positions of the blocks that are gone
  return chunks.flatMap((c) => {
    if (!c || typeof c !== 'object') return [empty(c)];
    const at = c.index ?? c.output_index;
    if (NOT_TEXT.includes(c.content_block?.type ?? c.item?.type)) dropped.add(at);
    if ((at !== undefined && dropped.has(at)) || /^(?:tool|reasoning)-/.test(c.type ?? '')) return [];
    return [silent(typeof c.delta === 'string' ? { ...c, delta: '' } : c)];
  });
}

const blank = (s) => {
  const nothing = s.kind === 'llm' ? silent : empty;
  return {
    kind: s.kind,
    name: s.name,
    output: nothing(s.output),
    ...(s.stream ? { stream: true, chunks: s.kind === 'llm' ? silentChunks(s.chunks ?? []) : [], ...(s.final !== undefined ? { final: nothing(s.final) } : {}) } : {}),
  };
};

/** A model call that failed in this rerun: a bad key or a rate limit says nothing about the step. */
export const apiError = (spans) => spans.find((s) => s.kind === 'llm' && s.status === 'error')?.error?.message;

/** Steps keyed so the same one can be found in another run: "tool fetch_page #2". */
/** Model and tool calls in a run. More of them after a cut means the agent worked around it. */
const workOf = (spans) => spans.filter((s) => s.kind === 'llm' || s.kind === 'tool').length;

/** Try a cut. Passing by doing more work does not count: the agent needed what was cut. */
async function tryCut(c, next) {
  const result = await c.attempt(next);
  if (!result.ok || workOf(result.spans) <= c.steps) return result;
  return { ...result, ok: false, extraSteps: true };
}

function byKey(run) {
  const seen = new Map();
  return new Map(run.spans.map((s) => {
    const name = `${s.kind} ${s.name}`;
    seen.set(name, (seen.get(name) ?? 0) + 1);
    return [`${name} #${seen.get(name)}`, s];
  }));
}

export function spend(spans, prices) {
  let tokens = 0;
  let cost = 0;
  for (const s of spans) {
    const usage = s.usage ?? s.cachedUsage;
    tokens += totalTokens(usage);
    cost += s.cost ?? costOf(prices, s.model, usage) ?? 0;
  }
  return { tokens, cost };
}

/** Split a value into pieces that can be left out, at its largest list or text. */
function pieces(v) {
  const size = (x) => JSON.stringify(x)?.length ?? 0;
  if (typeof v === 'string') {
    const parts = v.split(/(?<=\n|[.!?]\s)/);
    return parts.length > 1 ? { parts, build: (kept) => kept.join('') } : null;
  }
  if (Array.isArray(v) && v.length > 1) return { parts: v, build: (kept) => kept };
  if (v && typeof v === 'object') {
    const [key] = Object.keys(v).sort((x, y) => size(v[y]) - size(v[x]));
    const inner = key === undefined ? null : pieces(v[key]);
    if (!inner) return null;
    return {
      parts: inner.parts,
      build: (kept) => {
        const copy = Array.isArray(v) ? [...v] : { ...v };
        copy[key] = inner.build(kept);
        return copy;
      },
    };
  }
  return null;
}

/** Results smaller than this are not worth trimming. */
const TRIM_MIN_CHARS = 400;
const TRIM_MAX_RERUNS = 24;

/** Shrink one step's result by leaving out halves, then quarters, and so on, while the answer passes. */
async function trimStep(c, s) {
  const found = pieces(s.output);
  if (!found) return null;
  const { parts, build } = found;
  const kept = parts.map(() => true);
  let left = TRIM_MAX_RERUNS;
  const reduce = async (from, to) => {
    if (left-- <= 0) return;
    const before = kept.slice(from, to);
    kept.fill(false, from, to);
    const output = build(parts.filter((_, i) => kept[i]));
    const next = { ...c.swap, [s.seq]: { kind: s.kind, name: s.name, output } };
    const result = await tryCut(c, next);
    if (result.ok) {
      c.swap = next;
      c.steps = workOf(result.spans);
      c.last = result.id;
      return;
    }
    before.forEach((k, i) => (kept[from + i] = k));
    if (to - from < 2) return;
    const mid = (from + to) >> 1;
    await reduce(from, mid);
    await reduce(mid, to);
  };
  const mid = parts.length >> 1;
  await reduce(0, mid);
  await reduce(mid, parts.length);
  const size = (x) => JSON.stringify(x).length;
  const enough = build(parts.filter((_, i) => kept[i]));
  return { ratio: size(enough) / size(s.output), enough };
}

/**
 * Find what passing runs can do without:
 *   removable  steps whose result can be emptied
 *   trimmed    steps that are needed, but return more than the answer uses
 *   cheaper    model calls that still pass on one of `models` (calls made through wrap() only)
 * Every accepted change stays in place while the next is tested, so the whole report is safe *together*.
 * A step with steps inside it is tried as a whole first.
 *
 * Pass several runs (different inputs) for a result you can trust more. Names in `freeze` are never
 * executed during reruns: they return what was recorded. Stops at maxCost (USD of priced model calls)
 * or maxReruns and reports what it has; the last rerun can go slightly over.
 */
export async function prune(agent, {
  run, runs = [run], pass, dir = defaultDir(), tries = 1, freeze = [], trim = true, models = [], confirm = 3,
  maxCost = LIMITS.maxCost, maxReruns = LIMITS.maxReruns, onStep,
}) {
  const meter = createMeter({ maxCost, maxReruns });
  const cases = runs.map((id) => {
    const base = mustLoad(dir, id);
    const attempt = rerunner(agent, base, { pass, dir, tries, freeze, label: 'prune', meter });
    return { base, keys: byKey(base), swap: {}, models: {}, last: null, attempt, steps: workOf(base.spans) };
  });
  const prices = priceList();
  const removable = [];
  const needed = [];
  const untested = []; // the answer passed, but the agent took a path that skips a changed step
  const trimmed = [];
  const cheaper = [];
  const dropped = new Set(); // ids that are removed, or inside something removed, per case
  // Savings are measured, not guessed: average spend per run, as recorded or in the latest accepted rerun.
  const perRun = () => {
    const sum = { tokens: 0, cost: 0 };
    for (const c of cases) {
      const { tokens, cost } = spend(c.last ? mustLoad(dir, c.last).spans : c.base.spans, prices);
      sum.tokens += tokens / cases.length;
      sum.cost += cost / cases.length;
    }
    return sum;
  };
  const before = perRun();
  const saved = {};
  const stage = async (name, work) => {
    const start = perRun();
    try {
      await work();
    } finally {
      const end = perRun();
      saved[name] = { tokens: start.tokens - end.tokens, cost: start.cost - end.cost };
    }
  };
  const report = (extra) => {
    const ms = removable.reduce((n, s) => n + s.ms, 0);
    return { before, removable, needed, untested, trimmed, cheaper, saved: { ...saved, ms }, ...meter.totals(), inputs: cases.length, ...(confirmed ? { confirmed } : {}), ...extra };
  };

  const keys = [...new Set(cases.flatMap((c) => [...c.keys.keys()]))];
  const usesOf = (key) => cases.flatMap((c) => {
    const s = c.keys.get(key);
    return s && !dropped.has(`${c.base.id}/${s.id}`) && !freeze.includes(s.name) && replayable(s, s.kind, s.name) ? [{ c, s }] : [];
  });
  const describe = (key, { s }) => ({ key, kind: s.kind, name: s.name, seq: s.seq });

  const dropSteps = async () => {
    for (const key of keys) {
      const uses = usesOf(key);
      if (!uses.length) continue;
      const results = [];
      let last;
      for (const { c, s } of uses) {
        const next = { ...c.swap, [s.seq]: blank(s) };
        last = await tryCut(c, next);
        if (!last.ok) break;
        results.push({ c, s, next, id: last.id, steps: workOf(last.spans) });
      }
      const step = { ...describe(key, uses[0]), ...(last.extraSteps ? { extraSteps: true } : {}) };
      const error = last.ok ? undefined : apiError(last.spans);
      const verdict = last.ok ? 'not needed' : error ? 'error' : last.unreached ? 'untested' : 'needed';
      // Emptying a repeated call often fails, since the model just asks again. The repeat is still waste.
      if (!last.ok && uses.every(({ c, s }) => isRepeat(c.base.spans, s))) step.repeated = true;
      onStep?.({ ...step, verdict, error });
      if (!last.ok) {
        if (verdict === 'needed') needed.push(step);
        else untested.push({ ...step, ...(error ? { error } : {}) });
        continue;
      }
      for (const { c, s, next, id, steps } of results) {
        c.swap = next;
        c.steps = steps;
        c.last = id;
        const inside = new Set([s.id]);
        for (const x of c.base.spans) if (inside.has(x.parent)) inside.add(x.id);
        for (const x of inside) dropped.add(`${c.base.id}/${x}`);
      }
      removable.push({ ...step, ms: uses.reduce((n, { s }) => n + (s.end - s.start), 0) / uses.length });
    }
  };

  const isLeaf = ({ c, s }) => !c.base.spans.some((x) => x.parent === s.id);

  const trimSteps = async () => {
    for (const key of keys) {
      const uses = usesOf(key).filter((u) =>
        u.s.kind !== 'llm' && !u.s.stream && isLeaf(u) && JSON.stringify(u.s.output).length >= TRIM_MIN_CHARS);
      if (uses.length) onStep?.({ ...describe(key, uses[0]), verdict: 'trimming' });
      const ratios = [];
      const enough = []; // per input, the part of the result that still gave a passing answer
      for (const { c, s } of uses) {
        const found = await trimStep(c, s);
        if (!found) continue;
        ratios.push(found.ratio);
        enough.push({ input: c.base.meta?.input, output: found.enough });
      }
      // The input that needs the most decides.
      const used = Math.max(...ratios);
      if (!ratios.length || used > 0.8) continue;
      const step = { ...describe(key, uses[0]), used, enough };
      trimmed.push(step);
      onStep?.({ ...step, verdict: 'too big' });
    }
  };

  const downgradeModels = async () => {
    for (const key of keys) {
      const uses = usesOf(key).filter((u) => u.s.kind === 'llm' && MODEL_CALLS.has(u.s.name));
      if (!uses.length) continue;
      const { s: first } = uses[0];
      const priceOf = (m) => costOf(prices, m, first.usage ?? first.cachedUsage);
      const now = priceOf(first.model);
      const options = models
        .filter((m) => m !== first.model && !(now !== null && priceOf(m) !== null && priceOf(m) >= now))
        .sort((x, y) => (priceOf(x) ?? 0) - (priceOf(y) ?? 0));
      for (const model of options) {
        const results = [];
        let last;
        for (const { c, s } of uses) {
          last = await c.attempt(c.swap, { [s.seq]: { kind: s.kind, name: s.name, model } });
          if (!last.ok) break;
          results.push({ c, s, last });
        }
        const step = { ...describe(key, uses[0]), from: first.model, to: model };
        if (!last.ok) {
          // An API error (bad key, unknown model, rate limit) says nothing about quality.
          const error = apiError(last.spans);
          onStep?.({ ...step, verdict: error ? 'error' : 'needs more', error });
          continue;
        }
        for (const { c, s, last: r } of results) {
          // Keep the cheaper model's own answer for the tests that follow.
          c.swap = { ...c.swap, [s.seq]: r.spans.find((x) => x.seq === s.seq) };
          c.models[s.seq] = { kind: s.kind, name: s.name, model };
          c.last = r.id;
        }
        cheaper.push(step);
        onStep?.({ ...step, verdict: 'cheaper ok' });
        break;
      }
    }
  };

  // The search above reuses recorded replies and accepts one lucky pass. This does neither.
  let confirmed;
  const confirmAll = async () => {
    const sample = async (changed) => {
      const sum = { passed: 0, applied: 0 };
      for (const c of cases) {
        // By occurrence, not step number: see attempt.sample.
        const keyed = (changes) => Object.fromEntries([...c.keys].filter(([, s]) => changes[s.seq]).map(([key, s]) => [key, changes[s.seq]]));
        const swap = Object.fromEntries(Object.entries(c.swap).filter(([seq]) => !c.models[seq]));
        const { passed, applied } = await c.attempt.sample(confirm, changed ? { swap: keyed(swap), models: keyed(c.models) } : {});
        sum.passed += passed.length;
        sum.applied += applied;
      }
      return sum;
    };
    const runs = confirm * cases.length;
    onStep?.({ verdict: 'final check', runs });
    const result = { runs, ...(await sample(true)) };
    confirmed = result;
    // Is it the cuts, or does the original agent fail as often?
    if (result.passed < runs) result.original = (await sample(false)).passed;
  };

  try {
    for (const c of cases) {
      const first = await c.attempt({});
      if (first.ok) continue;
      const why = apiError(first.spans) ?? first.error?.message;
      return report({ reason: `run ${c.base.id} does not pass when rerun unchanged${why ? `: ${why}` : ''}` });
    }
    await stage('drop', dropSteps);
    if (trim) await stage('trim', trimSteps);
    if (models.length) await stage('models', downgradeModels);
    if (confirm > 0 && (removable.length || trimmed.length || cheaper.length)) await confirmAll();
  } catch (err) {
    if (err instanceof LimitReached) return report({ stopped: err.message });
    throw err;
  }
  return report();
}
