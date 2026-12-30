#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { defaultDir, listRuns, loadRun, summarize } from './store.js';
import { totalTokens } from './usage.js';
import { diffRuns } from './diff.js';
import { createServer } from './server.js';

const USAGE = `tracewright: local debugger for LLM agent runs

  tracewright ui [--dir <path>] [--port <n>] [--open]   start the viewer
  tracewright ls [--dir <path>]                          list recorded runs
  tracewright show [run] [--step <n>] [--dir <path>]     timeline of a run (default: latest)
  tracewright search <text> [--dir <path>]               find steps mentioning text
  tracewright diff <runA> <runB> [--dir <path>]          compare two runs

Traces live in ./.tracewright (override with --dir or TRACEWRIGHT_DIR).`;

function parse(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--open') flags.open = true;
    else if (a === '--dir' || a === '--port' || a === '--step') flags[a.slice(2)] = argv[++i];
    else if (a.startsWith('--')) throw new Error(`unknown flag ${a}`);
    else pos.push(a);
  }
  return { flags, pos };
}

const ms = (n) => (n < 1000 ? `${Math.round(n)}ms` : `${(n / 1000).toFixed(2)}s`);
const usd = (c) => (c == null ? '-' : `$${c < 0.01 ? c.toFixed(4) : c.toFixed(2)}`);

// Trace text is untrusted: keep control characters (ANSI escapes) out of the terminal.
const clean = (v) => String(v).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ');
const pretty = (v) => JSON.stringify(v, null, 2).replace(/[\u007f-\u009f]/g, ' ').replace(/^/gm, '  ');

function printTimeline(run) {
  const sum = summarize(run);
  console.log(`${clean(run.name)}  ${run.id}  ${sum.status}`);
  console.log(`${ms(sum.duration)}  ${sum.tokens} tok  ${usd(sum.cost)}\n`);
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

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '-h' || cmd === '--help') return console.log(USAGE);
  const { flags, pos } = parse(rest);
  const dir = resolve(flags.dir || defaultDir());

  if (cmd === 'ls') {
    const runs = listRuns(dir);
    if (!runs.length) return console.log(`no runs in ${dir}`);
    for (const r of runs) {
      console.log(
        [r.id.padEnd(18), r.status.padEnd(11), String(r.spans).padStart(3) + ' spans', ms(r.duration).padStart(8),
         String(r.tokens).padStart(7) + ' tok', usd(r.cost).padStart(8), r.name].join('  '),
      );
    }
    return;
  }

  if (cmd === 'show') {
    const id = pos[0] ?? listRuns(dir)[0]?.id;
    if (!id) return console.log(`no runs in ${dir}`);
    const run = loadRun(dir, id);
    if (!run) throw new Error(`run not found: ${id}`);
    return flags.step === undefined ? printTimeline(run) : printStep(run, flags.step);
  }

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
    console.log(`tokens ${d.totals.a.tokens} -> ${d.totals.b.tokens}   cost ${usd(d.totals.a.cost)} -> ${usd(d.totals.b.cost)}`);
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
      console.log(`tracewright viewer: ${url}\nreading traces from ${dir}`);
      if (flags.open) openBrowser(url);
    });
    return;
  }

  throw new Error(`unknown command "${cmd}"\n\n${USAGE}`);
}

try {
  main();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
