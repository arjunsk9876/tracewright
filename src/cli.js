#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { trace } from './index.js';
import { blame, flaky, LIMITS, prune } from './blame.js';
import { defaultDir, listRuns, loadRun, loadRuns, summarize } from './store.js';
import { readSettings, writeSettings, configPath, monthUsage } from './plans.js';
import { totalTokens } from './usage.js';
import { diffRuns } from './diff.js';
import { compareRates, lastResult, saveResult } from './history.js';
import { slim } from './slim.js';
import { facts } from './facts.js';
import { check, readBaseline, writeBaseline } from './check.js';
import { init, prepare, unfinished } from './init.js';
import { casesFile, casesFrom, readLog, saveRun, split } from './learn.js';
import { pairsNeeded, points, prove } from './prove.js';
import { createServer } from './server.js';
import { average } from './waste.js';
import { unwrapped } from './real.js';

const USAGE = `shorn: local debugger for LLM agent runs

  shorn ui [--dir <path>] [--port <n>] [--open]   start the viewer
  shorn record <check.js> [input...]               run your agent once per input
  shorn init [agent.js]                            write a check file for your agent
  shorn learn <log.jsonl> <agent.js>               write a check file from saved runs of your agent
  shorn audit <check.js> [options]                 start here: runs flaky, facts and slim, says what to do
      --times <n>       runs per input (default 3)       --run, --max-cost, --json as below
  shorn prune <check.js> [options]                 what can your agent do without?
      --models <a,b>    also try these cheaper models    --run <id>        only this run (repeatable)
      --tries <n>       passes required in a row         --max-cost <usd>  stop spending here (default 1)
      --no-trim         skip trimming big results        --json            print the full report
      --confirm <n>     fresh runs per input at the end, to check the cuts together (default 3, 0 = off)
  shorn slim <check.js> [options]                  shorten tool results, if it still passes
      --off             also switch off tools it does not need
      --times <n>       runs per input (default 5)       --run, --max-cost, --json as above
  shorn slim <check.js> --prove [options]          is it safe to shorten them? needs about 110 questions
      --limit <n>       how many points the pass rate may drop (default 10)
      --parallel <n>    runs at the same time (default 4)   --yes             do not ask before spending
      --off, --max-cost, --json as above
  shorn flaky <check.js> [options]                 how often does it pass, and which step fails?
      --times <n>       runs per input (default 5)       --run, --max-cost, --json as above
  shorn facts <check.js> [options]                 does it use its tools, or answer from memory?
      --fix             if it ignores a tool, look for an instruction that helps
      --times <n>       runs per number (default 3)      --run, --max-cost, --json as above
  shorn check <check.js> [options]                 did it get worse? exits 1 if so
      --save            make these results the new baseline
      --times <n>       runs per input (default 5)       --max-cost, --json as above
  shorn blame <check.js> <goodRun> <badRun>        which step broke it?
  shorn ls [--all] [--dir <path>]                  list recorded runs
  shorn show [run] [--step <n>] [--dir <path>]     timeline of a run (default: latest)
  shorn search <text> [--dir <path>]               find steps mentioning text
  shorn plan                                       your LLM plans and this month's use
  shorn plan set <provider> subscription|api [--name <n>] [--monthly <usd>] [--budget <usd>]
  shorn plan rm <provider>
  shorn plan price <model> <input> <output>        USD per 1M tokens
  shorn diff <runA> <runB> [--dir <path>]          compare two runs

Traces live in ./.shorn (override with --dir or SHORN_DIR).`;

function parse(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--open') flags.open = true;
    else if (a === '--all') flags.all = true;
    else if (a === '--json') flags.json = true;
    else if (a === '--save') flags.save = true;
    else if (a === '--off') flags.off = true;
    else if (a === '--fix') flags.fix = true;
    else if (a === '--prove') flags.prove = true;
    else if (a === '--yes') flags.yes = true;
    else if (a === '--no-trim') flags.noTrim = true;
    else if (a === '--run') (flags.runs ??= []).push(argv[++i]);
    else if (a === '--dir' || a === '--port' || a === '--step' || a === '--tries' || a === '--times' || a === '--confirm' || a === '--models' || a === '--max-cost' || a === '--limit' || a === '--parallel' || a === '--name' || a === '--monthly' || a === '--budget') flags[a.slice(2)] = argv[++i];
    else if (a.startsWith('--')) throw new Error(`unknown flag ${a}`);
    else pos.push(a);
  }
  return { flags, pos };
}

const ms = (n) => (n < 1000 ? `${Math.round(n)}ms` : `${(n / 1000).toFixed(2)}s`);
const usd = (c) => (c == null ? '-' : c > 0 && c < 0.0001 ? '<$0.0001' : `$${c < 0.01 ? c.toFixed(4) : c.toFixed(2)}`);

// Trace text is untrusted: keep control characters (ANSI escapes) out of the terminal.
const clean = (v) => String(v).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ');
const pretty = (v) => JSON.stringify(v, null, 2).replace(/[\u007f-\u009f]/g, ' ').replace(/^/gm, '  ');

function printTimeline(run) {
  const sum = summarize(run);
  console.log(`${clean(run.name)}  ${run.id}  ${sum.status}`);
  console.log(`${ms(sum.duration)}  ${sum.tokens} tok  ${sum.costLabel}\n`);
  const depth = new Map();
  const rows = run.spans.map((s) => {
    const d = depth.has(s.parent) ? depth.get(s.parent) + 1 : 0;
    depth.set(s.id, d);
    const notes = [
      s.status !== 'ok' && s.status,
      s.replayed && 'cached',
      s.overridden && 'overridden',
      s.partial && 'partial stream',
      s.replayMiss && `ran live: ${s.replayMiss}`,
      s.error?.message && clean(s.error.message).slice(0, 60),
    ].filter(Boolean);
    return [
      String(s.seq),
      `${'  '.repeat(d)}${s.kind} ${clean(s.name)}`,
      s.end && !s.replayed ? ms(s.end - s.start) : '-',
      s.usage ? `${totalTokens(s.usage)} tok` : '',
      typeof s.cost === 'number' ? usd(s.cost) : '',
      notes.join(', '),
    ];
  });
  const width = [0, 1, 2, 3, 4].map((i) => Math.max(0, ...rows.map((r) => r[i].length)));
  for (const r of rows) {
    const cells = width.map((w, i) => (i === 1 ? r[i].padEnd(w) : r[i].padStart(w)));
    console.log([...cells, r[5]].join('  ').trimEnd());
  }
}

function printStep(run, seq) {
  const s = run.spans.find((x) => String(x.seq) === seq);
  if (!s) throw new Error(`no step ${seq} in ${run.id}`);
  console.log(`step ${s.seq}  ${s.kind} ${clean(s.name)}  ${s.status}${s.model ? `  ${clean(s.model)}` : ''}`);
  for (const key of ['input', 'output', 'error', 'attrs']) {
    if (s[key] !== undefined) console.log(`\n${key}:\n${pretty(s[key])}`);
  }
  console.log(`\nreplay from here:\n  trace(${JSON.stringify(run.name)}, agent, { replay: '${run.id}', from: ${s.seq} })`);
}

