import { readFileSync } from 'node:fs';
import { createMeter, empty, LIMITS, LimitReached, rerunner, spend } from './blame.js';
import { defaultDir, loadRun } from './store.js';
import { priceList } from './index.js';

/** Anything smaller than this (as JSON) is left as it is. */
const MIN_CHARS = 200;
/**
 * How many lines or items to keep, tried from the smallest up. Fewer than 30 can pass on your inputs, but
 * on a long page it hardly saves more, and it loses the line that another question needs far more often.
 */
const LEVELS = [30, 100];

const sizeOf = (v) => JSON.stringify(v)?.length ?? 0;

/** Lowercase words without a plural s, so "plans" finds "plan". */
const wordsOf = (text) => new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map((w) => (w.length > 3 ? w.replace(/s$/, '') : w)));

function textsIn(v) {
  if (typeof v === 'string') return [v];
  return v && typeof v === 'object' ? Object.values(v).flatMap(textsIn) : [];
}

/** The `keep` parts that best match the words asked for, in their original order. Null if none match. */
function best(parts, texts, asked, keep, neighbours) {
  const found = texts.map(wordsOf);
  const weight = new Map([...asked].map((w) => {
    const n = found.filter((f) => f.has(w)).length;
    return [w, n ? Math.log(1 + parts.length / n) : 0]; // rare words say more
  }));
  const own = found.map((f) => [...asked].reduce((sum, w) => sum + (f.has(w) ? weight.get(w) : 0), 0));
  if (!own.some(Boolean)) return null;
  // In running text, the lines around a match belong to it.
  const score = neighbours ? own.map((s, i) => s + 0.5 * Math.max(own[i - 1] ?? 0, own[i + 1] ?? 0)) : own;
  const chosen = new Set(score.map((s, i) => [s, i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]).slice(0, keep).map(([, i]) => i));
  return parts.filter((_, i) => chosen.has(i));
}

/**
 * Shorten a tool result to the lines and list items that best match what the tool was asked for.
 * The shape stays the same. Where nothing matches, nothing is cut: there is no telling what matters.
 */
