/**
 * Proves that a cut is safe, or that it is not: the original and the cut agent answer the same questions side by side,
 * a new question for every pair, until the evidence is clear.
 */
import { createMeter, LIMITS, LimitReached, rerunner, spend } from './blame.js';
import { defaultDir, loadRun } from './store.js';
import { priceList } from './index.js';
import { wrapped } from './real.js';
import { changes, ease, loses, optionsFor, toolsBySize } from './slim.js';

/** The score a claim needs before it counts as disproved. Two tries at 1 in 40 each keep a wrong SAFE under 1 in 20. */
const SAFE = 40;
const WORSE = 20;

/**
 * A running score against the claim "the average of these values is 0 or less". If the claim is true, the score
 * reaches `n` at most once in `n` times, however often you look. That holds because each bet is set from earlier
 * values only. `most` is the biggest bet: small enough that one value never takes more than half the score.
 */
function scoreAgainst(most, first) {
  let n = 0;
  let sum = 0;
  let squares = 0;
  let score = 1;
  return (value) => {
    const bet = n ? Math.min(most, Math.max(0, sum / squares || 0)) : first;
    score *= 1 + bet * value;
    n++;
    sum += value;
    squares += value * value;
    return score;
  };
}

const mostFor = (limit) => 0.5 / (1 + limit);

/**
 * Decides whether a cut is SAFE: 95% sure that it lowers the pass rate by less than `limit` (0.1 is 10 points).
 * Call it with both results of every pair, in order. Returns 'SAFE', 'WORSE', or null while neither is clear.
 */
export function judge(limit) {
  const drop = scoreAgainst(mostFor(limit), mostFor(limit));
  const worse = scoreAgainst(0.5, 0);
  return (original, cut) => {
    const x = Number(original) - Number(cut);
    const safe = drop(limit - x) >= SAFE;
    const bad = worse(x) >= WORSE;
    return safe ? 'SAFE' : bad ? 'WORSE' : null;
  };
}

/** The fewest pairs that can prove a cut SAFE, when nothing goes wrong: 83 for 10 points. */
export const pairsNeeded = (limit) => Math.ceil(Math.log(SAFE) / Math.log(1 + mostFor(limit) * limit));
/** How many pairs to try at most: 200 for 10 points. */
const pairsAllowed = (limit) => Math.ceil(2.4 * pairsNeeded(limit));
export const points = (limit) => `${Math.round(limit * 1000) / 10} points`;

/** Runs tasks up to `parallel` at a time and gives their results in order, so the outcome does not depend on `parallel`. */
async function* inOrder(tasks, parallel) {
  const running = [];
  try {
    for (const task of tasks) {
      const result = task();
      result.catch(() => {}); // it is reported when its turn comes
      running.push(result);
      if (task === tasks[0]) await Promise.allSettled(running); // it shows what a run costs, before more are started
      if (running.length >= parallel) yield await running.shift();
    }
    while (running.length) yield await running.shift();
  } finally {
    await Promise.allSettled(running); // what is still going also costs money, so it has to be counted
  }
}

/** Did a frozen tool get something that is not in the saved run? It gave its saved result all the same. */
const askedNew = (spans, base, freeze) => spans.some((s) => s.kind === 'tool' && freeze.includes(s.name)
  && !base.spans.some((x) => x.name === s.name && x.inputHash === s.inputHash));

/** Without a model: for each tool the cuts that keep every value the answers need, the biggest first. */
function freeCheck(cases, { off, freeze, onStep }) {
  const spans = cases.flatMap((c) => c.base.spans);
  const checked = cases.filter((c) => c.must?.length);
  const options = new Map();
  for (const name of toolsBySize(spans)) {
    const good = optionsFor(name, spans, { off, freeze }).filter((rule) => {
      const lost = checked.filter((c) => loses(c.base.spans, name, rule, c.must)).length;
      if (checked.length) onStep?.({ verdict: 'free check', name, rule, lost, runs: checked.length });
      return !lost;
    });
    if (good.length) options.set(name, good);
  }
  return options;
}

