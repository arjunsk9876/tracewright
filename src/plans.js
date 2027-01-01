/** Your LLM plans and custom prices, kept in one user-level file (never in the project). */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { totalTokens } from './usage.js';

export function configPath() {
  if (process.env.SHORN_CONFIG) return process.env.SHORN_CONFIG;
  const [file, old] = ['.shorn', '.tracewright'].map((name) => join(homedir(), name, 'config.json'));
  return !existsSync(file) && existsSync(old) ? old : file; // shorn was called tracewright at first
}

export function readSettings() {
  let data = {};
  try {
    data = JSON.parse(readFileSync(configPath(), 'utf8'));
  } catch (err) {
    // A broken file must not break the traced agent.
    if (err.code !== 'ENOENT') console.warn(`shorn: ignoring ${configPath()}: ${err.message}`);
  }
  return { plans: data?.plans ?? {}, prices: data?.prices ?? {} };
}

export function writeSettings(settings) {
  mkdirSync(dirname(configPath()), { recursive: true });
  writeFileSync(configPath(), JSON.stringify(settings, null, 2) + '\n');
}

export function providerOf(model) {
  if (/^claude/i.test(model ?? '')) return 'anthropic';
  if (/^(gpt|o\d|chatgpt)/i.test(model ?? '')) return 'openai';
  if (/^gemini/i.test(model ?? '')) return 'google';
  return null;
}

const usd = (c) => `$${c < 0.01 && c > 0 ? c.toFixed(4) : c.toFixed(2)}`;

/**
 * What a run costs *you*: calls to a provider on a subscription are covered by it.
 * `value` is what the covered calls would cost at API list price.
 */
export function costUnderPlans(spans, plans) {
  let paid = 0;
  let value = 0;
  let covered = 0;
  let priced = false;
  for (const s of spans) {
    if (s.kind !== 'llm' || !s.usage) continue;
    // What the call's own credential says beats what was set by hand.
    const sub = (s.billing ?? plans[providerOf(s.model)]?.type) === 'subscription';
    if (sub) covered++;
    if (typeof s.cost !== 'number') continue;
    priced = true;
    if (sub) value += s.cost;
    else paid += s.cost;
  }
  let label = priced ? usd(paid + value) : '-';
  if (covered) {
    const plan = value ? `plan (${usd(value)} api)` : 'plan';
    label = paid ? `${usd(paid)} + ${plan}` : plan;
  }
  return { label, paid, value };
}

/** Model calls since the start of this month, grouped by provider. */
export function monthUsage(runs, now = new Date()) {
  const since = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  const out = {};
  for (const run of runs) {
    for (const s of run.spans) {
      if (s.kind !== 'llm' || !s.usage || s.replayed || s.start < since) continue;
      const u = (out[providerOf(s.model) ?? 'other'] ??= { calls: 0, tokens: 0, cost: 0 });
      u.calls++;
      u.tokens += totalTokens(s.usage);
      u.cost += s.cost || 0;
    }
  }
  return out;
}
