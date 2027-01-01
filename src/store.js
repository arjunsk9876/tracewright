import { mkdirSync, appendFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { totalTokens } from './usage.js';
import { readSettings, costUnderPlans } from './plans.js';

export const ID_RE = /^[\w.-]+$/;

export function defaultDir() {
  if (process.env.SHORN_DIR) return process.env.SHORN_DIR;
  const [dir, old] = ['.shorn', '.tracewright'].map((name) => join(process.cwd(), name));
  return !existsSync(dir) && existsSync(old) ? old : dir; // shorn was called tracewright at first
}

const runsDir = (dir) => join(dir, 'runs');

export function appendEvent(dir, runId, event) {
  mkdirSync(runsDir(dir), { recursive: true });
  appendFileSync(join(runsDir(dir), `${runId}.jsonl`), JSON.stringify(event) + '\n');
}

/** Load one run from its JSONL file. Returns null if missing. */
export function loadRun(dir, id) {
  if (!ID_RE.test(id)) throw new Error(`invalid run id: ${id}`);
  const file = join(runsDir(dir), `${id}.jsonl`);
  if (!existsSync(file)) return null;
  const run = {
    id,
    name: id,
    start: 0,
    end: null,
    status: 'running',
    error: null,
    meta: {},
    replayOf: null,
    from: null,
    spans: [],
  };
  const spans = new Map();
  let pid = null;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue; // tolerate a torn last line while a run is still writing
    }
    if (ev.t === 'run') {
      run.name = ev.name;
      run.start = ev.start;
      run.meta = ev.meta || {};
      run.replayOf = ev.replayOf ?? null;
      run.from = ev.from ?? null;
      pid = ev.pid ?? null;
    } else if (ev.t === 'span_start') {
      if (!spans.has(ev.id)) spans.set(ev.id, { ...ev, t: 'span', status: 'running', end: null });
    } else if (ev.t === 'span') {
      spans.set(ev.id, { ...spans.get(ev.id), ...ev });
    } else if (ev.t === 'run_end') {
      run.end = ev.end;
      run.status = ev.status;
      run.error = ev.error || null;
    }
  }
  run.spans = [...spans.values()].sort((a, b) => a.seq - b.seq);
  // No run_end and the recording process is gone: it was killed or crashed.
  if (run.status === 'running' && pid && !isAlive(pid)) {
    run.status = 'interrupted';
    run.end = Math.max(run.start, ...run.spans.map((s) => s.end ?? s.start));
    for (const s of run.spans) {
      if (s.status !== 'running') continue;
      s.status = 'interrupted';
      s.end = run.end;
    }
  }
  return run;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

export function summarize(run, plans = readSettings().plans) {
  let tokens = 0;
  let cost = 0;
  let hasCost = false;
  let errors = 0;
  let lastEnd = run.start;
  for (const s of run.spans) {
    tokens += totalTokens(s.usage);
    if (typeof s.cost === 'number') {
      cost += s.cost;
      hasCost = true;
    }
    if (s.status === 'error') errors++;
    if (s.end > lastEnd) lastEnd = s.end;
  }
  return {
    id: run.id,
    name: run.name,
    start: run.start,
    duration: (run.end ?? (run.status === 'running' ? Date.now() : lastEnd)) - run.start,
    status: run.status,
    error: run.error,
    replayOf: run.replayOf,
    spans: run.spans.length,
    tokens,
    cost: hasCost ? cost : null,
    errors,
    costLabel: costUnderPlans(run.spans, plans).label,
    experiment: run.meta?.prune ? 'prune' : run.meta?.blame ? 'blame' : run.meta?.flaky ? 'flaky' : run.meta?.check ? 'check' : run.meta?.slim ? 'slim' : run.meta?.facts ? 'facts' : null,
  };
}

/** List run summaries, newest first. */
export function listRuns(dir) {
  const { plans } = readSettings();
  return loadRuns(dir)
    .map((run) => summarize(run, plans))
    .sort((a, b) => b.start - a.start);
}

/** Every run in full. */
export function loadRuns(dir) {
  const d = runsDir(dir);
  if (!existsSync(d)) return [];
  return readdirSync(d)
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => loadRun(dir, f.slice(0, -'.jsonl'.length)))
    .filter(Boolean);
}