function money(text, what) {
  const n = Number(text);
  if (text === undefined || !Number.isFinite(n) || n < 0) throw new Error(`${what} must be a number of USD`);
  return n;
}

function plan(dir, [action, ...args], flags) {
  const settings = readSettings();
  if (action === 'set') {
    const [provider, type] = args;
    if (!provider || !['subscription', 'api'].includes(type)) throw new Error('plan set <provider> subscription|api');
    settings.plans[provider] = {
      type,
      ...(flags.name ? { name: flags.name } : {}),
      ...(flags.monthly !== undefined ? { monthly: money(flags.monthly, '--monthly') } : {}),
      ...(flags.budget !== undefined ? { budget: money(flags.budget, '--budget') } : {}),
    };
    writeSettings(settings);
    console.log(`saved ${provider} ${type} to ${configPath()}`);
    if (type === 'subscription') {
      console.log('note: calls made with an API key are billed per token even if you subscribe.\nUse subscription only if your agent runs on the plan itself.');
    }
    return;
  }
  if (action === 'rm') {
    delete settings.plans[args[0]];
    writeSettings(settings);
    return console.log(`removed ${args[0]}`);
  }
  if (action === 'price') {
    const [model, input, output] = args;
    if (!model) throw new Error('plan price <model> <input> <output>');
    settings.prices[model] = { input: money(input, 'input'), output: money(output, 'output') };
    writeSettings(settings);
    return console.log(`saved price for ${model} (applies to new runs)`);
  }
  if (action !== undefined) throw new Error(`unknown plan action "${action}"`);

  const used = monthUsage(loadRuns(dir));
  const providers = [...new Set([...Object.keys(settings.plans), ...Object.keys(used)])];
  if (!providers.length) return console.log('no plans yet, e.g.: shorn plan set anthropic api --budget 20');
  console.log(`this month, runs in ${dir}\n`);
  for (const name of providers) {
    const p = settings.plans[name];
    const u = used[name] ?? { calls: 0, tokens: 0, cost: 0 };
    const what = !p ? 'no plan set'
      : [p.name, p.type, p.monthly !== undefined && `${usd(p.monthly)}/month`, p.budget !== undefined && `budget ${usd(p.budget)}`].filter(Boolean).join(', ');
    console.log(`${clean(name)}: ${clean(what)}`);
    console.log(`  ${u.calls} calls  ${u.tokens} tok  ${usd(u.cost)} at API price`);
    if (p?.type === 'api' && p.budget !== undefined) {
      console.log(u.cost > p.budget ? `  OVER BUDGET by ${usd(u.cost - p.budget)}` : `  ${usd(p.budget - u.cost)} of budget left`);
    }
  }
}

/** Runs you recorded, leaving out the reruns that prune, slim, facts, flaky, check and blame make. */
const ownRuns = (dir) => listRuns(dir).filter((r) => !r.experiment);

/** A check file exports agent(input) and pass(answer, input); name, inputs, freeze are optional. */
async function loadCheck(file) {
  if (!file) throw new Error('give a check file, e.g. examples/agent.js');
  const mod = await import(pathToFileURL(resolve(file)));
  if (typeof mod.agent !== 'function' || typeof mod.pass !== 'function') throw new Error(`${file} must export agent() and pass()`);
  if (unfinished(mod.inputs)) throw new Error(`${file} still has TODO in its questions: fill those in first`);
  // A file can have something else called cases. Those from `shorn learn` all say which set they are in.
  const cases = Array.isArray(mod.cases) && mod.cases.every((c) => c?.set) ? mod.cases : undefined;
  return { ...mod, cases, name: mod.name ?? basename(file).replace(/\.[^.]+$/, '') };
}

async function record(dir, [file, ...inputs]) {
  const check = await loadCheck(file);
  for (const input of inputs.length ? inputs : check.inputs ?? [undefined]) await recordOne(dir, check, input, console.log);
}

async function recordOne(dir, check, input, say) {
  let id;
  const answer = await trace(check.name, (h) => ((id = h.id), check.agent(input)), { dir, meta: { input } });
  const label = input === undefined ? '' : clean(typeof input === 'string' ? input : JSON.stringify(input));
  say(`${id}  ${(await check.pass(answer, input)) ? 'pass' : 'FAIL'}  ${label}`);
  const { spans } = loadRun(dir, id);
  if (!spans.some((s) => s.kind === 'llm')) say('  no model call was recorded. Is your client inside wrap(), or made with recordFetch()?');
  const loose = unwrapped(spans);
  if (loose.length) say(`  ${looseLine(loose)}`);
  return id;
}

