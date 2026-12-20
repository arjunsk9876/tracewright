import { mkdirSync, appendFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export const ID_RE = /^[\w.-]+$/;

export function defaultDir() {
  return process.env.TRACEWRIGHT_DIR || join(process.cwd(), '.tracewright');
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
    } else if (ev.t === 'span') {
      run.spans.push(ev);
    } else if (ev.t === 'run_end') {
      run.end = ev.end;
      run.status = ev.status;
      run.error = ev.error || null;
    }
  }
  run.spans.sort((a, b) => a.seq - b.seq);
  return run;
}

export function summarize(run) {
  let tokens = 0;
  let cost = 0;
  let hasCost = false;
  let errors = 0;
  let lastEnd = run.start;
  for (const s of run.spans) {
    if (s.usage) tokens += (s.usage.input || 0) + (s.usage.output || 0);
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
    duration: (run.end ?? lastEnd) - run.start,
    status: run.status,
    error: run.error,
    replayOf: run.replayOf,
    spans: run.spans.length,
    tokens,
    cost: hasCost ? cost : null,
    errors,
  };
}

/** List run summaries, newest first. */
export function listRuns(dir) {
  const d = runsDir(dir);
  if (!existsSync(d)) return [];
  return readdirSync(d)
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => loadRun(dir, f.slice(0, -'.jsonl'.length)))
    .filter(Boolean)
    .map(summarize)
    .sort((a, b) => b.start - a.start);
}
