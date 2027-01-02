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

const isText = (b) => ['text', 'input_text', 'output_text'].includes(b?.type);

/** The text of a message or tool result, or undefined if it holds something else too, such as an image. */
function plain(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content) && content.every((b) => isText(b) && typeof b.text === 'string')) return content.map((b) => b.text).join('');
}

const argsOf = (text) => {
  try {
    return JSON.parse(text || '{}');
  } catch {
    return text;
  }
};

// What OpenAI runs itself, and thoughts: your code never sees a call or gives a result.
const NOT_OURS = /^(reasoning|(web_search|file_search|code_interpreter|image_generation|mcp)_call|mcp_list_tools)$/;

/** Items of OpenAI's Responses API as chat messages. Other messages stay as they are. */
const asMessages = (items) => items.filter((m) => !NOT_OURS.test(m?.type)).map((m) => {
  if (m?.type === 'function_call') return { role: 'assistant', tool_calls: [{ id: m.call_id, function: m }] };
  if (m?.type === 'function_call_output') return { role: 'tool', tool_call_id: m.call_id, content: m.output };
  return m;
});

/**
 * Turns the chat messages of Claude or OpenAI into { input, answer, tools }. Or returns why it
 * cannot be used, as a name that readLog counts, because a test made from it could be wrong.
 */
function fromMessages(items) {
  const messages = asMessages(items);
  const asked = [];
  const calls = [];
  const returned = (id, content) => {
    const call = calls.find((c) => c.id === id && !c.done); // ids can come back in a later round
    if (call) Object.assign(call, { done: true, output: plain(content) });
    return Boolean(call);
  };
  for (const m of messages) {
    if (typeof m?.role !== 'string' || m.role === 'function' || m.function_call) return 'broken';
    const blocks = Array.isArray(m.content) ? m.content : [];
    if (m.role === 'tool' && !returned(m.tool_call_id, m.content)) return 'broken'; // the start is missing
    if (m.role === 'user') {
      const results = blocks.filter((b) => b?.type === 'tool_result');
      if (results.some((b) => b.is_error)) return 'failed';
      if (!results.every((b) => returned(b.tool_use_id, b.content ?? ''))) return 'broken';
      if (!results.length) asked.push(plain(m.content));
      else if (results.length < blocks.length) asked.push(plain(blocks.filter((b) => !results.includes(b))));
    }
    if (m.role === 'assistant') {
      const made = [...blocks.filter((b) => b?.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, input: [b.input] })),
        ...(Array.isArray(m.tool_calls) ? m.tool_calls : []).map((c) => ({ id: c?.id, name: c?.function?.name, input: [argsOf(c?.function?.arguments)] }))];
      for (const call of made) {
        if (typeof call.id !== 'string' || calls.some((c) => c.id === call.id && !c.done)) return 'broken'; // whose result is it?
        calls.push(call);
      }
    }
  }
  if (!asked.length || asked.includes(undefined)) return 'broken';
  if (asked.length > 1) return 'longer';
  // Words before a search that OpenAI runs are not the answer.
  if (/_call$/.test(items.findLast((m) => m?.type !== 'reasoning')?.type)) return 'unanswered';
  const last = messages.at(-1);
  const blocks = Array.isArray(last.content) ? last.content : [{ type: 'text', text: last.content ?? '' }];
  if (last.role !== 'assistant' || last.status === 'incomplete' || last.tool_calls?.length || blocks.some((b) => b?.type === 'tool_use')) return 'unanswered';
  return { input: asked[0], answer: plain(blocks.filter(isText)), tools: calls.map(({ name, input, output }) => ({ name, input, output })) };
}

/** The same, for the last call of a run as it was sent to OpenAI's Responses API and returned. */
function fromResponse({ input, output, status, previous_response_id, conversation }) {
  if (previous_response_id || conversation) return 'broken'; // the rest is at OpenAI, so what was asked is not clear
  if ((status && status !== 'completed') || !output.some((m) => m?.type === 'message')) return 'unanswered';
  return fromMessages([...(Array.isArray(input) ? input : [{ role: 'user', content: input }]), ...output]);
}

/**
 * Reads a log with one run per line: { input, answer, tools?: [{ name, input, output }], ok? }, or the chat messages of
 * one run, as [...], { messages: [...], ok? } or { input, output: [...], ok? }, which is how OpenAI's Responses API has them.
 * Returns { runs, broken, unanswered, wrong, longer, failed }: the runs that can be used, and how many lines were left out for each reason.
 */
export function readLog(text) {
  const log = { runs: [], broken: 0, unanswered: 0, wrong: 0, longer: 0, failed: 0 };
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let run;
    let why;
    try {
      run = JSON.parse(line);
      const messages = Array.isArray(run) ? run : run?.input === undefined && run?.messages;
      const response = run?.input !== undefined && run.answer === undefined && Array.isArray(run.output);
      if (Array.isArray(messages) || response) {
        const made = run.ok === false ? 'wrong' : response ? fromResponse(run) : fromMessages(messages);
        if (typeof made === 'string') why = made;
        else run = made;
      }
    } catch {
      // Counted below.
    }
    if (why) log[why]++;
    else if (!isRun(run ?? null)) log.broken++;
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
