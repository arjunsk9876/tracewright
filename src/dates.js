/** Finds dates in text, and swaps one for another without changing how it is written. */

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MONTH = `(${MONTHS.map((m) => `${m}|${m.toUpperCase()}|${m.slice(0, 3)}|${m.slice(0, 3).toUpperCase()}`).join('|')}|Sept)(?![\\p{L}])`;
const monthOf = (text) => MONTHS.findIndex((m) => m.slice(0, 3).toLowerCase() === text.slice(0, 3).toLowerCase()) + 1;

const two = (n) => String(n).padStart(2, '0');
const like = (old, n) => (old.startsWith('0') ? two(n) : String(n)); // "20 July" becomes "4 July", "05 July" "04 July"
const ordinal = (n) => (n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th');

function monthLike(old, m) {
  const name = old.length > 3 && old.toLowerCase() !== 'sept' ? MONTHS[m - 1] : MONTHS[m - 1].slice(0, 3);
  return old === old.toUpperCase() ? name.toUpperCase() : name;
}

const numeric = (y, m, d) => ({ y: Number(y), m: Number(m), d: Number(d) });
const START = '(?<![\\p{L}\\d_]|\\d[./–-])';
const END = '(?!\\d|[–-]\\d|[.:/]\\d)';

// Each form: a pattern, what it can mean, and how to write another date the same way. Ranges ("5-7 March") are left alone.
const FORMS = [
  { // 2024-01-05, also before a time
    find: new RegExp(`${START}(\\d{4})([-/])(\\d{2})\\2(\\d{2})(?!\\d|[-/]\\d)`, 'gu'),
    read: ([, y, , m, d]) => [numeric(y, m, d)],
    write: ([, , sep], { y, m, d }) => [y, two(m), two(d)].join(sep),
  },
  { // 1/5/2024 or 05.01.2024: the 5th of January, or the 1st of May
    find: new RegExp(`${START}(\\d{1,2})([/.])(\\d{1,2})\\2(\\d{4})${END}`, 'gu'),
    read: ([, a, , b, y]) => [numeric(y, a, b), { ...numeric(y, b, a), dayFirst: true }],
    write: ([, a, sep, b], { y, m, d, dayFirst }) => {
      const pad = a.length + b.length === 4 ? two : String;
      return [...(dayFirst ? [d, m] : [m, d]).map(pad), y].join(sep);
    },
  },
  { // 5 January 2024, 5th of January
    find: new RegExp(`${START}(\\d{1,2})(st|nd|rd|th)?( of)? ${MONTH}(\\.?,? (\\d{4})${END})?`, 'gu'),
    read: ([, d, , , m, , y]) => [{ y: y && Number(y), m: monthOf(m), d: Number(d) }],
    write: ([, d, nth, of = '', month, rest = ''], to) => `${like(d, to.d)}${nth ? ordinal(to.d) : ''}${of} ${monthLike(month, to.m)}${rest}`,
  },
  { // January 5, 2024, Jan. 5th
    find: new RegExp(`(?<![\\p{L}\\d_])${MONTH}(\\.?) (\\d{1,2})(st|nd|rd|th)?(?![\\p{L}\\d]|[–-]\\d|[.:/]\\d|,\\d)(,? (\\d{4})${END})?`, 'gu'),
    read: ([, m, , d, , , y]) => [{ y: y && Number(y), m: monthOf(m), d: Number(d) }],
    write: ([, month, dot, d, nth, rest = ''], to) => `${monthLike(month, to.m)}${dot} ${like(d, to.d)}${nth ? ordinal(to.d) : ''}${rest}`,
  },
  { // January 2024
    find: new RegExp(`(?<![\\p{L}\\d_]|\\d(?:st|nd|rd|th)?(?: of)? )${MONTH}(\\.?,? )(\\d{4})${END}`, 'gu'),
    read: ([, m, , y]) => [{ y: Number(y), m: monthOf(m) }],
    write: ([, month, gap, y], to) => `${monthLike(month, to.m)}${gap}${y}`,
  },
];

const real = ({ m, d }) => m >= 1 && m <= 12 && (d === undefined || (d >= 1 && d <= 31));

/** Every date in a text: [{ at, raw, options, write }]. `options` has two entries when day and month could be either way round. */
export function datesIn(text) {
  const found = [];
  const taken = new Uint8Array(text.length);
  for (const { find, read, write } of FORMS) {
    for (const match of text.matchAll(find)) {
      const options = read(match).filter(real);
      const end = match.index + match[0].length;
      if (!options.length || taken.subarray(match.index, end).includes(1)) continue;
      taken.fill(1, match.index, end);
      found.push({ at: match.index, raw: match[0], options, write: (to) => write(match, to) });
    }
  }
  return found.sort((a, b) => a.at - b.at);
}

/** Does `found` say at least what `wanted` says? A missing year fits any year. */
export const sameDate = (found, wanted) => found.m === wanted.m
  && (wanted.d === undefined || found.d === wanted.d)
  && (wanted.y === undefined || found.y === undefined || found.y === wanted.y);

export const hasDate = (text, wanted) => datesIn(text).some(({ options }) => options.some((o) => sameDate(o, wanted)));

/** The text with something else in place of its dates, and of the parts between them. */
function replaceDates(text, change, between = (part) => part) {
  let out = '';
  let end = 0;
  for (const date of datesIn(text)) {
    out += between(text.slice(end, date.at)) + change(date);
    end = date.at + date.raw.length;
  }
  return out + between(text.slice(end));
}

export const outsideDates = (text, change) => replaceDates(text, ({ raw }) => raw, change);
export const withoutDates = (text) => replaceDates(text, () => ' - ');

/** Another date in the same year, that none of the texts mention. */
export function otherDate({ y, m, d }, texts) {
  for (let i = 0; i < 11; i++) {
    const other = { y, m: ((m + 4 + i) % 12) + 1, ...(d === undefined ? {} : { d: ((d + 11 + i) % 28) + 1 }) };
    if (other.m !== m && !texts.some((text) => hasDate(text, other))) return other;
  }
  return null;
}

/** Puts `to` in place of `from`, however it is written. */
export const changeDate = (text, from, to) => replaceDates(text, ({ raw, options, write }) => {
  const match = options.find((o) => sameDate(o, from));
  return match ? write({ ...match, m: to.m, d: to.d ?? (match.d && Math.min(match.d, 28)) }) : raw;
});

/** Changes only the year, in every date of that year. */
export const changeYear = (text, from, to) => replaceDates(text, ({ raw, options }) => (options[0].y === from ? raw.replace(String(from), to) : raw));