function count(value, flag) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${flag} needs a whole number, got "${value}"`);
  return n;
}

/** The latest finished recording of each distinct input: JSON of the input -> run id. */
function recordingsOf(dir, check) {
  const latest = new Map();
  for (const r of ownRuns(dir).filter((r) => r.name === check.name && r.status === 'ok')) {
    const key = JSON.stringify(loadRun(dir, r.id).meta?.input ?? null);
    if (!latest.has(key)) latest.set(key, r.id);
  }
  return latest;
}

/** The runs to work on, and what may still be spent on them. Records each input once if nothing is recorded yet. */
async function runsFor(dir, check, file, flags) {
  const maxCost = flags['max-cost'] === undefined ? LIMITS.maxCost : money(flags['max-cost'], '--max-cost');
  if (flags.runs) return { runs: flags.runs, maxCost };
  const latest = recordingsOf(dir, check);
  // The other questions of a learned check file are kept for --prove, where they have to be new.
  if (check.cases) {
    const own = new Set(check.inputs.map((i) => JSON.stringify(i ?? null)));
    for (const key of latest.keys()) if (!own.has(key)) latest.delete(key);
  }
  if (latest.size) return { runs: [...latest.values()], maxCost };
  if (check.inputs?.length === 0) throw new Error(`inputs is empty in ${file}`);
  // Recording runs every tool for real, so never do that unasked when some of them must not run.
  if (check.freeze?.length) {
    throw new Error(`no recorded runs for "${check.name}". Recording runs its frozen tools (${check.freeze.join(', ')}) for real, so do that yourself:  shorn record ${file}`);
  }
  const say = flags.json ? console.error : console.log;
  say(`no recorded runs for "${check.name}" yet, recording each input once`);
  const runs = [];
  let spent = 0;
  for (const input of check.inputs ?? [undefined]) {
    if (spent >= maxCost) throw new Error(`stopped at the $${maxCost} spending limit while recording`);
    const id = await recordOne(dir, check, input, (line) => say(`  ${line}`));
    spent += summarize(loadRun(dir, id)).cost ?? 0;
    runs.push(id);
  }
  say(spent ? `recording cost ${usd(spent)}\n` : '');
  return { runs, maxCost: Math.max(0, maxCost - spent) };
}

const spentLine = ({ reruns, spent, unpriced }) =>
  [`${reruns} reruns`, (spent > 0 || !unpriced) && `${usd(spent)} of model calls`, unpriced && `${unpriced} model call${unpriced > 1 ? 's' : ''} with no known price`]
    .filter(Boolean).join(', ');

/** Two values on one line each, cut to the part where they start to differ. */
function differing(a, b) {
  const [x, y] = [a, b].map((v) => clean(JSON.stringify(v) ?? 'nothing'));
  let at = 0;
  while (at < x.length && x[at] === y[at]) at++;
  const from = Math.max(0, at - 30);
  return [x, y].map((v) => `${from ? '...' : ''}${v.slice(from, from + 100)}${v.length > from + 100 ? '...' : ''}`);
}

/** Tools that did not answer from the recording. Someone may not have meant them to run. */
function printReal({ realTools = [], unwrapped: loose = [] }) {
  if (realTools.length) console.log('\nthese tools ran for real, not from the recording:');
  for (const t of realTools) {
    console.log(`  ${clean(t.name)}  ${t.calls} time${t.calls > 1 ? 's' : ''} in ${t.runs} run${t.runs > 1 ? 's' : ''}: ${t.reason}`);
    if (t.reason === 'called with something new') {
      const [was, now] = differing(t.recorded, t.input);
      console.log(`    recorded  ${was}\n    now       ${now}`);
    }
    console.log(`    see one:  shorn show ${t.example}`);
  }
  if (realTools.length) console.log('If one of them sends, saves or changes something, list it in freeze.');
  if (loose.length) console.log(`\n${looseLine(loose)}`);
}

const looseLine = (names) => `used without tool(), so tests probably run ${names.length > 1 ? 'them' : 'it'} for real: ${clean(names.join(', '))}`;

/** What a step said: just the text of a model reply, or the whole result of anything else. */
function said(v) {
  const reply = v?.choices?.[0]?.message?.content ?? v?.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('')
    ?? (Array.isArray(v?.content) ? v.content.map((b) => b.text ?? '').join('') : v?.output_text);
  return clean((typeof reply === 'string' && reply ? reply.replace(/\s+/g, ' ') : JSON.stringify(v)) ?? 'nothing').slice(0, 200);
}

function printCulprit(c, indent = '') {
  console.log(`${indent}culprit: step ${c.seq} ${clean(c.name)}${c.sameInput ? ' (same input, different result)' : ''}`);
  console.log(`${indent}  bad:  ${said(c.bad)}\n${indent}  good: ${said(c.good)}`);
}

/** What these runs used, and whether some of it was wasted. */
function printUse({ tokens, repeats, before, moreTokens }, total, indent) {
  if (tokens) {
    const now = Math.round(average(tokens));
    const was = before?.tokens ? `, was ${before.tokens}` : '';
    console.log(`${indent}${now} tok per run${was}${moreTokens ? `: ${Math.round((now / before.tokens - 1) * 100)}% MORE` : ''}`);
  }
  if (repeats) {
    console.log(`${indent}${repeats.runs} of ${total} runs repeated a tool call and got the same result: ${clean(repeats.tools.join(', '))}`);
    console.log(`${indent}  see one:  shorn show ${repeats.example}`);
  }
}

const CHANGES = {
  better: 'better',
  worse: 'worse',
  same: 'no change',
  unclear: 'could be luck, use a higher --times to be sure',
};

async function runFlaky(dir, [file], flags) {
  const check = await loadCheck(file);
  const times = flags.times === undefined ? 5 : count(flags.times, '--times');
  if (!times) throw new Error('--times needs at least 1');
  const { runs, maxCost } = await runsFor(dir, check, file, flags);
  const report = await flaky(check.agent, {
    runs, maxCost, dir, times, pass: check.pass, freeze: check.freeze,
    onRun: (ok, id) => flags.json || console.log(`  ${ok ? 'pass' : 'FAIL'}  ${id}`),
  });
  for (const result of report.inputs) {
    const now = { passed: result.passed.length, total: result.passed.length + result.failed.length };
    if (now.total < times) continue; // stopped early: not a fair result to compare or keep
    const before = lastResult(dir, check.name, result.input);
    if (before) result.before = { ...before, change: compareRates(before, now) };
    saveResult(dir, check.name, result.input, now);
  }
  if (flags.json) return console.log(JSON.stringify(report, null, 2));
  console.log('');
  for (const result of report.inputs) {
    const { input, passed, failed, before, blame: found } = result;
    const total = passed.length + failed.length;
    console.log(`${passed.length} of ${total} passed  ${input === undefined ? '' : clean(typeof input === 'string' ? input : JSON.stringify(input))}`);
    if (before) console.log(`  last time ${before.passed} of ${before.total}: ${CHANGES[before.change]}`);
    printUse({ tokens: result.tokens, repeats: result.repeats }, total, '  ');
    if (found?.culprit) printCulprit(found.culprit, '  ');
    else if (found) console.log(`  no culprit: ${found.reason}`);
    if (failed.length) console.log(`  see a failure:  shorn show ${failed[0]}`);
  }
  console.log(`\n${spentLine(report)}`);
  if (report.stopped) console.log(report.stopped);
  printReal(report);
}

/** A file next to the check file, and how to print its path. */
function beside(file, ending) {
  const path = resolve(file).replace(/\.[^./\\]+$/, '') + ending;
  const near = relative(process.cwd(), path);
  return { path, shown: near.startsWith('..') ? path : near };
}

async function runFacts(dir, [file], flags) {
  const mod = await loadCheck(file);
  const times = flags.times === undefined ? 3 : count(flags.times, '--times');
  if (!times) throw new Error('--times needs at least 1');
  const { runs, maxCost } = await runsFor(dir, mod, file, flags);
  const report = await facts(mod.agent, {
    runs, maxCost, dir, times, pass: mod.pass, freeze: mod.freeze, fix: flags.fix,
    onFix: ({ where }) => flags.json || console.log(`\ntrying an extra instruction ${PLACES[where]}`),
    onRun: (verdict, id) => flags.json || console.log(`  ${verdict.padEnd(7)}  ${id}`),
  });
  if (flags.json) return console.log(JSON.stringify(report, null, 2));
  console.log('');
  let ignored = 0;
  for (const { input, answer, facts: found, unsourced, reason } of report.inputs) {
    if (input !== undefined) console.log(clean(typeof input === 'string' ? input : JSON.stringify(input)));
    if (reason) console.log(`  ${reason}\n`);
    if (answer === undefined) continue;
    console.log(`  answer: ${clean(typeof answer === 'string' ? answer : JSON.stringify(answer)).slice(0, 160)}`);
    for (const f of found) {
      const total = f.follows + f.ignores + f.unclear;
      if (!total) continue; // stopped before its first run
      if (f.ignores) ignored++;
      const verdict = f.ignores ? 'IGNORED' : f.follows ? 'used' : 'unclear';
      console.log(`  ${verdict.padEnd(8)}  ${f.value} from ${clean(f.tools.join(', '))}, changed to ${f.changedTo}: ${
        f.ignores ? `the answer still said ${f.value} in ${f.ignores} of ${total} runs`
        : f.follows ? `the answer followed in ${f.follows} of ${total} runs`
        : 'no run gave a clear answer'}`);
      if (f.example) console.log(`            see one:  shorn show ${f.example}`);
      if (f.accepted) console.log(`  WEAK TEST  pass() also accepts ${f.changedTo}, so it would not notice a wrong ${f.kind}`);
    }
    if (unsourced.length) console.log(`  no source  ${unsourced.join(', ')}: in no tool result, so worked out or made up`);
    if (!found.length && !unsourced.length) console.log('  no number, name or date in this answer came from a tool, so there is nothing to change');
    console.log('');
  }
  if (ignored) console.log('IGNORED means it came from somewhere else: the model\'s memory, or your prompt');
  if (report.fix) printFix(report.fix);
  else if (ignored && !flags.fix) console.log(`to look for an instruction that helps:  shorn facts ${file} --fix`);
  console.log(spentLine(report));
  if (report.stopped) console.log(`${report.stopped}, so not everything was tested`);
  printReal(report);
}

const PLACES = { end: 'at the end of the prompt', system: 'in the system prompt' };

function printFix({ before, tried, best, reason }) {
  if (reason) return console.log(`no fix tried: ${reason}`);
  console.log(`\nthe answer followed the tools in\n  ${before.follows} of ${before.runs} runs with your prompt`);
  for (const t of tried) {
    console.log(`  ${t.follows} of ${t.runs} with an extra instruction ${PLACES[t.where]}${t.passed < t.of ? `, but only ${t.passed} of ${t.of} normal runs passed` : ''}`);
  }
  console.log(best
    ? `\n${best.follows === best.runs ? 'That worked' : 'That helped, but not every time'}. Add this ${PLACES[best.where]}:\n  ${best.text}`
    : '\nno instruction helped. A bigger model may, or take the value from the tool in your own code');
}

/** Lines typed by the user, one for each question. Null when there are no more, as when nobody is there to answer. */
function typing() {
  const input = createInterface({ input: process.stdin });
  const lines = input[Symbol.asyncIterator]();
  return {
    async ask(question) {
      process.stdout.write(question);
      const { value, done } = await lines.next();
      if (done) console.log('');
      return done ? null : value.trim();
    },
    close: () => input.close(),
  };
}

const ruleText = (rule) => (rule.off ? 'switched off' : `at ${rule.keep} lines`);

async function runProve(dir, file, flags) {
  const mod = await loadCheck(file);
  const say = flags.json ? () => {} : console.log;
  if (flags.json && !flags.yes) throw new Error('--json cannot ask before spending, so it needs --yes');
  const limit = flags.limit === undefined ? 0.1 : Number(flags.limit) / 100;
  if (!(limit > 0 && limit < 1)) throw new Error('--limit needs a number of points between 0 and 100');
  const parallel = flags.parallel === undefined ? 4 : count(flags.parallel, '--parallel');
  if (!parallel) throw new Error('--parallel needs at least 1');
  const saved = recordingsOf(dir, mod);
  const all = mod.cases ?? split([...saved.keys()].map((key) => ({ input: JSON.parse(key) })));
  // Without values to look for there is nothing to choose with, so every question can help to prove.
  const cases = all.map((c) => ({ ...c, run: saved.get(JSON.stringify(c.input ?? null)), set: mod.cases ? c.set : 'prove' })).filter((c) => c.run);
  if (cases.length < all.length) say(`${all.length - cases.length} questions have no saved run in ${dir}, so they are left out. Run shorn learn again to get them back`);

  const row = (what, text) => say(`${what.padEnd(12)}${text}`);
  let heading = 'free check';
  const report = await prove(mod.agent, {
    cases, dir, limit, parallel, off: flags.off, pass: mod.pass, freeze: mod.freeze,
    ...(flags['max-cost'] !== undefined ? { maxCost: money(flags['max-cost'], '--max-cost') } : {}),
    onStep: (s) => {
      if (s.verdict === 'free check') {
        row(heading, `${clean(s.name)} ${ruleText(s.rule)} loses the answer in ${s.lost} of ${s.runs} runs`);
        heading = '';
      } else if (s.verdict === 'eased') {
        row('WORSE', `cutting less and trying once more, on new questions: ${Object.entries(s.rules.tools).map(([name, rule]) => `${clean(name)} ${ruleText(rule)}`).join(', ')}`);
      } else if (s.pairs % 20 === 0) row('', `${s.pairs} pairs done`);
    },
    confirm: async ({ pairs, maxCost, live }) => {
      if (live.length) row('careful', `these tools run for real if called with something that is not in the log: ${clean(live.join(', '))}\n${' '.repeat(12)}If one of them sends, pays, saves or deletes something, say no and list it in freeze`);
      row('testing', `up to ${pairs} pairs. It stops at ${usd(maxCost)}, but models without a known price are not counted`);
      if (flags.yes) return true;
      const { ask, close } = typing();
      const answer = await ask(`${' '.repeat(12)}Continue? [y/n] `);
      close();
      return /^y(es)?$/i.test(answer ?? '');
    },
  });
  const last = report.tries.at(-1);
  const good = report.verdict === 'SAFE' && last.cut.tokens < last.original.tokens;
  const { path, shown } = beside(file, '.slim.json');
  if (good) writeFileSync(path, `${JSON.stringify(report.rules, null, 2)}\n`);
  if (flags.json) return console.log(JSON.stringify({ ...report, ...(good ? { saved: path } : {}) }, null, 2));

  say('');
  row(report.verdict, report.reason ?? (report.verdict === 'WORSE' ? 'the cut agent gives fewer good answers'
    : `${Math.round((1 - last.cut.tokens / last.original.tokens) * 100) || 0}% fewer tokens`));
  if (report.verdict === 'SAFE') row('', `95% sure the pass rate drops by less than ${points(limit)}, on questions like these`);
  if (last) {
    row('', `${last.pairs} pairs: original ${last.original.passed} passed, cut ${last.cut.passed} passed`);
    if (report.example) row('', `see a good answer that got lost:  shorn show ${report.example}`);
    const gain = last.original.cost - last.cut.cost;
    row('', `${spentLine(report)}${good && gain > 0 ? `. Saves ${usd(gain * 1000)} per 1,000 runs` : ''}`);
  } else {
    const fits = [0.1, 0.15, 0.2, 0.3].find((l) => pairsNeeded(l) <= cases.filter((c) => c.set === 'prove').length);
    if (pairsNeeded(limit) > cases.filter((c) => c.set === 'prove').length) {
      row('', `nothing was run. Use a log with more questions${fits && fits > limit ? `, or accept a bigger drop: --limit ${fits * 100}` : ''}`);
    }
  }
  printReal(report);
  if (good) {
    printSwitchedOff(report.rules);
    console.log(`\nsaved to ${shown}. ${howToUse(shown)}`);
  } else {
    if (report.verdict === 'SAFE') console.log('\nit did not use fewer tokens, so nothing was saved');
    if (existsSync(path)) console.log(`\n${shown} is from an earlier time, and was not proven now. Delete it if your app should not use it`);
  }
}

// Always said: an answer can pass without a tool that saves or sends something.
function printSwitchedOff(rules) {
  const off = Object.entries(rules.tools).filter(([, r]) => r.off).map(([name]) => clean(name));
  if (off.length) console.log(`\nwith this file these tools no longer run: ${off.join(', ')}\nIf one of them saves, sends or changes anything, list it in freeze and run this again.`);
}

const howToUse = (shown) => `To use it, add this where your app starts:\n  useSlim('${shown}');   // import { useSlim } from 'getshorn'`;

