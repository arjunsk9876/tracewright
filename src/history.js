import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const fileIn = (dir) => join(dir, 'flaky.json');
const keyOf = (name, input) => JSON.stringify([name, input ?? null]);

function readAll(dir) {
  if (!existsSync(fileIn(dir))) return {};
  try {
    return JSON.parse(readFileSync(fileIn(dir), 'utf8'));
  } catch {
    return {}; // a damaged history only costs the comparison
  }
}

/** The last pass rate saved for this agent and input: { passed, total, at }, or undefined. */
export const lastResult = (dir, name, input) => readAll(dir)[keyOf(name, input)];

export function saveResult(dir, name, input, { passed, total }) {
  mkdirSync(dir, { recursive: true });
  const all = { ...readAll(dir), [keyOf(name, input)]: { passed, total, at: Date.now() } };
  writeFileSync(fileIn(dir), `${JSON.stringify(all, null, 2)}\n`);
}

/**
 * Did the pass rate really change? 'better', 'worse', 'same', or 'unclear' when a gap this size would
 * come up by chance more often than `level` (one-sided Fisher exact test).
 */
export function compareRates(before, after, level = 0.05) {
  const gap = after.passed / after.total - before.passed / before.total;
  if (gap === 0) return 'same';
  const [low, high] = gap > 0 ? [before, after] : [after, before];
  const all = low.total + high.total;
  const passes = low.passed + high.passed;
  // Chance that `high` gets at least this many of the passes if both are equally good.
  let chance = 0;
  for (let k = high.passed; k <= Math.min(high.total, passes); k++) {
    chance += Math.exp(logChoose(high.total, k) + logChoose(low.total, passes - k) - logChoose(all, passes));
  }
  if (chance > level) return 'unclear';
  return gap > 0 ? 'better' : 'worse';
}

function logChoose(n, k) {
  if (k < 0 || k > n) return -Infinity;
  let sum = 0;
  for (let i = 1; i <= k; i++) sum += Math.log((n - k + i) / i);
  return sum;
}
