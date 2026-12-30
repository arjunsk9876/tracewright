import { listPrice } from './prices.js';

/**
 * Normalize provider usage objects to { input, output, cacheRead?, cacheWrite? },
 * where `input` counts only uncached tokens.
 */
export function normUsage(u) {
  if (!u || typeof u !== 'object') return null;
  let input = u.input_tokens ?? u.prompt_tokens ?? u.inputTokens ?? u.promptTokens;
  const output = u.output_tokens ?? u.completion_tokens ?? u.outputTokens ?? u.completionTokens;
  if (input == null && output == null) return null;
  // Anthropic reports cache tokens beside input_tokens; OpenAI counts them inside it.
  const inside = u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens ?? 0;
  const cacheRead = u.cache_read_input_tokens ?? u.cacheRead ?? inside;
  const cacheWrite = u.cache_creation_input_tokens ?? u.cacheWrite ?? 0;
  input = Math.max(0, (input || 0) - inside);
  return {
    input,
    output: output || 0,
    ...(cacheRead ? { cacheRead } : {}),
    ...(cacheWrite ? { cacheWrite } : {}),
  };
}

export const totalTokens = (u) =>
  u ? (u.input || 0) + (u.output || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0) : 0;

export function costOf(prices, model, usage) {
  if (!model || !usage) return null;
  const p = prices[model] ?? listPrice(model, usage);
  if (!p) return null;
  const input = p.input || 0;
  return (
    usage.input * input +
    usage.output * (p.output || 0) +
    (usage.cacheRead || 0) * (p.cacheRead ?? input) +
    (usage.cacheWrite || 0) * (p.cacheWrite ?? input)
  ) / 1e6;
}
