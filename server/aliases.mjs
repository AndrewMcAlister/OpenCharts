/**
 * Curated spot-code aliases: codes traders type that no listed market prices,
 * mapped onto the exchange-traded fund that stands in for them.
 *
 * Why this exists: XAGUSD (spot silver) and XAUUSD (spot gold) are quoted by
 * every retail platform, but this deployment's data service prices listed
 * securities only. A metered probe on 2026-12-10 settled that the vendor has no
 * spot-metal data at all — EODHD answered `Ticker Not Found` for both
 * `XAGUSD.FOREX.US` and `XAGUSD=X` — so there is nothing to chart under the
 * typed code, and never will be through this provider. Without this map the
 * terminal answers "Not Found" for two of the codes traders type most.
 *
 * The mapping is a proxy, not an equivalence: SLV is an equity ETF that holds
 * silver and tracks spot loosely, with an expense ratio and a stock exchange's
 * session. The terminal says so — `aliasFor` rides on the record and the symbol
 * box renders "SLV — proxy for XAGUSD" — rather than passing the substitution
 * off as the real instrument.
 *
 * Rules:
 *  - Single hop. A target is an ordinary ticker resolved like any other; if it
 *    does not resolve, the alias resolves to nothing rather than chaining.
 *  - The lookup is on the bare code, before the market suffix is considered,
 *    and the entry names the market the target trades on. A curated proxy has
 *    exactly one venue, so search does not ask the others.
 *  - An entry is removed, not worked around, if the vendor ever gains real data
 *    for the spot code: first-class data beats a proxy.
 */
export const ALIASES = {
  /** Spot silver -> iShares Silver Trust. */
  XAGUSD: { target: "SLV", country: "US" },
  /** Spot gold -> SPDR Gold Shares. */
  XAUUSD: { target: "GLD", country: "US" },
};

/**
 * The alias entry for a bare code, or null. Callers pass an upper-cased,
 * trimmed code (everything upstream of this goes through `parseSymbol`).
 */
export function aliasOf(bareCode) {
  const key = String(bareCode || "").trim().toUpperCase();
  return Object.prototype.hasOwnProperty.call(ALIASES, key) ? ALIASES[key] : null;
}