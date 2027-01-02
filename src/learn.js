/** Builds tests from saved agent runs: what was asked, what was answered, and what the tools returned. */
import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { configure, span, trace } from './index.js';
import { contains, fromTools, textOf } from './match.js';
import { pairsNeeded } from './prove.js';

const keyOf = (input) => JSON.stringify(input ?? null);
const hash = (text) => createHash('sha256').update(text).digest('hex');

const isRun = (r) => r !== null && typeof r === 'object' && r.input !== undefined
  && (r.tools === undefined || (Array.isArray(r.tools) && r.tools.every((t) => typeof t?.name === 'string' && t.output !== undefined)));

/**
 * Reads a log with one run per line: { input, answer, tools?: [{ name, input, output }], ok? }.
 * Returns { runs, broken, unanswered, wrong }: the runs that can be used, and how many lines were left out for each reason.
 */
export function readLog(text) {
  const log = { runs: [], broken: 0, unanswered: 0, wrong: 0 };
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let run;
    try {
      run = JSON.parse(line);
    } catch {
      // Counted below.
    }
    if (!isRun(run)) log.broken++;
    else if (run.ok === false) log.wrong++;
    else if (!textOf(run.answer ?? '').trim()) log.unanswered++;
    else log.runs.push(run);
  }
  return log;
}

/**
 * One case per question, in a random order that is always the same for the same questions: { input, answer, tools, must }.
 * `must` holds what the answer took from the tools. When a question was asked more often, the last run with such a value counts.
 */
export function casesFrom(runs) {
  const cases = new Map();
  for (const { input, answer, tools = [] } of runs) {
    const must = fromTools(answer, tools.map((t) => t.output), input).found.map((f) => f.value);
    const key = keyOf(input);
    if (must.length || !cases.get(key)?.must.length) cases.set(key, { input, answer, tools, must });
  }
  return inRandomOrder([...cases.values()]);
}

const inRandomOrder = (cases) => cases.map((c) => [hash(keyOf(c.input)), c]).sort(([a], [b]) => (a < b ? -1 : 1)).map(([, c]) => c);

/**
 * Marks a quarter of the questions for choosing cuts, or fewer if proving them would then lack questions.
 * Questions with an empty `must` come last: they are not used until someone fills it in.
 */
export function split(all) {
  const cases = all.filter((c) => c.must?.length !== 0);
  const spare = cases.length - pairsNeeded(0.1);
  const choose = Math.min(Math.round(cases.length / 4), Math.max(10, spare));
  return [...inRandomOrder(cases).map((c, i) => ({ ...c, set: i < choose ? 'choose' : 'prove' })),
    ...inRandomOrder(all.filter((c) => !cases.includes(c))).map((c) => ({ ...c, set: 'prove' }))];
}

/** Saves a run from a log as if it was recorded here, so its tool results can answer for the tools. Returns its id. */
export async function saveRun(dir, name, { input, tools }) {
  const id = `log-${hash(keyOf([name, input])).slice(0, 16)}`;
  rmSync(join(dir, 'runs', `${id}.jsonl`), { force: true }); // from an earlier time
  configure({ maxField: Infinity }); // a result that is cut off could not answer
  await trace(name, async () => {
    for (const t of tools) {
      const args = t.input === undefined ? [] : Array.isArray(t.input) ? t.input : [t.input];
      await span('tool', t.name, () => t.output, { input: args });
    }
  }, { dir, id, meta: { input } });
  return id;
}

/** The cases file, one question per line so it can be read and edited. */
export const casesFile = (cases) => `[\n${cases.map(({ input, must, set }) => `  ${JSON.stringify({ input, must, set })}`).join(',\n')}\n]\n`;

/**
 * What a check file made by `shorn learn` exports: { cases, inputs, pass }. An answer passes when it contains everything
 * in `must`; questions where that is empty are left out. `inputs` are the questions for choosing cuts: the others are kept for `shorn slim --prove`.
 */
export function learned(file) {
  const all = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(all) || !all.every((c) => Array.isArray(c?.must) && c.must.every((m) => typeof m === 'string' && m) && ['choose', 'prove'].includes(c.set))) {
    throw new Error('shorn: each question must look like { "input": "...", "must": ["20"], "set": "choose" }, where set is choose or prove');
  }
  const cases = all.filter((c) => c.must.length);
  const must = new Map(cases.map((c) => [keyOf(c.input), c.must]));
  if (must.size < cases.length) throw new Error('shorn: a question is in the cases file twice');
  return {
    cases,
    inputs: cases.filter((c) => c.set === 'choose').map((c) => c.input),
    pass(answer, input) {
      const values = must.get(keyOf(input));
      if (!values) throw new Error('this question is not in the cases file, so there is no telling what a good answer contains');
      return values.every((value) => contains(textOf(answer ?? ''), value));
    },
  };
}
