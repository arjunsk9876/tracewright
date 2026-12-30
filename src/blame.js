/**
 * Find the step that broke a run. Take a good run and a bad run of the same agent; for each step
 * whose output differs, rerun the bad run with only that step's output swapped for the good one.
 * The first swap that makes the run pass is the culprit. Unaffected steps come from the recording.
 */
import { trace, replayable } from './index.js';
import { loadRun, defaultDir } from './store.js';
import { diffRuns } from './diff.js';
import { totalTokens } from './usage.js';

/** Rerun a recorded run with some step results swapped, and check the answer `tries` times. */
function rerunner(agent, base, { pass, dir, tries, label }) {
  return async (swap) => {
    let id;
    for (let i = 0; i < tries; i++) {
      try {
        const result = await trace(base.name, (h) => ((id = h.id), agent(h)), { dir, replay: base, swap, meta: { [label]: base.id } });
        if (!(await pass(result))) return { ok: false, id };
      } catch {
        return { ok: false, id };
      }
    }
    return { ok: true, id };
  };
}

export async function blame(agent, { good, bad, pass, dir = defaultDir(), tries = 1 }) {
  const [a, b] = [good, bad].map((id) => {
    const run = loadRun(dir, id);
    if (!run) throw new Error(`tracewright: run not found: ${id}`);
    return run;
  });

  const attempt = rerunner(agent, b, { pass, dir, tries, label: 'blame' });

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

/**
 * Find steps a passing run does not need. Each step's result is emptied and the run repeated;
 * if the answer still passes, the step stays emptied, so the reported set is safe *together*.
 */
export async function prune(agent, { run, pass, dir = defaultDir(), tries = 1 }) {
  const base = loadRun(dir, run);
  if (!base) throw new Error(`tracewright: run not found: ${run}`);
  const attempt = rerunner(agent, base, { pass, dir, tries, label: 'prune' });
  const saved = { cost: 0, tokens: 0, ms: 0 };
  if (!(await attempt({})).ok) return { removable: [], saved, reason: 'the run does not pass when rerun unchanged' };

  const parents = new Set(base.spans.map((s) => s.parent));
  const swap = {};
  const removable = [];
  for (const s of base.spans) {
    if (parents.has(s.id) || !replayable(s, s.kind, s.name)) continue;
    const blank = {
      kind: s.kind,
      name: s.name,
      output: empty(s.output),
      ...(s.stream ? { stream: true, chunks: [], ...(s.final !== undefined ? { final: empty(s.final) } : {}) } : {}),
    };
    if (!(await attempt({ ...swap, [s.seq]: blank })).ok) continue;
    swap[s.seq] = blank;
    const tokens = totalTokens(s.usage ?? s.cachedUsage);
    removable.push({ seq: s.seq, kind: s.kind, name: s.name, cost: s.cost ?? null, tokens, ms: s.end - s.start });
    saved.cost += s.cost ?? 0;
    saved.tokens += tokens;
    saved.ms += s.end - s.start;
  }
  return { removable, saved };
}
