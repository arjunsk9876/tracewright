#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { defaultDir, listRuns, loadRun } from './store.js';
import { diffRuns } from './diff.js';
import { createServer } from './server.js';

const USAGE = `tracewright: local debugger for LLM agent runs

  tracewright ui [--dir <path>] [--port <n>] [--open]   start the viewer
  tracewright ls [--dir <path>]                          list recorded runs
  tracewright diff <runA> <runB> [--dir <path>]          compare two runs

Traces live in ./.tracewright (override with --dir or TRACEWRIGHT_DIR).`;

function parse(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--open') flags.open = true;
    else if (a === '--dir' || a === '--port') flags[a.slice(2)] = argv[++i];
    else if (a.startsWith('--')) throw new Error(`unknown flag ${a}`);
    else pos.push(a);
  }
  return { flags, pos };
}

const ms = (n) => (n < 1000 ? `${Math.round(n)}ms` : `${(n / 1000).toFixed(2)}s`);
const usd = (c) => (c == null ? '-' : `$${c < 0.01 ? c.toFixed(4) : c.toFixed(2)}`);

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
        [r.id.padEnd(18), r.status.padEnd(8), String(r.spans).padStart(3) + ' spans', ms(r.duration).padStart(8),
         String(r.tokens).padStart(7) + ' tok', usd(r.cost).padStart(8), r.name].join('  '),
      );
    }
    return;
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
