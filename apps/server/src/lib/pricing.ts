/** Estimated API prices in USD per million tokens, used for usage cost estimates. */

export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  /** Writing to the prompt cache costs 1.25x input. */
  cacheWrite: number;
}

function price(input: number, output: number, cacheRead: number): ModelPrice {
  return { input, output, cacheRead, cacheWrite: input * 1.25 };
}

export const PRICES: Record<string, ModelPrice> = {
  "claude-opus-5-5": price(4, 20, 0.2),
  "claude-sonnet-5-5": price(2, 10, 0.1),
  "claude-haiku-5-5": price(0.1, 0.5, 0.01),
};

/** Price for a model id; dated or suffixed ids fall back to their family. */
export function priceFor(model: string): ModelPrice {
  const exact = PRICES[model];
  if (exact) return exact;
  const m = model.toLowerCase();
  for (const [id, p] of Object.entries(PRICES)) if (m.startsWith(id)) return p;
  if (m.includes("haiku")) return PRICES["claude-haiku-5-5"]!;
  if (m.includes("sonnet")) return PRICES["claude-sonnet-5-5"]!;
  return PRICES["claude-opus-5-5"]!;
}

export interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export function estimateCostUsd(model: string, t: TokenCounts): number {
  const p = priceFor(model);
  const usd =
    (t.inputTokens * p.input + t.outputTokens * p.output + t.cacheReadTokens * p.cacheRead + t.cacheWriteTokens * p.cacheWrite) /
    1_000_000;
  return Math.round(usd * 1_000_000) / 1_000_000;
}