async function runSlim(dir, [file], flags) {
  if (flags.prove) return runProve(dir, file, flags);
  const mod = await loadCheck(file);
  const times = flags.times === undefined ? 5 : count(flags.times, '--times');
  if (!times) throw new Error('--times needs at least 1');
  const say = flags.json ? () => {} : console.log;
  const { runs, maxCost } = await runsFor(dir, mod, file, flags);
  const report = await slim(mod.agent, {
    runs, maxCost, dir, times, pass: mod.pass, freeze: mod.freeze, off: flags.off,
    onStep: ({ verdict, name, keep, runs, passed }) => say(`  ${verdict.padEnd(11)}  ${
      verdict === 'eased' ? `only ${passed} of ${runs} passed: cutting less, ${runs} fresh runs`
      : verdict === 'not needed' ? `tool ${clean(name)}: switched off`
      : runs ? `${runs} fresh runs`
      : `tool ${clean(name)}${keep ? `: the best ${keep} lines or items are enough` : verdict === 'untested' ? ': the agent did not use it this time' : ': the answer breaks when it is cut'}`}`),
  });
  const { path, shown } = beside(file, '.slim.json');
  if (report.ok) writeFileSync(path, `${JSON.stringify(report.rules, null, 2)}\n`);
  if (flags.json) return console.log(JSON.stringify(report, null, 2));
  console.log('');
  const { before, after } = report;
  if (after) {
    const row = (what, r) => console.log(`${what}  ${r.passed} of ${r.runs} passed  ${Math.round(r.tokens)} tok per run${r.cost ? `  ${usd(r.cost)}` : ''}`);
    row('before', before);
    row('after ', after);
    if (after.tokens < before.tokens) console.log(`${Math.round((1 - after.tokens / before.tokens) * 100)}% fewer tokens`);
  }
  console.log(spentLine(report));
  printReal(report);
  if (report.ok) printSwitchedOff(report.rules);
  if (report.ok) console.log(`\nit passed a quick test, which is not proof: for that, use  shorn slim ${file} --prove\nsaved to ${shown}. ${howToUse(shown)}`);
  else if (report.reason) console.log(report.reason);
  else if (report.stopped) console.log(`${report.stopped}, nothing saved`);
  else if (after.passed < before.passed) console.log('it passed less often than before, so nothing was saved. If that looks like luck, use a higher --times');
  else console.log('it did not use fewer tokens, so nothing was saved. An agent that gets less may take more steps');
}