/**
 * Find the biggest cuts that keep every needed value in the saved tool results, then prove them on other questions.
 *
 * `cases` is [{ run, set, must? }]. Those with set 'choose' pick the cuts, without a model. Those with 'prove' are used
 * once each, in this order, so it should be random. `must` lists the values an answer needs.
 * `confirm({ pairs, maxCost, live })` is asked before the first model call; return false to stop there. `live` names the tools
 * that run for real when they are called with something that is not in the saved run.
 *
 * Returns { verdict, rules, limit, tries, reason?, example? } with verdict 'SAFE', 'WORSE' or 'NOT PROVEN'. Each try has
 * { verdict, rules, pairs, original, cut }; those two are { passed, tokens, cost }: passes, and average use per run.
 */
export async function prove(agent, {
  cases, pass, dir = defaultDir(), freeze = [], off = false, limit = 0.1, maxCost, parallel = 4, confirm, onStep,
}) {
  if (!(limit > 0 && limit < 1)) throw new Error('shorn: limit must be between 0 and 1, like 0.1 for 10 points');
  if (!Number.isInteger(parallel) || parallel < 1) throw new Error('shorn: parallel must be a whole number, at least 1');
  const prices = priceList();
  const loaded = cases.map((c) => {
    const base = loadRun(dir, c.run);
    if (!base) throw new Error(`shorn: run not found: ${c.run}`);
    return { ...c, base };
  });
  const questions = loaded.filter((c) => c.set === 'prove');
  const choosing = loaded.filter((c) => c.set === 'choose');
  const tries = [];
  let meter = createMeter({ maxCost: 0, maxReruns: 0 });
  const report = (verdict, extra) => ({ verdict, limit, rules: { tools: {} }, tries, ...meter.totals(), ...extra });

  // Saved runs from a log cannot show that a tool is not wrapped, and then it would run for real every time.
  const open = freeze.filter((name) => !wrapped.has(name));
  if (open.length) throw new Error(`${open.join(', ')} ${open.length > 1 ? 'are' : 'is'} in freeze, but not wrapped with tool(), so nothing was run. Is the name right?`);

  const needed = pairsNeeded(limit);
  if (questions.length < needed) {
    return report('NOT PROVEN', { reason: `a limit of ${points(limit)} needs ${needed} questions to prove a cut with, and there are ${questions.length}` });
  }

  const options = freeCheck(choosing.length ? choosing : questions, { off, freeze, onStep });
  if (!options.size) return report('NOT PROVEN', { reason: 'no tool result can be made shorter without losing what an answer needs' });
  const easier = new Map([...options].map(([name, rules]) => [name, rules.slice(1)]));
  let tools = Object.fromEntries([...options].map(([name, rules]) => [name, rules[0]]));

  const allowed = Math.min(pairsAllowed(limit), questions.length);
  // What the saved runs cost says what this will cost at most: a cut run is cheaper. Runs from a log hold no cost.
  const known = questions.map((c) => spend(c.base.spans, prices).cost).filter(Boolean);
  const estimate = known.length ? (known.reduce((a, b) => a + b, 0) / known.length) * 2 * allowed * 1.1 : undefined;
  const most = maxCost ?? estimate ?? LIMITS.maxCost;
  const live = toolsBySize(loaded.flatMap((c) => c.base.spans)).filter((name) => !freeze.includes(name));
  if (confirm && !(await confirm({ pairs: allowed, maxCost: most, live }))) return report('NOT PROVEN', { reason: 'nothing was run' });
  meter = createMeter({ maxCost: most, maxReruns: Infinity });

  let used = 0; // questions that are not new any more
  const attempt = async () => {
    const use = () => ({ passed: 0, tokens: 0, cost: 0 });
    const now = { verdict: 'NOT PROVEN', rules: { tools }, pairs: 0, original: use(), cut: use() };
    tries.push(now);
    const run = (c, slim) => async () => {
      const { passed, failed } = await rerunner(agent, c.base, { pass, dir, tries: 1, freeze, label: 'slim', meter }).sample(1, { slim });
      return { ok: passed.length > 0, id: passed[0] ?? failed[0], base: c.base };
    };
    const count = (sum, { ok, id }, spans) => {
      const { tokens, cost } = spend(spans, prices);
      sum.passed += ok;
      sum.tokens += tokens;
      sum.cost += cost;
    };
    /** Why there is no point in going on, if there is none. */
    const hopeless = () => {
      if (now.pairs === 10 && !now.original.passed) return 'the original agent passed none of the first 10 questions, so there is nothing to compare with. Is pass() right?';
      const each = (now.original.cost + now.cut.cost) / now.pairs;
      if (now.pairs !== 5 || meter.spent + each * (needed - 5) <= most) return undefined;
      return `a pair costs about $${each.toFixed(4)}, so $${most.toFixed(2)} is not enough for the ${needed} that are needed. Allow $${(Math.ceil(each * pairsAllowed(limit) * 110) / 100).toFixed(2)}`;
    };

    const verdictOf = judge(limit);
    const changed = new Set();
    const first = used;
    let original;
    try {
      const tasks = questions.slice(first, allowed).flatMap((c) => [run(c, { tools: {} }), run(c, { tools })]);
      for await (const result of inOrder(tasks, parallel)) {
        if (!original) {
          original = result;
          continue;
        }
        const [before, spans] = [original, result].map(({ id }) => loadRun(dir, id).spans);
        // If only one of them asked a frozen tool for something else, its answer rests on a result it would not get.
        const [strayed, cutStrayed] = [before, spans].map((x) => askedNew(x, result.base, freeze));
        if (strayed && !cutStrayed) original.ok = false;
        if (cutStrayed && !strayed) result.ok = false;
        count(now.original, original, before);
        count(now.cut, result, spans);
        for (const [name, rule] of Object.entries(tools)) if (changes(spans, name, rule)) changed.add(name);
        now.pairs++;
        if (original.ok && !result.ok) now.example ??= result.id;
        now.verdict = verdictOf(original.ok, result.ok) ?? now.verdict;
        onStep?.({ verdict: 'pair', pairs: now.pairs, original: original.ok, cut: result.ok });
        original = undefined;
        if (now.verdict !== 'NOT PROVEN' || (now.reason = hopeless())) break;
      }
    } catch (err) {
      if (!(err instanceof LimitReached)) throw err;
      now.reason = err.message;
    }
    used = first + now.pairs; // results of later ones that had started were never looked at
    for (const sum of [now.original, now.cut]) for (const key of ['tokens', 'cost']) sum[key] /= now.pairs || 1;
    // Failing just as often is no proof that an agent still works.
    if (now.verdict === 'SAFE' && now.original.passed < now.pairs / 2) {
      now.verdict = 'NOT PROVEN';
      now.reason = `the original agent passed only ${now.original.passed} of ${now.pairs} questions, too few to compare with`;
    }
    if (now.verdict === 'SAFE' && !changed.size) {
      now.verdict = 'NOT PROVEN';
      now.reason = 'the cut agent never got a shorter result, so nothing was tested';
    }
    if (now.verdict === 'NOT PROVEN') now.reason ??= `${now.pairs} pairs were not enough to tell`;
    // A cut that never happened is not part of what was proven.
    now.rules = { tools: Object.fromEntries(Object.entries(tools).filter(([name]) => changed.has(name))) };
    return now;
  };

  let last = await attempt();
  if (last.verdict === 'WORSE') {
    const eased = ease(tools, easier);
    // Twice at most: the 95% counts on that.
    if (Object.keys(eased).length && allowed - used >= needed) {
      onStep?.({ verdict: 'eased', rules: { tools: eased } });
      tools = eased;
      last = await attempt();
    }
  }
  const { verdict, rules, reason, example } = last;
  return report(verdict, { rules, ...(reason ? { reason } : {}), ...(example ? { example } : {}) });
}
