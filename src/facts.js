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

/** The same value with `text` applied to every string in it and `number` to every number. */
function mapValue(value, text, number = (n) => n) {
  const walk = (v) => {
    if (typeof v === 'string') return text(v);
    if (typeof v === 'number') return number(v);
    if (Array.isArray(v)) return v.map(walk);
    // Leave class instances alone: a copy would lose their methods.
    if (!v || typeof v !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(v))) return v;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
  };
  return walk(value);
}

const changeNumber = (value, number, by) => mapValue(
  value,
  (text) => text.replace(NUMBER, (n) => (plainNumber(n) === number ? shift(n, by) : n)),
  (n) => (String(n) === number ? Number(shift(number, by)) : n),
);

// A capitalised word with a small letter in it: Priya, GitHub, O'Brien. Not API, Don't or Node.js.
const NAME = /(?<![\p{L}\d_])(?=\p{Lu}[\p{L}\d]*\p{Ll}|\p{Lu}['’])\p{Lu}[\p{L}\d]*(?:['’-]\p{Lu}[\p{L}\d]*)*(?![\p{L}\d_]|['’](?!s(?!\p{L}))\p{L}|\.\p{L})/gu;
const NOT_NAMES = new Set(`the this that these those there it its you your we our they their he she his her if for from in on at to as
  by an and or but so no not yes all any each when where what who how why with is are was can will please note sorry
  monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september
  october november december`.split(/\s+/));
const STAND_INS = ['Marlow', 'Kestrel', 'Tindall', 'Brennick', 'Osterly', 'Halden', 'Corvane', 'Wexley'];

const escaped = (word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hasWord = (text, word, flags = 'u') => new RegExp(`(?<![\\p{L}\\d_])${escaped(word)}(?![\\p{L}\\d_])`, flags).test(text);

/** Runs of capitalised words, each as [{ word, at }]. */
function capitalised(text) {
  const runs = [];
  let end = -1;
  for (const { 0: word, index: at } of text.matchAll(NAME)) {
    if (at === end + 1 && text[end] === ' ') runs.at(-1).push({ word, at });
    else runs.push([{ word, at }]);
    end = at + word.length;
  }
  return runs;
}

/** Words that are capitalised where a sentence does not start, or that are a whole value in some data. */
const midSentence = (text) => new Set(capitalised(text).flatMap((run) => run.filter(({ word, at }, i) =>
  i > 0 || /[\p{L}\d,;:(&] $/u.test(text.slice(Math.max(0, at - 2), at))
  || (text[at - 1] === '"' && text[run.at(-1).at + run.at(-1).word.length] === '"')).map(({ word }) => word)));

/** Names in the answer that a tool result also has, longest first match: "Ask Priya Shah" gives "Priya Shah". */
function namesFrom(answer, sources, question) {
  const all = [answer, ...sources];
  const sure = new Set(all.flatMap((text) => [...midSentence(text)]));
  const usable = (word) => !NOT_NAMES.has(word.toLowerCase()) && !hasWord(question, word, 'iu')
    // A word that is also written small is a plain word. "priya@acme.com" does not count.
    && !all.some((text) => new RegExp(`(?<![\\p{L}\\d_@./-])${escaped(word.toLowerCase())}(?![\\p{L}\\d_@/-])`, 'u').test(text));
  const names = new Set();
  for (const run of capitalised(answer)) {
    const words = run.map(({ word }) => word);
    for (let i = 0; i < words.length; i++) {
      for (let to = Math.min(words.length, i + 4); to > i; to--) {
        const part = words.slice(i, to);
        const name = part.join(' ');
        if (!part.every(usable) || !part.some((w) => sure.has(w)) || !sources.some((text) => hasWord(text, name))) continue;
        names.add(name);
        i = to - 1;
        break;
      }
    }
  }
  // "Priya" is already tested by "Priya Shah".
  return [...names].filter((name) => ![...names].some((other) => other !== name && hasWord(other, name)));
}

/** Swaps every word of a name, so "Priya", "Priya Shah" and "priya@acme.com" all stay in step. */
function changeName(value, words, others) {
  const swap = new Map(words.map((word, i) => [word.toLowerCase(), others[i]]));
  const any = new RegExp(`(?<![\\p{L}\\d_])(?:${words.map(escaped).join('|')})(?![\\p{L}\\d_])`, 'giu');
  return mapValue(value, (text) => text.replace(any, (found) => {
    const other = swap.get(found.toLowerCase());
    return found === found.toLowerCase() ? other.toLowerCase() : found === found.toUpperCase() ? other.toUpperCase() : other;
  }));
}

/** What to change in the tool results, and how to recognise the old and the new value in a text. */
function candidates(answer, results, input) {
  const from = (has) => [...new Set(results.filter((s) => has(textOf(s.output))).map((s) => s.name))];
  const list = [];
  const unsourced = [];

  const asked = numbersIn(input ?? '');
  const taken = new Set([...asked, ...numbersIn(answer), ...results.flatMap((s) => [...numbersIn(s.output)])]);
  for (const number of numbersIn(answer)) {
    if (asked.has(number)) continue; // repeating the question proves nothing
    const old = (text) => numbersIn(text).has(number);
    const tools = from(old);
    if (!tools.length) unsourced.push(number);
    const changed = tools.length ? otherThan(number, taken) : null;
    if (!changed) continue;
    list.push({
      kind: 'number', value: number, changedTo: changed.other, tools, old,
      fresh: (text) => numbersIn(text).has(changed.other), edit: (v) => changeNumber(v, number, changed.by),
    });
  }

  const sources = results.map((s) => textOf(s.output));
  const texts = [textOf(answer), textOf(input ?? ''), ...sources];
  const free = STAND_INS.filter((word) => !texts.some((text) => hasWord(text, word, 'iu')));
  for (const name of namesFrom(textOf(answer), sources, textOf(input ?? ''))) {
    const words = [...new Set(name.split(' '))];
    if (free.length < words.length) continue;
    const others = free.slice(0, words.length);
    const swapped = changeName(name, words, others);
    list.push({
      kind: 'name', value: name, changedTo: swapped, tools: from((text) => hasWord(text, name)),
      old: (text) => words.some((w) => hasWord(text, w)), fresh: (text) => others.some((w) => hasWord(text, w)),
      edit: (v) => changeName(v, words, others),
    });
  }
  return { list, unsourced };
}

const toolResults = (spans) => spans.filter((s) => s.kind === 'tool' && s.status === 'ok' && !s.stream);

/**
 * Does the agent use what its tools say? Every number and name in an answer that came from a tool is changed in the
 * tool's result, and the agent is run again. If the answer changes with it, the agent used the tool. If the
 * old one is still there, it came from somewhere else: the model's memory, or the prompt.
 *
 * Returns { inputs: [{ input, answer, facts, unsourced, reason? }], reruns, spent, unpriced, stopped? }.
 *   facts      [{ kind, value, changedTo, tools, follows, ignores, unclear, accepted, example? }], counted in runs
 *              `accepted` is how many answers with the changed value still got past pass()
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
      const { list, unsourced } = candidates(good.answer, results, input);
      result.unsourced = unsourced;
      for (const { old, fresh, edit, ...about } of list) {
        const fact = { ...about, follows: 0, ignores: 0, unclear: 0, accepted: 0 };
        result.facts.push(fact);
        await attempt.sample(times, {
          edit,
          onRun: (ok, run, answer) => {
            // An agent that picks its tools may not have met the changed value this time.
            const met = toolResults(loadRun(dir, run).spans).some((s) => old(textOf(s.output)));
            const said = textOf(answer ?? '');
            const both = old(said) && fresh(said);
            // "It is Canberra, not Marlow": no tool said Canberra any more, so the model did. With a number,
            // both can be chance.
            const verdict = !met || (both && about.kind === 'number') || (!old(said) && !fresh(said)) ? 'unclear'
              : old(said) ? 'ignores' : 'follows';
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
