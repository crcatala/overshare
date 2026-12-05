/**
 * Prices set by hand instead of models.dev's, each with the reason and the provider page it comes from: a price
 * models.dev gets wrong, or one that is right for calls made today but not for the older sessions overshare prices
 * (the table has one price per model, whatever the date of the call). scripts/update-prices.ts writes these into
 * src/pricing-data.ts, retired models included, and the bot's PR lists each one next to models.dev's price. When an
 * override no longer changes anything (models.dev agrees, or the model is retired and the table keeps this price),
 * the PR says to remove it.
 *
 * A model models.dev never listed belongs in `SUPPLEMENTAL_PRICES` (src/pricing.ts) instead; one it stopped listing
 * keeps its last price on its own (`retainRetired` in scripts/prices.ts).
 */
import type { ModelPrice } from "../src/pricing.ts";

export interface PriceOverride {
  price: ModelPrice;
  /** Why models.dev's number is not the one to use, for the PR body and the next reader. */
  reason: string;
  /** The provider page the price comes from. */
  source: string;
}

export const PRICE_OVERRIDES: Record<string, PriceOverride> = {
  // Since 2026-12-01 Google routes gemini-2.5-pro calls to gemini-3.8-flash and bills them at its rates, which is what
  // models.dev now lists. Sessions before then, nearly all of them, were billed the Pro rates below; calls since are
  // overestimated (about 2.7x on output) until the table can price by the date of the call.
  "gemini-2.5-pro": {
    price: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25, tiers: [{ above: 200000, input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 2.5 }] },
    reason: "models.dev lists Gemini 3.8 Flash's rates, which Google bills since it began routing gemini-2.5-pro calls there on 2026-12-01; older sessions were billed $1.25 / $10, and $2.50 / $15 above 200k",
    source: "https://ai.google.dev/gemini-api/docs/deprecations",
  },
};