/** Exit codes: 0 fine, 1 the agent got worse, 2 could not tell. */
async function runCheck(dir, [file], flags) {
  let done = false;
  process.on('exit', () => {
    if (done || process.exitCode) return;
    console.error('your code called process.exit(), so this check did not finish');
    process.exitCode = 2; // 0 would look like a passed check
  });
  const mod = await loadCheck(file);
  if (mod.inputs?.length === 0) throw new Error(`inputs is empty in ${file}, so there is nothing to check`);
  const times = flags.times === undefined ? 5 : count(flags.times, '--times');
  if (!times) throw new Error('--times needs at least 1');
  const { path: baselineFile, shown } = beside(file, '.baseline.json');
  const baseline = flags.save ? null : readBaseline(baselineFile);
  const inputs = mod.inputs ?? [undefined];
  const known = new Set(baseline?.map((r) => JSON.stringify(r.input ?? null)));
  // A build that quietly made its own baseline would always pass.
  if (process.env.CI && !flags.save && inputs.some((i) => !known.has(JSON.stringify(i ?? null)))) {
    throw new Error(`${baseline ? `${shown} is missing some inputs` : `no baseline at ${shown}`}: run  shorn check ${file}  on your machine and commit that file`);
  }
  const say = flags.json ? () => {} : console.log;
  const recordings = recordingsOf(dir, mod);
  if (mod.freeze?.length && inputs.some((i) => !recordings.has(JSON.stringify(i ?? null)))) {
    console.error(`note: no recording for some inputs, so there frozen tools (${mod.freeze.join(', ')}) return null`);
  }
  const report = await check(mod.agent, {
    inputs, baseline, times, dir, name: mod.name, pass: mod.pass, freeze: mod.freeze, recordings,
    onRun: (ok, id) => say(`  ${ok ? 'pass' : 'FAIL'}  ${id}`),
    ...(flags['max-cost'] !== undefined ? { maxCost: money(flags['max-cost'], '--max-cost') } : {}),
  });

  const fresh = report.inputs.filter((r) => r.change === 'new');
  const save = !report.stopped && fresh.length > 0;
  if (save) writeBaseline(baselineFile, [...(baseline ?? []), ...fresh]);
  process.exitCode = report.worse ? 1 : report.stopped ? 2 : 0;
  done = true;
  if (flags.json) return console.log(JSON.stringify(report, null, 2));

  console.log('');
  for (const result of report.inputs) {
    const { input, passed, total, before, change, failed } = result;
    const was = before ? `, was ${before.passed} of ${before.total}` : '';
    const label = input === undefined ? '' : `  ${clean(typeof input === 'string' ? input : JSON.stringify(input))}`;
    console.log(`${change === 'worse' ? 'WORSE' : change === 'new' ? 'new  ' : 'ok   '}  ${passed} of ${total} passed${was}${label}`);
    if (change === 'unclear' && passed / total < before.passed / before.total) console.log('       lower, but could be luck');
    if (change === 'new' && !passed) console.log('       never passes, so check cannot notice it getting worse');
    printUse(result, total, '       ');
    if (failed.length) console.log(`       see a failure:  shorn show ${failed[0]}`);
  }
  const { overall } = report;
  if (overall?.change === 'worse' && !report.inputs.some((r) => r.change === 'worse')) {
    console.log(`WORSE  ${overall.now.passed} of ${overall.now.total} passed over all inputs, was ${overall.before.passed} of ${overall.before.total}`);
  }
  console.log(`\n${spentLine(report)}`);
  if (report.stopped) console.log(`${report.stopped}, so not every input was checked`);
  if (save) console.log(`saved to ${shown}: commit it, later checks compare with it`);
  else if (report.worse) console.log(`the agent got worse. If you meant that, accept it with --save`);
  else if (!report.stopped) console.log(`not worse${overall?.change === 'better' ? ', in fact better: --save makes this the new baseline' : ''}${report.inputs.some((r) => r.moreTokens) ? ', but it uses more tokens' : ''}`);
}

/** The part of a big result that was enough, for each input. */
function printEnough(s) {
  for (const { input, output } of s.enough) {
    const text = clean(typeof output === 'string' ? output : JSON.stringify(output)).replace(/\s+/g, ' ').trim();
    const label = input === undefined ? '' : `${clean(typeof input === 'string' ? input : JSON.stringify(input)).slice(0, 60)}  `;
    console.log(`               ${label}-> ${text.length > 160 ? `${text.slice(0, 160)}...` : text || '(nothing)'}`);
  }
}

