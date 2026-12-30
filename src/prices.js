/**
 * Claude API list prices, USD per 1M tokens, from
 * https://platform.claude.com/docs/en/about-claude/pricing (checked 2026-12-29).
 * cacheWrite is the 5-minute rate. Anything you configure overrides these.
 */
const p = (input, output, cacheRead) => ({ input, output, cacheRead, cacheWrite: input * 1.25 });

const CLAUDE = {
  'claude-fable-5-2': p(8, 40, 0.2),
  'claude-fable-5-1': p(10, 50, 0.25),
  'claude-fable-5': p(10, 50, 1),
  'claude-opus-5-6': p(4, 20, 0.2),
  'claude-opus-5-5': p(4, 20, 0.2),
  'claude-opus-5': p(5, 25, 0.5),
  'claude-opus-4-8': p(5, 25, 0.5),
  'claude-opus-4-7': p(5, 25, 0.5),
  'claude-opus-4-6': p(5, 25, 0.5),
  'claude-opus-4-5': p(5, 25, 0.5),
  'claude-opus-4-1': p(15, 75, 1.5),
  'claude-sonnet-5-6': p(2, 10, 0.1),
  'claude-sonnet-5-5': p(2, 10, 0.1),
  'claude-sonnet-5': p(2, 10, 0.2),
  'claude-sonnet-4-6': p(3, 15, 0.3),
  'claude-sonnet-4-5': p(3, 15, 0.3),
  'claude-haiku-5-5': p(0.1, 0.5, 0.01),
  'claude-haiku-4-5': p(1, 5, 0.1),
};

// Haiku 5.5 charges more when the whole prompt is over 100k tokens.
const HAIKU_5_5_LONG = p(0.5, 2.5, 0.05);

export function listPrice(model, usage) {
  const id = String(model).replace(/-(\d{8}|latest)$/, '');
  if (!Object.hasOwn(CLAUDE, id)) return null;
  const prompt = usage.input + (usage.cacheRead || 0) + (usage.cacheWrite || 0);
  return id === 'claude-haiku-5-5' && prompt > 100_000 ? HAIKU_5_5_LONG : CLAUDE[id];
}
