/**
 * Prices models.dev gets wrong, set by hand from the provider's own pricing page. scripts/update-prices.ts writes
 * these into src/pricing-data.ts in place of models.dev's numbers, and the bot's PR names each one where models.dev
 * still differs, so a person sees them on every update. When models.dev agrees again, or stops listing the model, the
 * PR says so: remove the entry then.
 *
 * Only for a price models.dev lists wrongly. A model it does not list at all belongs in `SUPPLEMENTAL_PRICES`
 * (src/pricing.ts); one it stopped listing keeps its last price on its own (see `retainRetired` in scripts/prices.ts).
 */
import type { ModelPrice } from "../src/pricing.ts";

export interface PriceOverride {
  price: ModelPrice;
  /** Why models.dev's number is wrong, for the PR body and the next reader. */
  reason: string;
  /** The provider page the price comes from. */
  source: string;
}

export const PRICE_OVERRIDES: Record<string, PriceOverride> = {
  // models.dev changed it to Gemini Flash's rates ($0.75 / $3.75, no long-context tier) in late 2026 while marking it
  // deprecated, with its `last_updated` still 2025-06-17. Google's page and LiteLLM still give these.
  "gemini-2.5-pro": {
    price: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25, tiers: [{ above: 200000, input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 2.5 }] },
    reason: "models.dev lists Gemini Flash's rates and no long-context tier; Google's pricing page and LiteLLM still give $1.25 / $10, and $2.50 / $15 above 200k",
    source: "https://ai.google.dev/gemini-api/docs/pricing",
  },
};
