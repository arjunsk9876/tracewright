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

function mustLoad(dir, id) {
  const run = loadRun(dir, id);
  if (!run) throw new Error(`tracewright: run not found: ${id}`);
  return run;
}

/** Thrown to end an experiment early; results so far still stand. */
class LimitReached extends Error {}

/** Counts reruns and live model spend across one experiment, and stops it at the limits. */
function createMeter({ maxCost, maxReruns }) {
  return {
    reruns: 0,
    spent: 0,
    unpriced: 0,
    check() {
      if (this.spent >= maxCost) throw new LimitReached(`stopped at the $${maxCost} spending limit`);
      if (this.reruns >= maxReruns) throw new LimitReached(`stopped after ${maxReruns} reruns`);
    },
    add(spans) {
      for (const s of spans) {
        if (s.kind !== 'llm' || s.replayed || s.overridden) continue;
        if (typeof s.cost === 'number') this.spent += s.cost;
        else this.unpriced++;
      }
    },
  };
}

/**
 * Rerun `base` with some step results swapped (or calls moved to another model), and check the
 * answer `tries` times. Calls already made by an earlier rerun are reused, but never between tries:
 * those exist to sample a varying model again.
 */
function rerunner(agent, base, { pass, dir, tries, freeze, label, meter }) {
  const input = base.meta?.input;
  const memos = Array.from({ length: tries }, () => new Map());
  return async (swap, models = {}) => {
    let id;
    for (let i = 0; i < tries; i++) {
      meter.check();
      meter.reruns++;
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
      if (!ok) return { ok: false, id, spans, error };
      // A changed result can send the agent down another path where a change never happens.
      // Passing then proves nothing about that step.
      const applied = (changes, flag) => Object.entries(changes).every(([seq, s]) =>
        spans.some((x) => x.seq === Number(seq) && x[flag] && x.kind === s.kind && x.name === s.name));
      if (!applied(swap, 'overridden') || !applied(models, 'remodeled')) return { ok: false, unreached: true, id, spans };
      if (i === tries - 1) return { ok: true, id, spans };
    }
  };
}

const LIMITS = { maxCost: 1, maxReruns: 200 };

export async function blame(agent, { good, bad, pass, dir = defaultDir(), tries = 1, freeze = [], maxCost = LIMITS.maxCost, maxReruns = LIMITS.maxReruns }) {
  const [a, b] = [good, bad].map((id) => mustLoad(dir, id));
  const meter = createMeter({ maxCost, maxReruns });
  const attempt = rerunner(agent, b, { pass, dir, tries, freeze, label: 'blame', meter });

  // If the bad run passes with nothing changed, no single step can be blamed.
  if ((await attempt({})).ok) return { culprit: null, reason: 'the bad run passes when rerun, so it is flaky', tried: [] };

  // Only leaf steps: swapping a parent would replace everything inside it at once.
  const parents = new Set(b.spans.map((s) => s.parent));
  const suspects = diffRuns(a, b).rows.filter(
    ({ a: x, b: y, changes }) =>
      x && y && !parents.has(y.id) && changes.some((c) => c === 'output' || c === 'status') && replayable(x, y.kind, y.name),
  );

  const tried = [];
  for (const { a: x, b: y } of suspects) {
    let result;
    try {
      result = await attempt({ [y.seq]: x });
    } catch (err) {
      if (err instanceof LimitReached) return { culprit: null, reason: err.message, tried };
      throw err;
    }
    const { ok, id } = result;
    tried.push({ seq: y.seq, kind: y.kind, name: y.name, fixes: ok, run: id });
    if (ok) return { culprit: { seq: y.seq, kind: y.kind, name: y.name, bad: y.output ?? y.error, good: x.output, run: id }, tried };
  }
  return { culprit: null, reason: suspects.length ? 'no single step fixes it on its own' : 'no step output differs between the runs', tried };
}

/** Same shape, no content: what a step would look like if it had found nothing. */
function empty(v) {
  if (typeof v === 'string') return '';
  if (typeof v === 'number') return 0;
  if (typeof v === 'boolean') return false;
  if (Array.isArray(v)) return [];
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, empty(x)]));
  return null;
}

const blank = (s) => ({
  kind: s.kind,
  name: s.name,
  output: empty(s.output),
  ...(s.stream ? { stream: true, chunks: [], ...(s.final !== undefined ? { final: empty(s.final) } : {}) } : {}),
});

/** Steps keyed so the same one can be found in another run: "tool fetch_page #2". */
function byKey(run) {
  const seen = new Map();
  return new Map(run.spans.map((s) => {
    const name = `${s.kind} ${s.name}`;
    seen.set(name, (seen.get(name) ?? 0) + 1);
    return [`${name} #${seen.get(name)}`, s];
  }));
}

function spend(spans, prices) {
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
    const result = await c.attempt(next);
    if (result.ok) {
      c.swap = next;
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
  return size(build(parts.filter((_, i) => kept[i]))) / size(s.output);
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
  run, runs = [run], pass, dir = defaultDir(), tries = 1, freeze = [], trim = true, models = [],
  maxCost = LIMITS.maxCost, maxReruns = LIMITS.maxReruns, onStep,
}) {
  const meter = createMeter({ maxCost, maxReruns });
  const cases = runs.map((id) => {
    const base = mustLoad(dir, id);
    const attempt = rerunner(agent, base, { pass, dir, tries, freeze, label: 'prune', meter });
    return { base, keys: byKey(base), swap: {}, last: null, attempt };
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
    const { reruns, spent, unpriced } = meter;
    return { before, removable, needed, untested, trimmed, cheaper, saved: { ...saved, ms }, reruns, spent, unpriced, inputs: cases.length, ...extra };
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
        last = await c.attempt(next);
        if (!last.ok) break;
        results.push({ c, s, next, id: last.id });
      }
      const step = describe(key, uses[0]);
      onStep?.({ ...step, verdict: last.ok ? 'not needed' : last.unreached ? 'untested' : 'needed' });
      if (!last.ok) {
        (last.unreached ? untested : needed).push(step);
        continue;
      }
      for (const { c, s, next, id } of results) {
        c.swap = next;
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
      const ratios = [];
      for (const { c, s } of uses) {
        const ratio = await trimStep(c, s);
        if (ratio !== null) ratios.push(ratio);
      }
      // The input that needs the most decides.
      const used = Math.max(...ratios);
      if (!ratios.length || used > 0.8) continue;
      const step = { ...describe(key, uses[0]), used };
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
          const failed = last.spans.find((x) => x.remodeled && x.status === 'error');
          onStep?.({ ...step, verdict: failed ? 'error' : 'needs more', error: failed?.error?.message });
          continue;
        }
        for (const { c, s, last: r } of results) {
          // Keep the cheaper model's own answer for the tests that follow.
          c.swap = { ...c.swap, [s.seq]: r.spans.find((x) => x.seq === s.seq) };
          c.last = r.id;
        }
        cheaper.push(step);
        onStep?.({ ...step, verdict: 'cheaper ok' });
        break;
      }
    }
  };

  try {
    for (const c of cases) {
      if (!(await c.attempt({})).ok) return report({ reason: `run ${c.base.id} does not pass when rerun unchanged` });
    }
    await stage('drop', dropSteps);
    if (trim) await stage('trim', trimSteps);
    if (models.length) await stage('models', downgradeModels);
  } catch (err) {
    if (err instanceof LimitReached) return report({ stopped: err.message });
    throw err;
  }
  return report();
}
