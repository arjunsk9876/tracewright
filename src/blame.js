/**
 * Experiments on recorded runs: rerun an agent with some step results changed and see whether the
 * answer still passes. `blame` finds the step that broke a run; `prune` finds steps a run can lose.
 *
 * The agent is called as agent(input) and checked with pass(answer, input), where input is whatever
 * the recorded run stored in meta.input.
 */
import { trace, replayable, priceList } from './index.js';
import { loadRun, defaultDir } from './store.js';
import { diffRuns } from './diff.js';
import { totalTokens, costOf } from './usage.js';

function mustLoad(dir, id) {
  const run = loadRun(dir, id);
  if (!run) throw new Error(`tracewright: run not found: ${id}`);
  return run;
}

/** Rerun `base` with some step results swapped, and check the answer `tries` times. */
function rerunner(agent, base, { pass, dir, tries, freeze, label }) {
  const input = base.meta?.input;
  const counter = { reruns: 0 };
  const attempt = async (swap) => {
    let id;
    for (let i = 0; i < tries; i++) {
      counter.reruns++;
      try {
        const answer = await trace(base.name, (h) => ((id = h.id), agent(input)), {
          dir, replay: base, swap, freeze, meta: { input, [label]: base.id },
        });
        if (!(await pass(answer, input))) return { ok: false, id };
      } catch {
        return { ok: false, id };
      }
      // A changed result can send the agent down another path where a swap never happens.
      // Passing then proves nothing about that step.
      const spans = mustLoad(dir, id).spans;
      const applied = Object.entries(swap).every(([seq, s]) =>
        spans.some((x) => x.seq === Number(seq) && x.overridden && x.kind === s.kind && x.name === s.name));
      if (!applied) return { ok: false, unreached: true, id };
    }
    return { ok: true, id };
  };
  return { attempt, counter };
}

export async function blame(agent, { good, bad, pass, dir = defaultDir(), tries = 1, freeze = [] }) {
  const [a, b] = [good, bad].map((id) => mustLoad(dir, id));
  const { attempt } = rerunner(agent, b, { pass, dir, tries, freeze, label: 'blame' });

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
    const { ok, id } = await attempt({ [y.seq]: x });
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

/**
 * Find steps that passing runs do not need. Each step's result is emptied and the runs repeated; if
 * every run still passes, the step stays emptied, so the reported set is safe *together*.
 * A step with steps inside it is tried as a whole first.
 *
 * Pass several runs (different inputs) for a result you can trust more. Names in `freeze` are never
 * executed during reruns: they return what was recorded.
 */
export async function prune(agent, { run, runs = [run], pass, dir = defaultDir(), tries = 1, freeze = [], onStep }) {
  const cases = runs.map((id) => {
    const base = mustLoad(dir, id);
    return { base, keys: byKey(base), swap: {}, last: null, ...rerunner(agent, base, { pass, dir, tries, freeze, label: 'prune' }) };
  });
  const saved = { cost: 0, tokens: 0, ms: 0 };
  const reruns = () => cases.reduce((n, c) => n + c.counter.reruns, 0);
  for (const c of cases) {
    const baseline = await c.attempt({});
    if (!baseline.ok) return { removable: [], needed: [], untested: [], saved, reruns: reruns(), reason: `run ${c.base.id} does not pass when rerun unchanged` };
  }

  const removable = [];
  const needed = [];
  const untested = []; // the answer passed, but the agent took a path that skips a changed step
  const dropped = new Set(); // ids inside an already removed parent, per case
  const keys = [...new Set(cases.flatMap((c) => [...c.keys.keys()]))];
  for (const key of keys) {
    const uses = cases.flatMap((c) => {
      const s = c.keys.get(key);
      return s && !dropped.has(`${c.base.id}/${s.id}`) && !freeze.includes(s.name) && replayable(s, s.kind, s.name) ? [{ c, s }] : [];
    });
    if (!uses.length) continue;

    const results = [];
    let ok = true;
    let unreached = false;
    for (const { c, s } of uses) {
      const next = { ...c.swap, [s.seq]: blank(s) };
      const attempt = await c.attempt(next);
      results.push({ c, s, next, id: attempt.id });
      ok = attempt.ok;
      unreached = Boolean(attempt.unreached);
      if (!ok) break;
    }
    const step = { key, kind: uses[0].s.kind, name: uses[0].s.name, seq: uses[0].s.seq };
    onStep?.({ ...step, verdict: ok ? 'not needed' : unreached ? 'untested' : 'needed' });
    if (!ok) {
      (unreached ? untested : needed).push(step);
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

  // Savings are measured, not guessed: compare each recorded run with its final pruned rerun.
  const prices = priceList();
  for (const c of cases) {
    if (!c.last) continue;
    const before = spend(c.base.spans, prices);
    const after = spend(mustLoad(dir, c.last).spans, prices);
    saved.tokens += (before.tokens - after.tokens) / cases.length;
    saved.cost += (before.cost - after.cost) / cases.length;
  }
  saved.ms = removable.reduce((n, s) => n + s.ms, 0);
  return { removable, needed, untested, saved, reruns: reruns(), inputs: cases.length };
}
