import type { UsageTotals } from "../types.js";

interface Price {
  input: number;
  output: number;
  cacheRead: number;
}

const OPUS: Price = { input: 4, output: 20, cacheRead: 0.2 };
const SONNET: Price = { input: 2, output: 10, cacheRead: 0.1 };

/** USD per 1M tokens. Cache write is billed at 1.25x input. */
const PRICES: Record<string, Price> = {
  "claude-opus-5-6": OPUS,
  "claude-opus-5-5": OPUS,
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5 },
  "claude-sonnet-5-6": SONNET,
  "claude-sonnet-5-5": SONNET,
  "claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.2 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01 },
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2 },
  "claude-fable-5-1": { input: 10, output: 50, cacheRead: 0.25 },
};

/** Prices of a request whose whole prompt, cached tokens included, is over `above` tokens. */
const LONG_PROMPT: Record<string, { above: number; price: Price }> = {
  "claude-haiku-5-5": { above: 100_000, price: { input: 0.5, output: 2.5, cacheRead: 0.05 } },
};

/** Cost of one request. `exact` is false for a model without a known price (Opus prices used). */
export function estimateCostUsd(
  model: string,
  usage: UsageTotals,
): { usd: number; exact: boolean } {
  const known = PRICES[model];
  const long = LONG_PROMPT[model];
  const prompt = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  const p = long && prompt > long.above ? long.price : (known ?? OPUS);
  const usd =
    (usage.inputTokens * p.input +
      usage.outputTokens * p.output +
      usage.cacheReadTokens * p.cacheRead +
      usage.cacheWriteTokens * p.input * 1.25) /
    1_000_000;
  return { usd, exact: known !== undefined };
}
