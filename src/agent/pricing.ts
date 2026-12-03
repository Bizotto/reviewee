import type { UsageTotals } from "../types.js";

interface Price {
  input: number;
  output: number;
  cacheRead: number;
}

/** USD per 1M tokens. Cache write is billed at 1.25x input. */
const PRICES: Record<string, Price> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01 },
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5 },
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2 },
};

export function estimateCostUsd(
  model: string,
  usage: UsageTotals,
): { usd: number; exact: boolean } {
  const known = PRICES[model];
  const p = known ?? (PRICES["claude-opus-5-5"] as Price);
  const usd =
    (usage.inputTokens * p.input +
      usage.outputTokens * p.output +
      usage.cacheReadTokens * p.cacheRead +
      usage.cacheWriteTokens * p.input * 1.25) /
    1_000_000;
  return { usd, exact: known !== undefined };
}
