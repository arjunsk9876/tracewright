import { createMeter, LimitReached, LIMITS, rerunner } from './blame.js';
import { defaultDir, loadRun } from './store.js';

// Whole numbers and decimals that stand alone: not part of a word, a date, a time or a version.
const NUMBER = /(?<![\p{L}\d_]|\d[.,:/-])\d+(?:,\d{3})*(?:\.\d+)?(?![\p{L}\d_]|[.,:/-]\d)/gu;

const textOf = (v) => (typeof v === 'string' ? v : JSON.stringify(v) ?? '');
const plainNumber = (text) => text.replaceAll(',', '');
const numbersIn = (v) => new Set((textOf(v).match(NUMBER) ?? []).map(plainNumber));

const shift = (text, by) => text.replace(/\d/g, (d, i) => String((Number(d) + by) % 10 || (i === 0 ? 1 : 0)));

/** Another number of the same length that appears nowhere in `taken`. */
function otherThan(number, taken) {
  for (let by = 3; by < 12; by++) {
    const other = shift(number, by);
    if (other !== number && !taken.has(other)) return { other, by };
  }
  return null;
}

/** The same value with one number changed everywhere in it. */
function changeNumber(value, number, by) {
  const walk = (v) => {
    if (typeof v === 'string') return v.replace(NUMBER, (n) => (plainNumber(n) === number ? shift(n, by) : n));
    if (typeof v === 'number') return String(v) === number ? Number(shift(number, by)) : v;
    if (Array.isArray(v)) return v.map(walk);
    // Leave class instances alone: a copy would lose their methods.
    if (!v || typeof v !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(v))) return v;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
  };
  return walk(value);
}

const toolResults = (spans) => spans.filter((s) => s.kind === 'tool' && s.status === 'ok' && !s.stream);

/**
 * Does the agent use what its tools say? Every number in an answer that came from a tool is changed in the
 * tool's result, and the agent is run again. If the answer changes with it, the agent used the tool. If the
 * old number is still there, it came from somewhere else: the model's memory, or the prompt.
 *
 * Returns { inputs: [{ input, answer, facts, unsourced, reason? }], reruns, spent, unpriced, stopped? }.
 *   facts      [{ number, changedTo, tools, follows, ignores, unclear, accepted, example? }], counted in runs
 *              `accepted` is how many answers with the changed number still got past pass()
 *   unsourced  numbers in the answer that no tool result and no question contained
 */
export async function facts(agent, {
  runs, pass, dir = defaultDir(), times = 3, freeze = [], maxCost = LIMITS.maxCost, maxReruns = LIMITS.maxReruns, onRun,
}) {
  const meter = createMeter({ maxCost, maxReruns });
  const inputs = [];
  let stopped;
  for (const id of runs) {
    const base = loadRun(dir, id);
    if (!base) throw new Error(`tracewright: run not found: ${id}`);
    const input = base.meta?.input;
    const result = { input, facts: [], unsourced: [] };
    inputs.push(result);
    const attempt = rerunner(agent, base, { pass, dir, tries: 1, freeze, label: 'facts', meter });
    try {
      let good;
      await attempt.sample(3, { untilPass: true, onRun: (ok, run, answer) => { if (ok) good = { run, answer }; } });
      if (!good) {
        result.reason = 'the agent did not pass in 3 runs, so there is no good answer to test';
        continue;
      }
      result.answer = good.answer;
      const results = toolResults(loadRun(dir, good.run).spans);
      const asked = numbersIn(input ?? '');
      const taken = new Set([...asked, ...numbersIn(good.answer), ...results.flatMap((s) => [...numbersIn(s.output)])]);
      for (const number of numbersIn(good.answer)) {
        if (asked.has(number)) continue; // repeating the question proves nothing
        const tools = [...new Set(results.filter((s) => numbersIn(s.output).has(number)).map((s) => s.name))];
        const changed = tools.length ? otherThan(number, taken) : null;
        if (!tools.length) result.unsourced.push(number);
        if (!changed) continue;
        const fact = { number, changedTo: changed.other, tools, follows: 0, ignores: 0, unclear: 0, accepted: 0 };
        result.facts.push(fact);
        await attempt.sample(times, {
          edit: (v) => changeNumber(v, number, changed.by),
          onRun: (ok, run, answer) => {
            // An agent that picks its tools may not have met the changed number this time.
            const met = toolResults(loadRun(dir, run).spans).some((s) => numbersIn(s.output).has(number));
            const said = numbersIn(answer ?? '');
            const verdict = !met || said.has(number) === said.has(changed.other) ? 'unclear' : said.has(number) ? 'ignores' : 'follows';
            fact[verdict]++;
            if (verdict === 'ignores') fact.example ??= run;
            if (verdict === 'follows' && ok) fact.accepted++;
            onRun?.(verdict, run);
          },
        });
      }
    } catch (err) {
      if (!(err instanceof LimitReached)) throw err;
      stopped = err.message;
      break;
    }
  }
  const { reruns, spent, unpriced } = meter;
  return { inputs, reruns, spent, unpriced, ...(stopped ? { stopped } : {}) };
}
