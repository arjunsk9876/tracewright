/** Finds tools that run for real while an agent is tested, although they should answer from the recording. */
import { replayable } from './index.js';

/** Names given to tool() and step() so far. */
export const wrapped = new Set();

const isObject = (v) => v !== null && typeof v === 'object';

/** Every object inside a value, itself included. */
function* objectsIn(v) {
  if (!isObject(v)) return;
  yield v;
  for (const x of Object.values(v)) yield* objectsIn(x);
}

/** The tools a model reply asked for: call id -> tool name. In every format that is recorded, streamed or not. */
function askedFor(s) {
  const calls = new Map();
  for (const x of objectsIn([s.output, s.final, s.chunks])) {
    if (x.type === 'tool_use' && x.id) calls.set(x.id, x.name);
    else if (x.type === 'function_call' && x.call_id) calls.set(x.call_id, x.name);
    else if (x.id && x.function?.name) calls.set(x.id, x.function.name);
    else if (x.type === 'tool-call' && !x.providerExecuted) calls.set(x.toolCallId, x.toolName);
    else if (x.functionCall?.name) calls.set(x.functionCall.id ?? x.functionCall.name, x.functionCall.name); // Google: often without an id
  }
  return calls;
}

/** The call ids whose results were sent to a model. */
function answeredIn(s) {
  const ids = new Set();
  for (const x of objectsIn(s.input)) {
    if (x.type === 'tool_result') ids.add(x.tool_use_id);
    else if (x.role === 'tool') ids.add(x.tool_call_id);
    else if (x.type === 'function_call_output') ids.add(x.call_id);
    else if (x.type === 'tool-result') ids.add(x.toolCallId);
    else if (x.functionResponse) ids.add(x.functionResponse.id).add(x.functionResponse.name); // the id can be one the client made up
  }
  return ids;
}

/**
 * Tools the model got an answer from, with no step recorded in between. Most likely the agent calls them without
 * tool(), and then they run for real every time. It can also be that the agent refused the call.
 */
export function unwrapped(spans) {
  const models = spans.filter((s) => s.kind === 'llm');
  const names = new Set(spans.map((s) => s.name));
  const missing = new Set();
  models.forEach((s, i) => {
    const calls = askedFor(s);
    if (!calls.size) return;
    const next = models.slice(i + 1).map((m) => ({ seq: m.seq, ids: answeredIn(m) })).find(({ ids }) => [...calls.keys()].some((id) => ids.has(id)));
    if (!next) return;
    // A model can ask for a tool that does not exist. The agent then answers with an error, and nothing ran.
    const offered = new Set((s.input?.[0]?.tools ?? []).flatMap((t) => t.functionDeclarations?.map((f) => f.name) ?? [t.name ?? t.function?.name]));
    const ran = [...calls].filter(([id, name]) => next.ids.has(id) && offered.has(name));
    const steps = spans.filter((x) => x.kind !== 'llm' && x.seq > s.seq && x.seq < next.seq && x.parent === s.parent).length;
    // As many steps as calls: they are recorded, perhaps under another name.
    if (steps >= ran.length) return;
    for (const [, name] of ran) if (!names.has(name)) missing.add(name);
  });
  return [...missing];
}

/** Stops everything when a tool that must never run is not wrapped at all. */
export function guardFrozen(spans, freeze) {
  if (!freeze.length) return;
  const loose = new Set(unwrapped(spans));
  const open = freeze.filter((name) => loose.has(name) && !wrapped.has(name));
  if (!open.length) return;
  const many = open.length > 1;
  throw new Error(`${open.join(', ')} ${many ? 'are' : 'is'} in freeze, but not wrapped with tool(), so tests would run ${many ? 'them' : 'it'} for real. Wrap ${many ? 'them' : 'it'}, and record again`);
}

/** Why a tool could not answer from the recording. */
function reasonFor(s, base) {
  const same = base.spans.filter((x) => x.kind === s.kind && x.name === s.name);
  const exact = same.filter((x) => x.inputHash && x.inputHash === s.inputHash);
  if (!same.length) return 'not in the recording';
  if (!exact.length) return 'called with something new';
  if (exact.some((x) => base.spans.some((y) => y.parent === x.id))) return 'it has steps inside it, so its own code runs again';
  if (exact.some((x) => x.status !== 'ok')) return 'it failed in the recording';
  if (!exact.some((x) => replayable(x, x.kind, x.name))) return 'its result was too big to keep, or not read to the end';
  return 'called more often than in the recording';
}

/** Collects the tools that ran for real over many reruns. */
export function createWatch() {
  const real = new Map();
  const loose = new Set();
  return {
    add(spans, { id, base }) {
      const here = new Set();
      for (const s of spans) {
        if (s.kind !== 'tool' || s.replayed || s.overridden || s.attrs?.off) continue;
        const found = real.get(s.name) ?? { name: s.name, calls: 0, runs: 0, reason: reasonFor(s, base), example: id, input: s.input };
        if (!real.has(s.name)) {
          // The recorded call it most likely stands for.
          const nth = spans.filter((x) => x.kind === 'tool' && x.name === s.name && x.seq < s.seq).length;
          const before = base.spans.filter((x) => x.kind === 'tool' && x.name === s.name);
          found.recorded = (before[nth] ?? before.at(-1))?.input;
          real.set(s.name, found);
        }
        found.calls++;
        if (!here.has(s.name)) found.runs++;
        here.add(s.name);
      }
      for (const name of unwrapped(spans)) loose.add(name);
    },
    report: () => ({
      ...(real.size ? { realTools: [...real.values()] } : {}),
      ...(loose.size ? { unwrapped: [...loose] } : {}),
    }),
  };
}
