import type { Config } from "./config.js";

/**
 * Suggested retail price (inc VAT) from a Target trade cost (ex VAT).
 *
 * The Target feed project's exact rules weren't available to copy, so the default tiers were fitted
 * to the 2,104 feed products already in Syncro (Nov 2026): retail = cost x tier markup x VAT, rounded
 * up to the next £x.99, never below PRICE_MIN_RETAIL. That lands within 5% of the feed's own price for
 * most items. Paste the feed's real tiers into PRICING_TIERS to match it exactly.
 */
export function suggestRetail(costExVat: number | null | undefined, p: Config["pricing"]): number | null {
  if (!costExVat || costExVat <= 0) return null;
  const tier = p.tiers.find((t) => costExVat < t.upTo) ?? p.tiers[p.tiers.length - 1];
  const incVat = costExVat * tier.markup * (1 + p.vatRate / 100);
  const ending = p.ending;
  let price = ending > 0 && ending < 1 ? Math.ceil(incVat - ending) + ending : Math.round(incVat * 100) / 100;
  if (price < incVat - 1e-9) price += 1;
  price = Math.max(price, p.minRetail);
  return Math.round(price * 100) / 100;
}
