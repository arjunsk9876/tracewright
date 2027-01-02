/** Finds the numbers, names and dates in an answer that came from a tool, and looks for them in other texts. */
import { datesIn, hasDate, sameDate, withoutDates } from './dates.js';

// Whole numbers and decimals that stand alone: not part of a word, a date, a time or a version.
export const NUMBER = /(?<![\p{L}\d_]|\d[.,:/-])\d+(?:,\d{3})*(?:\.\d+)?(?![\p{L}\d_]|[.,:/-]\d)/gu;

export const textOf = (v) => (typeof v === 'string' ? v : JSON.stringify(v) ?? '');
/** One way to write a number: "1,200.50" and "1200.5" are the same. */
export const plainNumber = (text) => text.replaceAll(',', '').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
const plainNumbers = (text) => (withoutDates(text).match(NUMBER) ?? []).map(plainNumber);
/** Every number, and the year of every date. */
export const numbersIn = (v) => {
  const text = textOf(v);
  return new Set([...plainNumbers(text), ...datesIn(text).flatMap(({ options }) => (options[0].y ? [String(options[0].y)] : []))]);
};

// A capitalised word with a small letter in it: Priya, GitHub, O'Brien. Not API, Don't or Node.js.
const NAME = /(?<![\p{L}\d_])(?=\p{Lu}[\p{L}\d]*\p{Ll}|\p{Lu}['’])\p{Lu}[\p{L}\d]*(?:['’-]\p{Lu}[\p{L}\d]*)*(?![\p{L}\d_]|['’](?!s(?!\p{L}))\p{L}|\.\p{L})/gu;
const NOT_NAMES = new Set(`the this that these those there it its you your we our they their he she his her if for from in on at to as
  by an and or but so no not yes all any each when where what who how why with is are was can will please note sorry
  monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september
  october november december`.split(/\s+/));

export const escaped = (word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const hasWord = (text, word, flags = 'u') => new RegExp(`(?<![\\p{L}\\d_])${escaped(word)}(?![\\p{L}\\d_])`, flags).test(text);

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

/**
 * What an answer took from the tools: every number, date and name in it that a tool result has and the question does not.
 * Returns { found: [{ kind, value, has(text) }], unsourced }. Dates also have `date` and `write`.
 *   unsourced  numbers and dates that no tool result and no question contained
 */
export function fromTools(answer, outputs, input) {
  const said = textOf(answer);
  const question = textOf(input ?? '');
  const sources = outputs.map(textOf);
  const found = [];
  const unsourced = [];
  const asked = numbersIn(question);
  for (const number of new Set(plainNumbers(said))) {
    if (asked.has(number)) continue; // repeating the question proves nothing
    const has = (text) => numbersIn(text).has(number);
    if (sources.some(has)) found.push({ kind: 'number', value: number, has });
    else unsourced.push(number);
  }
  const dates = [];
  for (const { raw, options, write } of datesIn(said)) {
    if (options.some((o) => hasDate(question, o))) continue;
    const date = options.find((o) => sources.some((text) => hasDate(text, o)));
    if (!date) unsourced.push(raw);
    else if (!dates.some((d) => sameDate(d.date, date))) dates.push({ kind: 'date', value: raw, has: (text) => hasDate(text, date), date, write });
  }
  const names = namesFrom(withoutDates(said), sources, question).map((name) => ({ kind: 'name', value: name, has: (text) => hasWord(text, name) }));
  return { found: [...found, ...dates, ...names], unsourced };
}

/** Is `value`, as written in an answer or typed by someone, in this text? "1,200" is also 1200, and "5 May" also May 5. */
export function contains(text, value) {
  if (/^\d[\d,]*(?:\.\d+)?$/.test(value)) return numbersIn(text).has(plainNumber(value));
  const [date] = datesIn(value);
  if (date?.raw === value) return date.options.some((o) => hasDate(text, o));
  return hasWord(text, value, 'iu');
}
