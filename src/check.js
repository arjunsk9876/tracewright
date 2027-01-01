import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { trace } from './index.js';
import { apiError, createMeter, LIMITS, LimitReached, ModelFailed } from './blame.js';
import { guardFrozen } from './real.js';
import { compareRates } from './history.js';
import { defaultDir, loadRun } from './store.js';
import { average, useOf, usesMore } from './waste.js';

const keyOf = (input) => JSON.stringify(input ?? null);

/** Results saved earlier, as [{ input, passed, total, tokens? }], or null if there is no such file. */
export function readBaseline(file) {
  if (!existsSync(file)) return null;
  let rates;
  try {
    rates = JSON.parse(readFileSync(file, 'utf8')).inputs;
  } catch {
    // Reported below: carrying on without a baseline would let a worse agent through.
  }
  const valid = (r) => Number.isInteger(r?.passed) && Number.isInteger(r.total) && r.passed >= 0 && r.total > 0 && r.passed <= r.total && (r.tokens === undefined || r.tokens > 0);
  if (!Array.isArray(rates) || !rates.every(valid)) throw new Error(`${file} is damaged: restore it, or delete it and run check again`);
  return rates;
}

export function writeBaseline(file, rates) {
  const inputs = rates.map(({ input, passed, total, tokens }) => ({
    input, passed, total, ...(tokens ? { tokens: Array.isArray(tokens) ? Math.round(average(tokens)) : tokens } : {}),
  }));
  writeFileSync(file, `${JSON.stringify({ inputs }, null, 2)}\n`);
}

/**
 * Did the agent get worse than `baseline`? Everything runs for real, tools too, because any part may have
 * changed. Only `freeze` tools do not run: they answer from `recordings` (input -> run id), or with null.
 *
 * A few runs can go badly by luck, so an input that drops is run again, twice as many times, and judged on
 * those runs alone. Only a drop too big to be luck fails without that.
 *
 * Using more tokens than before is reported as `moreTokens`, but is not `worse`: it can be worth it.
 */
export async function check(agent, {
  inputs = [undefined], pass, baseline, times = 5, name = 'check', dir = defaultDir(), freeze = [], recordings = new Map(),
  maxCost = LIMITS.maxCost, maxReruns = LIMITS.maxReruns, onRun,
}) {
  const meter = createMeter({ maxCost, maxReruns });
  const saved = new Map((baseline ?? []).map((r) => [keyOf(r.input), r]));

  const sample = async (input, n) => {
    const recording = freeze.length ? recordings.get(keyOf(input)) : undefined;
    if (recording) guardFrozen(loadRun(dir, recording).spans, freeze);
    const out = { passed: 0, total: 0, failed: [] };
    const runs = [];
    while (out.total < n) {
      meter.check();
      meter.reruns++;
      let id;
      let ok = false;
      try {
        const answer = await trace(name, (h) => ((id = h.id), agent(input)), {
          dir, freeze, ...(recording ? { replay: recording, from: 0 } : {}), meta: { input, check: true },
        });
        ok = Boolean(await pass(answer, input));
      } catch {
        // A crash is a failed run.
      }
      const { spans } = loadRun(dir, id);
      runs.push({ id, spans });
      meter.add(spans);
      guardFrozen(spans, freeze);
      const error = ok ? undefined : apiError(spans);
      if (error) throw new ModelFailed(`a model call failed: ${error}`);
      out.total++;
      if (ok) out.passed++;
      else out.failed.push(id);
      onRun?.(ok, id, input);
    }
    return { ...out, ...useOf(runs) };
  };

  const results = [];
  let stopped;
  try {
    for (const input of inputs) {
      const before = saved.get(keyOf(input));
      let now = await sample(input, times);
      let change = before ? compareRates(before, now) : 'new';
      const dropped = before && now.passed / now.total < before.passed / before.total;
      if (dropped && compareRates(before, now, 0.05 / inputs.length) !== 'worse') {
        now = await sample(input, times * 2);
        change = compareRates(before, now);
      }
      results.push({
        input, ...now, change,
        ...(before ? { before: { passed: before.passed, total: before.total, ...(before.tokens ? { tokens: before.tokens } : {}) } } : {}),
        ...(before?.tokens && now.tokens && usesMore(before.tokens, now.tokens) ? { moreTokens: true } : {}),
      });
    }
  } catch (err) {
    if (!(err instanceof LimitReached)) throw err;
    stopped = err.message;
  }

  // Small drops spread over many inputs can add up to a real one.
  const known = results.filter((r) => r.before);
  const sum = (rates) => rates.reduce((a, r) => ({ passed: a.passed + r.passed, total: a.total + r.total }), { passed: 0, total: 0 });
  const overall = known.length ? { before: sum(known.map((r) => r.before)), now: sum(known) } : undefined;
  if (overall) overall.change = compareRates(overall.before, overall.now);

  const worse = results.some((r) => r.change === 'worse') || overall?.change === 'worse';
  return { worse, inputs: results, ...(overall ? { overall } : {}), ...meter.totals(), ...(stopped ? { stopped } : {}) };
}