export function shorten(value, args, keep) {
  const asked = wordsOf(textsIn(args).join(' '));
  const walk = (v) => {
    if (!v || sizeOf(v) < MIN_CHARS) return v;
    if (typeof v === 'string') {
      if (/^\s*[{[]/.test(v)) {
        let data;
        try {
          data = JSON.parse(v);
        } catch {
          // Not JSON after all.
        }
        if (data) {
          const short = walk(data);
          return sizeOf(short) < sizeOf(data) ? JSON.stringify(short) : v;
        }
      }
      const parts = v.split(/(?<=\n|[.!?]\s)/);
      return parts.length > keep ? best(parts, parts, asked, keep, true)?.join('') ?? v : v;
    }
    if (Array.isArray(v)) {
      const items = v.length > keep ? best(v, v.map((x) => textsIn(x).join(' ')), asked, keep, false) ?? v : v;
      return items.map(walk);
    }
    // Leave class instances alone: a copy would lose their methods.
    if (![Object.prototype, null].includes(Object.getPrototypeOf(v))) return v;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
  };
  return walk(value);
}

const validRule = (r) => (r?.off === true ? Object.hasOwn(r, 'returns') : Number.isInteger(r?.keep) && r.keep > 0);

/**
 * Rules are { tools: { [name]: rule } }, as saved by `tracewright slim`. A rule is { keep: 30 }, or
 * { off: true, returns: '' } for a tool that no longer runs and returns that value instead.
 */
export function readRules(source) {
  const rules = typeof source === 'string' || source instanceof URL ? JSON.parse(readFileSync(source, 'utf8')) : source;
  const tools = rules?.tools;
  if (!tools || typeof tools !== 'object' || !Object.values(tools).every(validRule)) {
    throw new Error('tracewright: slim rules must look like { "tools": { "search": { "keep": 30 }, "news": { "off": true, "returns": "" } } }');
  }
  return rules;
}

/**
 * Find how short each tool's results can be while the agent still passes. With `off`, first try without the tool
 * at all. Tools answer from the recordings; models are asked again every time.
 *
 * While searching, each input has to pass once, or twice in a row after one miss. At the end the rules are run
 * `times` times per input and must pass at least as often as the original agent, on fewer tokens. Only then is
 * `ok` true. Rules that pass less often are eased one step, and checked again.
 */
export async function slim(agent, {
  runs, pass, dir = defaultDir(), times = 5, freeze = [], off = false, maxCost = LIMITS.maxCost, maxReruns = LIMITS.maxReruns, onStep,
}) {
  const meter = createMeter({ maxCost, maxReruns });
  const prices = priceList();
  const cases = runs.map((id) => {
    const base = loadRun(dir, id);
    if (!base) throw new Error(`tracewright: run not found: ${id}`);
    return { base, attempt: rerunner(agent, base, { pass, dir, tries: 1, freeze, label: 'slim', meter }) };
  });
  const rules = { tools: {} };
  const report = (extra) => {
    const { reruns, spent, unpriced } = meter;
    return { ok: false, rules, inputs: cases.length, reruns, spent, unpriced, ...extra };
  };

  /** Pass count and average use per run, over every input. */
  const measure = async (using) => {
    const sum = { passed: 0, runs: times * cases.length, tokens: 0, cost: 0 };
    for (const c of cases) {
      const { passed, failed } = await c.attempt.sample(times, { slim: using });
      sum.passed += passed.length;
      for (const id of [...passed, ...failed]) {
        const { tokens, cost } = spend(loadRun(dir, id).spans, prices);
        sum.tokens += tokens / sum.runs;
        sum.cost += cost / sum.runs;
      }
    }
    return sum;
  };

  /** A run that passed with these rules. Models slip now and then, so one miss is forgiven if the next two pass. */
  const passing = async (c, using) => {
    const once = async () => (await c.attempt.sample(1, { slim: using })).passed[0];
    return (await once()) ?? ((await once()) && once());
  };

  const resultsOf = (spans, name) => spans.filter((s) => s.kind === 'tool' && s.name === name && s.status === 'ok' && !s.stream);

  /** Did the rule change anything in this run? */
  const changes = (spans, name, rule) => resultsOf(spans, name).some((s) => rule.off || sizeOf(shorten(s.output, s.input, rule.keep)) < sizeOf(s.output));

  /** The rules to try for a tool, the biggest cut first. */
  const optionsFor = (name) => {
    const spans = cases.flatMap((c) => c.base.spans);
    const keeps = LEVELS.map((keep) => ({ keep })).filter((rule) => changes(spans, name, rule));
    // A tool can only be replaced by one empty value, so its results must all have the same shape.
    const empties = new Set(resultsOf(spans, name).map((s) => JSON.stringify(empty(s.output))));
    if (!off || freeze.includes(name) || empties.size !== 1 || [...empties][0] === undefined) return keeps;
    return [{ off: true, returns: JSON.parse([...empties][0]) }, ...keeps];
  };

  let before;
  try {
    onStep?.({ verdict: 'original', runs: times * cases.length });
    before = await measure({ tools: {} });
    if (!before.passed) return report({ before, reason: 'the agent never passes, so there is nothing to compare with' });

    const sizes = new Map();
    for (const s of cases.flatMap((c) => c.base.spans)) {
      if (s.kind === 'tool' && s.status === 'ok' && !s.stream) sizes.set(s.name, (sizes.get(s.name) ?? 0) + sizeOf(s.output));
    }
    const easier = new Map(); // what is left to try for each tool
    // Biggest first: that is where the tokens are.
    for (const name of [...sizes.keys()].sort((a, b) => sizes.get(b) - sizes.get(a))) {
      const options = optionsFor(name);
      if (!options.length) continue;
      let verdict = 'needed';
      for (const [i, rule] of options.entries()) {
        const next = { tools: { ...rules.tools, [name]: rule } };
        let ok = true;
        let reached = false;
        for (const c of cases) {
          const id = await passing(c, next);
          if (!(ok = Boolean(id))) break;
          reached ||= changes(loadRun(dir, id).spans, name, rule);
        }
        if (!ok) continue;
        // An agent that picks its tools may not have used this one: then passing proves nothing.
        verdict = !reached ? 'untested' : rule.off ? 'not needed' : 'shorter';
        if (reached) {
          rules.tools[name] = rule;
          easier.set(name, options.slice(i + 1));
        }
        break;
      }
      onStep?.({ verdict, name, ...rules.tools[name] });
    }
    if (!Object.keys(rules.tools).length) return report({ before, reason: off ? 'every tool is needed, in full' : 'no tool result can be made shorter' });

    onStep?.({ verdict: 'final check', runs: times * cases.length });
    let after = await measure(rules);
    while (after.passed < before.passed) {
      // A tool with nothing left to try gets its full result back.
      const eased = Object.fromEntries(Object.keys(rules.tools).flatMap((name) => {
        const rule = easier.get(name).shift();
        return rule ? [[name, rule]] : [];
      }));
      if (!Object.keys(eased).length) break;
      onStep?.({ verdict: 'eased', passed: after.passed, runs: times * cases.length });
      rules.tools = eased;
      after = await measure(rules);
    }
    return report({ before, after, ok: after.passed >= before.passed && after.tokens < before.tokens });
  } catch (err) {
    if (err instanceof LimitReached) return report({ ...(before ? { before } : {}), stopped: err.message });
    throw err;
  }
}
