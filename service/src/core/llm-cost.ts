/** Estimated AI cost of one call from its token usage (list prices). Pure. */
export interface CostUsage { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; outputTokens: number; webSearches: number; model?: string }

/** List prices, $ per million tokens (cache write 1.25x input, cache read 0.1x input) + $10 per 1,000 web searches. */
const PRICES: Array<[RegExp, { in: number; out: number }]> = [
  [/haiku-5-5/, { in: 0.1, out: 0.5 }],
  [/sonnet-5/, { in: 2, out: 10 }],
  [/opus-5-5/, { in: 4, out: 20 }],
  [/opus/, { in: 5, out: 25 }],
  [/fable/, { in: 10, out: 50 }],
];
export function usageUsd(u: CostUsage): number {
  const p = PRICES.find(([re]) => re.test(u.model ?? ""))?.[1] ?? { in: 2, out: 10 };
  return (u.inputTokens * p.in + u.cacheWriteTokens * p.in * 1.25 + u.cacheReadTokens * p.in * 0.1 + u.outputTokens * p.out) / 1e6 + u.webSearches * 0.01;
}
