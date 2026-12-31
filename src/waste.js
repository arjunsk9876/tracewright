import { totalTokens } from './usage.js';

/** Did this run already make the same tool call and get the same result? */
export const isRepeat = (spans, s) => s.kind === 'tool' && Boolean(s.inputHash) && spans.some((x) =>
  x.seq < s.seq && x.kind === 'tool' && x.name === s.name && x.inputHash === s.inputHash
  && JSON.stringify(x.output) === JSON.stringify(s.output));

/**
 * What a set of runs used: { tokens, repeats }. Takes [{ id, spans }].
 *   tokens   per run, one number each; left out when no call reported any
 *   repeats  how many runs repeated a tool call: { runs, tools, example }; left out when none did
 */
export function useOf(runs) {
  const tokens = runs.map(({ spans }) => spans.reduce((n, s) => n + totalTokens(s.usage ?? s.cachedUsage), 0));
  const wasteful = runs.map(({ id, spans }) => ({ id, tools: spans.filter((s) => isRepeat(spans, s)).map((s) => s.name) })).filter((r) => r.tools.length);
  return {
    ...(tokens.some(Boolean) ? { tokens } : {}),
    ...(wasteful.length ? { repeats: { runs: wasteful.length, tools: [...new Set(wasteful.flatMap((r) => r.tools))], example: wasteful[0].id } } : {}),
  };
}

export const average = (list) => list.reduce((a, b) => a + b, 0) / list.length;

/** Clearly more than before: a fifth more on average, and not because of one or two long runs. */
export function usesMore(before, tokens) {
  return average(tokens) >= before * 1.2 && tokens.filter((t) => t > before).length >= tokens.length * 0.75;
}
