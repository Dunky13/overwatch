// Hub-side price table for the usage page. USD per 1M tokens.
//
// Source: the model pricing table on platform.claude.com/docs/en/about-claude/pricing. Cache rates: where Anthropic states them (marked) they are used; otherwise
// read = 0.1x input and 5-minute write = 1.25x input are ASSUMED (`cacheAssumed: true`).
// Not included on purpose (no verified public price): older Claude models (4.5 and below) and every
// OpenAI/Codex model. Those cost out as unknown (null) and are listed on the usage page.
export const PRICING_VERIFIED_AT = "2026-12-23";

export type Price = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheAssumed: boolean;
};

const p = (input: number, output: number, cacheRead?: number): Price => ({
  input,
  output,
  cacheRead: cacheRead ?? input * 0.1,
  cacheWrite: input * 1.25,
  cacheAssumed: cacheRead === undefined,
});

// Keyed by the normalised model id (see normalizeModel); exact match, so claude-opus-5 never matches claude-opus-5-5.
const PRICES: Record<string, Price> = {
  "claude-fable-5-2": p(8, 40, 0.2),
  "claude-mythos-5-2": p(8, 40, 0.2),
  "claude-fable-5-1": p(10, 50, 0.25),
  "claude-mythos-5-1": p(10, 50, 0.25),
  "claude-fable-5": p(10, 50),
  "claude-opus-5-6": p(4, 20, 0.2),
  "claude-opus-5-5": p(4, 20, 0.2),
  "claude-opus-5": p(5, 25),
  "claude-opus-4-8": p(5, 25),
  "claude-opus-4-7": p(5, 25),
  "claude-opus-4-6": p(5, 25),
  "claude-sonnet-5-6": p(2, 10, 0.1),
  "claude-sonnet-5-5": p(2, 10, 0.1),
  "claude-sonnet-5": p(2, 10),
  "claude-sonnet-4-6": p(3, 15),
  // Haiku 5.5 prices apply to prompts up to 100K tokens ($0.50 / $2.50 beyond); the daily aggregates cannot tell.
  "claude-haiku-5-5": p(0.1, 0.5),
  "claude-haiku-4-5": p(1, 5),
};

// "anthropic.claude-opus-5-5", "claude-sonnet-4-5-20250929", "claude-opus-5-5[1m]" -> "claude-opus-5-5" / ...
export function normalizeModel(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/\[.*\]$/, "")
    .replace(/^(?:[a-z]+\.)?(?:anthropic\.)?/, "")
    .replace(/-v\d+:\d+$/, "")
    .replace(/-\d{8}$/, "")
    .replace(/@\d{8}$/, "");
}

export function priceFor(model: string): Price | null {
  return PRICES[normalizeModel(model)] ?? null;
}

export type TokenCounts = { input: number; output: number; cacheRead: number; cacheWrite: number };

// Estimated USD, or null when the model has no known price.
export function costOf(model: string, t: TokenCounts): number | null {
  const price = priceFor(model);
  if (!price) return null;
  return (
    (t.input * price.input +
      t.output * price.output +
      t.cacheRead * price.cacheRead +
      t.cacheWrite * price.cacheWrite) /
    1e6
  );
}