/** What to do after a check file was written. First of all, the agent's calls have to be seen. */
function printNext(agentFile, { agent, unwrapped: notRecorded, aiSdk, commonjs, recorded }, rest) {
  const steps = [];
  if (notRecorded?.length || (agent && !recorded)) {
    const where = notRecorded.map(({ line, code }) => `\n       ${clean(agentFile)}:${line}  ${clean(code).slice(0, 100)}`).join('');
    const load = (names) => (commonjs ? `const { ${names.replace(' as ', ': ')} } = require('getshorn');` : `import { ${names} } from 'getshorn';`);
    steps.push(`in ${clean(agentFile)}, let shorn see your model calls and tools:${where}
${aiSdk ? `       ${load('recordFetch, tool as record')}
       const openai = createOpenAI({ fetch: recordFetch() });   // or createAnthropic, and so on
       execute: record('search', async (input) => ...)          // in each tool`
      : `       ${load('tool, wrap')}
       const client = wrap(...);                         // put your client inside
       const search = tool('search', async (query) => ...);   // and each tool`}`);
  }
  steps.push(...rest);
  console.log(`\nnext:\n${steps.map((s, i) => `  ${i + 1}. ${s}`).join('\n')}`);
}

/** Asks about ten examples, and returns the cases that are left. */
async function confirmCases(cases) {
  const usable = cases.filter((c) => c.must.length);
  // Spread over all of them, and filled up with questions where no value was found.
  const some = usable.length > 10 ? Array.from({ length: 10 }, (_, i) => usable[Math.floor((i * usable.length) / 10)])
    : [...usable, ...cases.filter((c) => !c.must.length)].slice(0, 10);
  const { ask, close } = typing();
  const next = async (question) => {
    const answer = await ask(question);
    if (answer === null) throw new Error('no answer, so nothing was written');
    return answer;
  };
  const short = (v) => clean(typeof v === 'string' ? v : JSON.stringify(v)).slice(0, 300);
  const out = new Set();
  const typed = new Map();
  try {
    for (const [i, c] of some.entries()) {
      console.log(`\nIs this answer right?  (${i + 1} of ${some.length})\n  Q: ${short(c.input)}\n  A: ${short(c.answer)}\n  must contain: ${clean(c.must.join(' | ')) || 'nothing found, so it is not used unless you edit it'}`);
      let reply = '';
      while (!/^[ynes]$/i.test(reply)) reply = await next('  [y] yes   [n] wrong answer   [e] edit   [s] skip  ');
      if (/n/i.test(reply)) out.add(c);
      if (/e/i.test(reply)) {
        const values = (await next('  must contain, with | between values: ')).split('|').map((v) => v.trim()).filter(Boolean);
        if (values.length) typed.set(c, values);
      }
    }
  } finally {
    close();
  }
  if (out.size) console.log(`\n${out.size} of these ${some.length} answers were wrong, so expect some among the others too. Mark those with "ok": false in the log`);
  return cases.filter((c) => !out.has(c)).map((c) => ({ ...c, must: typed.get(c) ?? c.must }));
}

/** These hold what users asked, so keep them out of git. */
function keepPrivate(paths) {
  const near = paths.map((p) => `${relative(process.cwd(), p).replaceAll('\\', '/')}${p === paths[0] ? '/' : ''}`).filter((p) => !p.startsWith('..'));
  if (!existsSync('.git') && !existsSync('.gitignore')) return console.log(`${near.join(', ')} hold what your users asked: keep them out of git`);
  const old = existsSync('.gitignore') ? readFileSync('.gitignore', 'utf8') : '';
  const add = near.filter((line) => !old.split(/\r?\n/).includes(line));
  if (!add.length) return;
  appendFileSync('.gitignore', `${old && !old.endsWith('\n') ? '\n' : ''}${add.join('\n')}\n`);
  console.log(`added to .gitignore, because they hold what your users asked: ${add.join(', ')}`);
}

async function runLearn(dir, [logFile, agentFile]) {
  if (!logFile || !agentFile) throw new Error('learn <log.jsonl> <agent.js>');
  const { runs, broken, unanswered, wrong, longer, failed } = readLog(readFileSync(logFile, 'utf8'));
  const left = [[broken, 'not a run'], [unanswered, 'no answer'], [wrong, 'marked as wrong'], [longer, 'with more than one question'], [failed, 'with a failed tool call']].filter(([n]) => n);
  const skipped = broken + unanswered + wrong + longer + failed;
  console.log(`${runs.length + skipped} runs read${left.length ? `, ${skipped} skipped (${left.map(([n, why]) => `${n} ${why}`).join(', ')})` : ''}`);
  if (!runs.length) throw new Error(`no runs to learn from in ${logFile}. Each line must look like {"input": "...", "answer": "...", "tools": [{"name": "...", "input": [...], "output": "..."}]}, or hold the messages of one chat with Claude or OpenAI: {"messages": [...]}`);

  const casesName = 'check.cases.json';
  if (existsSync(casesName)) throw new Error(`${casesName} already exists, so nothing was written`);
  const tools = [...new Set(runs.flatMap((r) => r.tools ?? []).map((t) => clean(t.name).replace(/[\u2028\u2029]/g, ' ')))]; // these also end a line of JavaScript
  const made = prepare({ agentFile, cases: casesName, tools });
  const found = casesFrom(runs);
  const empty = found.filter((c) => !c.must.length).length;
  console.log(`${found.length} different questions${empty ? `. ${empty} have no number, name or date from a tool in the answer, so they are not used until you fill in what it must contain` : ''}`);

  const cases = split(await confirmCases(found));
  const usable = cases.filter((c) => c.must.length);
  if (!usable.length) throw new Error('no questions left, so nothing was written');
  console.log('');
  keepPrivate([dir, resolve(casesName), resolve(logFile)]);
  for (const c of cases) await saveRun(dir, basename(made.file).replace(/\.[^.]+$/, ''), c);
  writeFileSync(casesName, casesFile(cases), { flag: 'wx' });
  made.write();
  const proving = usable.filter((c) => c.set === 'prove').length;
  console.log(`wrote ${made.file} and ${casesName}: ${usable.length - proving} questions to choose cuts, ${proving} to prove them`);
  const needed = pairsNeeded(0.1);
  if (proving < needed) console.log(`that is too few to prove a cut with the usual limit of 10 points, which takes ${needed}`);
  printNext(agentFile, made, [
    `in ${made.file}, list tools that send, pay, save or delete something in freeze. Your log has: ${tools.join(', ') || 'no tools'}`,
    `shorn slim ${made.file} --prove`,
  ]);
}

function runInit([agentFile]) {
  const made = init({ agentFile });
  const { file, agent, others } = made;
  console.log(`wrote ${file}${agent ? `, using ${agent === 'default' ? 'the default export' : `${clean(agent)}()`} from ${clean(agentFile)}` : ''}`);
  if (others?.length) console.log(`  it also exports ${clean(others.join(', '))}: if one of those is your agent, change the first line`);
  printNext(agentFile, made, [
    `fill in the TODOs in ${file}, and list tools that send or save something in freeze`,
    `shorn record ${file}\n       runs your agent for real, once per question`,
    `shorn audit ${file}`,
  ]);
  console.log('\nRuns are saved in .shorn/ with your prompts in them: add it to .gitignore.');
}

/** flaky, facts and slim --off in one go, sharing one spending limit. Writes nothing next to your code. */
async function runAudit(dir, [file], flags) {
  const mod = await loadCheck(file);
  const times = flags.times === undefined ? 3 : count(flags.times, '--times');
  if (!times) throw new Error('--times needs at least 1');
  const { runs, maxCost } = await runsFor(dir, mod, file, flags);
  const say = flags.json ? () => {} : console.log;
  const total = { reruns: 0, spent: 0, unpriced: 0 };
  const real = new Map();
  const loose = new Set();
  const shared = { runs, dir, times, pass: mod.pass, freeze: mod.freeze };
  const part = async (what, run, options = {}) => {
    say(what);
    const report = await run(mod.agent, { ...shared, ...options, maxCost: Math.max(0, maxCost - total.spent) });
    for (const key of Object.keys(total)) total[key] += report[key];
    for (const t of report.realTools ?? []) {
      const before = real.get(t.name);
      real.set(t.name, before ? { ...before, calls: before.calls + t.calls, runs: before.runs + t.runs } : t);
    }
    for (const name of report.unwrapped ?? []) loose.add(name);
    return report;
  };

  const reliable = await part(`1/3  running each input ${times} times`, flaky);
  const passed = reliable.inputs.reduce((n, r) => n + r.passed.length, 0);
  const all = reliable.inputs.reduce((n, r) => n + r.passed.length + r.failed.length, 0);
  // Without a good answer there is nothing for the other two to compare with.
  const go = passed > 0 && !reliable.stopped;
  const used = go ? await part('2/3  changing what the tools return, to see if the answers follow', facts) : null;
  const smaller = go && !used.stopped ? await part('3/3  trying with shorter results and fewer tools', slim, { off: true }) : null;
  if (flags.json) return console.log(JSON.stringify({ flaky: reliable, facts: used, slim: smaller, ...total }, null, 2));

  const todo = [];
  const row = (what, result) => console.log(`${what.padEnd(12)}${result}`);
  console.log('');
  row('reliable', `${passed} of ${all} runs passed`);
  if (passed < all) todo.push([go ? `it fails ${all - passed} of ${all} times. Find the step that makes the difference:` : `it did not pass once in ${all} runs. Look at one:`,
    go ? `shorn flaky ${file}` : `shorn show ${reliable.inputs.find((r) => r.failed.length)?.failed[0]}`]);
  const repeated = reliable.inputs.find((r) => r.repeats)?.repeats;
  if (repeated) todo.push([`it repeats a tool call and gets the same result (${clean(repeated.tools.join(', '))}). See one:`, `shorn show ${repeated.example}`]);

  if (used) {
    const values = used.inputs.flatMap((r) => r.facts).filter((f) => f.follows + f.ignores + f.unclear);
    const ignored = values.filter((f) => f.ignores);
    const weak = values.filter((f) => f.accepted);
    row('uses tools', values.length ? `${values.filter((f) => f.follows && !f.ignores).length} of ${values.length} values in the answers followed the tools` : 'not tested: no number, name or date in the answers came from a tool');
    if (ignored.length) todo.push([`it does not always use its tools for ${clean(ignored.map((f) => f.value).join(', '))}. Look for an instruction that helps:`, `shorn facts ${file} --fix`]);
    if (weak.length) todo.push([`pass() also accepts wrong values for ${clean(weak.map((f) => f.value).join(', '))}. Make it stricter in ${file}`]);
  }
  if (smaller) {
    const { before, after, ok, rules } = smaller;
    const off = Object.keys(rules.tools).filter((name) => rules.tools[name].off);
    row('tokens', ok ? `${Math.round(before.tokens)} per run, and ${Math.round(after.tokens)} would do (${Math.round((1 - after.tokens / before.tokens) * 100)}% fewer)` : 'nothing to cut');
    if (ok) todo.push([`save those tokens${off.length ? `, without ${clean(off.join(', '))}` : ''}:`, `shorn slim ${file}${off.length ? ' --off' : ''}`]);
  }
  const stopped = [reliable, used, smaller].find((r) => r?.stopped)?.stopped;
  console.log(todo.length ? '\nwhat to do:' : stopped || real.size || loose.size ? '' : '\nnothing to fix');
  todo.forEach(([what, command], i) => console.log(`  ${i + 1}. ${what}${command ? `\n       ${command}` : ''}`));
  console.log(`\n${spentLine(total)}`);
  if (stopped) console.log(`${stopped}, so not everything was checked`);
  printReal({ realTools: [...real.values()], unwrapped: [...loose] });
}

async function runPrune(dir, [file], flags) {
  const check = await loadCheck(file);
  const { runs, maxCost } = await runsFor(dir, check, file, flags);
  const say = flags.json ? () => {} : console.log;
  say(`testing ${check.name} on ${runs.length} input${runs.length > 1 ? 's' : ''}\n`);
  const report = await prune(check.agent, {
    runs, maxCost, dir, pass: check.pass, freeze: check.freeze, trim: !flags.noTrim,
    tries: Number(flags.tries) || 1,
    models: flags.models?.split(',') ?? check.models,
    ...(flags.confirm !== undefined ? { confirm: count(flags.confirm, '--confirm') } : {}),
    onStep: (s) => {
      say(`  ${(s.repeated ? 'repeated' : s.verdict).padEnd(11)}  ${describeStep(s)}`);
      if (s.verdict === 'too big' && !flags.json) printEnough(s);
    },
  });
  if (flags.json) return console.log(JSON.stringify(report, null, 2));
  if (report.reason) {
    console.log(report.reason);
    return printReal(report);
  }
  const { before, removable, trimmed, cheaper, saved } = report;
  const amount = ({ tokens, cost }) => [
    tokens >= 1 && `${Math.round(tokens)} tok`,
    cost > 0 && `${usd(cost)} (${Math.round((cost / before.cost) * 100)}%)`,
  ];
  const line = (what, items, parts) => {
    if (items.length) console.log(`  ${what.padEnd(28)}  ${parts.filter(Boolean).join(', ') || 'no measurable saving'}`);
  };
  console.log(`\nsaves per run${before.cost ? `, of ${usd(before.cost)}` : ''}:`);
  line(`drop ${removable.length} unneeded`, removable, [saved.ms > 0 && ms(saved.ms), ...amount(saved.drop ?? {})]);
  line(`trim ${trimmed.length} big result${trimmed.length > 1 ? 's' : ''}, up to`, trimmed, amount(saved.trim ?? {}));
  line(`cheaper model for ${cheaper.length}`, cheaper, amount(saved.models ?? {}));
  if (!removable.length && !trimmed.length && !cheaper.length) console.log('  nothing to cut');
  console.log('');
  if (report.confirmed) {
    const { runs: total, passed, applied, original } = report.confirmed;
    console.log(`final check: with all cuts, ${passed} of ${total} fresh runs passed`);
    if (applied < total) console.log(`only ${applied} of ${total} reached every cut: the agent takes a different path each time, so trust this less`);
    if (original !== undefined) {
      console.log(original > passed
        ? `the original agent passed ${original} of ${total}: these cuts make it less reliable`
        : `the original agent passed ${original} of ${total}: it is no more reliable than the cut one`);
    }
  }
  console.log(spentLine(report));
  printReal(report);
  if (report.stopped) console.log(report.stopped);
  else if (trimmed.length || removable.some((x) => x.kind === 'tool')) console.log(`\nto cut tool results without changing your code:  shorn slim ${file} --off`);
}

function describeStep(s) {
  if (s.verdict === 'final check') return `${s.runs} fresh runs with all cuts`;
  const name = clean(`${s.kind} ${s.name}${s.key.endsWith('#1') ? '' : ` ${s.key.slice(s.key.lastIndexOf('#'))}`}`);
  if (s.verdict === 'trimming') return `${name}: finding how much of its result is used`;
  if (s.verdict === 'too big') return `${name}: ${Math.max(1, Math.round(s.used * 100))}% of its result was enough`;
  if (s.verdict === 'cheaper ok') return `${name}: ${s.to} instead of ${s.from}`;
  if (s.verdict === 'needs more') return `${name}: ${s.to} is not enough`;
  if (s.verdict === 'error') return `${name}: ${s.to ?? 'a model call'} failed: ${clean(s.error ?? 'unknown error').slice(0, 100)}`;
  if (s.repeated) return `${name}: same call and result as earlier in the run, so tell the model not to repeat it`;
  if (s.extraSteps) return `${name}: without it the agent takes extra steps`;
  return name;
}

async function runBlame(dir, [file, good, bad], flags) {
  const check = await loadCheck(file);
  if (!good || !bad) throw new Error('blame <check.js> <goodRun> <badRun>');
  const report = await blame(check.agent, { good, bad, dir, pass: check.pass, freeze: check.freeze, tries: Number(flags.tries) || 1 });
  for (const t of report.tried) console.log(`swap step ${t.seq} ${clean(t.name)}: ${t.fixes ? 'fixes it' : t.lucky ? 'passes, but so do later steps without it' : 'still broken'}`);
  if (report.culprit) {
    console.log('');
    printCulprit(report.culprit);
  } else console.log(report.reason);
  printReal(report);
}

function search(dir, text) {
  const needle = text.toLowerCase();
  let hits = 0;
  for (const { id } of listRuns(dir)) {
    for (const s of loadRun(dir, id).spans) {
      for (const key of ['name', 'input', 'output', 'error', 'attrs']) {
        if (s[key] === undefined) continue;
        const hay = typeof s[key] === 'string' ? s[key] : JSON.stringify(s[key]);
        const at = hay.toLowerCase().indexOf(needle);
        if (at < 0) continue;
        const around = hay.slice(Math.max(0, at - 30), at + needle.length + 30);
        console.log(`${id}  step ${s.seq}  ${s.kind} ${clean(s.name)}  ${key}: ${clean(around)}`);
        hits++;
        break;
      }
    }
  }
  if (!hits) console.log(`no matches in ${dir}`);
}

function openBrowser(url) {
  const [cmd, args] =
    process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : ['xdg-open', [url]];
  spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '-h' || cmd === '--help') return console.log(USAGE);
  if (cmd === '-v' || cmd === '--version') return console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  const { flags, pos } = parse(rest);
  const dir = resolve(flags.dir || defaultDir());

  if (cmd === 'ls') {
    const runs = flags.all ? listRuns(dir) : ownRuns(dir);
    if (!runs.length) return console.log(`no runs in ${dir}`);
    for (const r of runs) {
      console.log(
        [r.id.padEnd(18), r.status.padEnd(11), String(r.spans).padStart(3) + ' spans', ms(r.duration).padStart(8),
         String(r.tokens).padStart(7) + ' tok', r.costLabel.padStart(8), r.name].join('  '),
      );
    }
    return;
  }

  if (cmd === 'show') {
    const id = pos[0] ?? ownRuns(dir)[0]?.id;
    if (!id) return console.log(`no runs in ${dir}`);
    const run = loadRun(dir, id);
    if (!run) throw new Error(`run not found: ${id}`);
    return flags.step === undefined ? printTimeline(run) : printStep(run, flags.step);
  }

  if (cmd === 'record') return record(dir, pos);
  if (cmd === 'init') return runInit(pos);
  if (cmd === 'learn') return runLearn(dir, pos);
  if (cmd === 'audit') return runAudit(dir, pos, flags);
  if (cmd === 'prune') return runPrune(dir, pos, flags);
  if (cmd === 'slim') return runSlim(dir, pos, flags);
  if (cmd === 'facts') return runFacts(dir, pos, flags);
  if (cmd === 'flaky') return runFlaky(dir, pos, flags);
  if (cmd === 'check') return runCheck(dir, pos, flags);
  if (cmd === 'blame') return runBlame(dir, pos, flags);

  if (cmd === 'plan') return plan(dir, pos, flags);

  if (cmd === 'search') {
    if (!pos.length) throw new Error('search needs some text');
    return search(dir, pos.join(' '));
  }

  if (cmd === 'diff') {
    if (pos.length !== 2) throw new Error('diff needs two run ids');
    const [a, b] = pos.map((id) => loadRun(dir, id) ?? (() => { throw new Error(`run not found: ${id}`); })());
    const d = diffRuns(a, b);
    const mark = { same: ' ', changed: '~', added: '+', removed: '-' };
    for (const [i, r] of d.rows.entries()) {
      const s = r.b || r.a;
      const extra = r.changes.length ? `  (${r.changes.join(', ')})` : '';
      console.log(`${mark[r.status]} ${String(i).padStart(2)}  ${s.kind.padEnd(5)} ${s.name}${extra}`);
    }
    console.log(
      d.firstDivergence < 0 ? '\nruns are identical' : `\nfirst divergence at row ${d.firstDivergence}`,
    );
    console.log(`tokens ${d.totals.a.tokens} -> ${d.totals.b.tokens}   cost ${d.totals.a.costLabel} -> ${d.totals.b.costLabel}`);
    return;
  }

  if (cmd === 'ui') {
    const port = flags.port ? Number(flags.port) : 7777;
    const server = createServer({ dir });
    server.on('error', (e) => {
      console.error(e.code === 'EADDRINUSE' ? `port ${port} in use; try --port` : e.message);
      process.exit(1);
    });
    server.listen(port, '127.0.0.1', () => {
      const url = `http://localhost:${port}`;
      console.log(`shorn viewer: ${url}\nreading traces from ${dir}`);
      if (flags.open) openBrowser(url);
    });
    return;
  }

  throw new Error(`unknown command "${cmd}"\n\n${USAGE}`);
}

try {
  await main();
} catch (err) {
  console.error(err.message);
  process.exit(process.argv[2] === 'check' ? 2 : 1); // for check, 1 means "got worse"
}
