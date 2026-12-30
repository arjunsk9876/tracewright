/**
 * Find the step that broke a run. Take a good run and a bad run of the same agent; for each step
 * whose output differs, rerun the bad run with only that step's output swapped for the good one.
 * The first swap that makes the run pass is the culprit. Unaffected steps come from the recording.
 */
import { trace, replayable } from './index.js';
import { loadRun, defaultDir } from './store.js';
import { diffRuns } from './diff.js';

export async function blame(agent, { good, bad, pass, dir = defaultDir(), tries = 1 }) {
  const [a, b] = [good, bad].map((id) => {
    const run = loadRun(dir, id);
    if (!run) throw new Error(`tracewright: run not found: ${id}`);
    return run;
  });

  const attempt = async (swap) => {
    for (let i = 0; i < tries; i++) {
      let id;
      try {
        const result = await trace(b.name, (h) => ((id = h.id), agent(h)), { dir, replay: b, swap, meta: { blame: b.id } });
        if (!(await pass(result))) return { ok: false, id };
      } catch {
        return { ok: false, id };
      }
      if (i === tries - 1) return { ok: true, id };
    }
  };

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
