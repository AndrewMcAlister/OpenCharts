import type { Symbol as OcSymbol } from "../services/schemas.ts";
import type { MarketRegistry } from "./types.ts";

/**
 * A ticker typed into Hyperliquid mode that is not one of its markets.
 *
 * Hyperliquid answers "does this exist?" only from the universe it has already
 * loaded (`meta.universe` per dex, held in symbols.ts). There is no lookup for an
 * arbitrary code, so a miss used to mean total silence: the filter found no row, and
 * Enter had nothing to open. But a perp venue is not the only place a ticker trades —
 * `US10Y`, `GDX`, or `xyz:EUR` may well be an instrument on the market-data service
 * this deployment also runs. So a miss asks that service before giving up.
 *
 * Three outcomes, and they must not be merged:
 *
 *   - **found here** — the registry has it;
 *   - **found there** — not a perp, but priced by MMDS, so chart it from there;
 *   - **nowhere** — genuinely nothing by that name.
 *
 * A registry that failed to load is not evidence of absence, which is why `partial`
 * is checked before anything says "does not exist". That distinction is the whole
 * value of this file: an authoritative-sounding wrong answer sends the trader to the
 * wrong vendor.
 */

/** Where a typed ticker ended up living. */
export type HlLookup =
  | { kind: "here"; market: NonNullable<ReturnType<MarketRegistry["bySymbol"]>> }
  | { kind: "there"; symbol: OcSymbol; source: string }
  | { kind: "nowhere"; candidates: string[]; /** The registry could not answer, so absence is unproven. */ partial: boolean };

/**
 * Ask the bridge for a ticker's terms. Returns null when it has no record and
 * throws when it could not be reached — the caller needs those apart, and a closed
 * port is not "no such instrument".
 */
export type BridgeResolve = (symbol: string) => Promise<OcSymbol | null>;

/**
 * The spellings to ask with, most likely first.
 *
 * Deliberately not `toUpperCase()`. Hyperliquid's coins are case-sensitive and carry a
 * lowercase dex prefix — `xyz:TSLA`, `flx:GOLD` — so upper-casing a typed ticker turns
 * the one thing that identifies a builder-dex market into `XYZ:TSLA`, which is in no
 * universe. Bare crypto perps are upper case, so a user who types `btc` still lands.
 */
function spellings(typed: string): string[] {
  const text = typed.trim();
  if (!text) return [];
  const colon = text.indexOf(":");
  const out: string[] = [text];
  if (colon > 0) {
    // `XYZ:TSLA` and `xyz:tsla` both mean `xyz:TSLA`: the dex is lower case, the coin
    // upper. Someone typing it in one flat case is the normal thing to do.
    const dex = text.slice(0, colon).toLowerCase();
    const coin = text.slice(colon + 1).toUpperCase();
    out.push(`${dex}:${coin}`);
  } else {
    out.push(text.toUpperCase());
  }
  return [...new Set(out)];
}

/** Codes that share a prefix or substring with what was typed. Free: this runs over */
export function hlCandidates(needle: string, registry: MarketRegistry, limit = 5): string[] {
  const want = needle.trim().toUpperCase();
  if (!want) return [];
  const scored: Array<{ symbol: string; score: number }> = [];
  for (const market of registry.markets()) {
    const have = market.symbol.toUpperCase();
    if (have === want) continue;
    const score =
      have.startsWith(want) || want.startsWith(have.replace(/^[A-Z0-9]+:/, ""))
        ? 0
        : have.includes(want) || (want.length >= 3 && want.startsWith(have.slice(0, 3)))
          ? 1
          : -1;
    if (score >= 0) scored.push({ symbol: market.symbol, score });
  }
  return scored
    .sort((a, b) => a.score - b.score || a.symbol.length - b.symbol.length || a.symbol.localeCompare(b.symbol))
    .slice(0, limit)
    .map((s) => s.symbol);
}

/** A chartable record for a perp that is not in the saved watchlist. */
function fromMarket(market: NonNullable<ReturnType<MarketRegistry["bySymbol"]>>): OcSymbol {
  return {
    id: market.symbol,
    name: market.symbol,
    displayName: market.displayName || null,
    category: market.category,
    contractSize: 1,
    // Deliberately not derived here: the tick of a perp depends on its price and
    // size decimals, which symbols.ts owns. Leave it wide rather than guess narrow,
    // and let the loaded symbol refine it.
    tickSize: 0.0001,
    tickValue: 0.0001,
    marginPercent: 100 / Math.max(1, market.maxLeverage),
    maxLeverage: Math.max(1, market.maxLeverage),
    commission: 0,
    swapLong: 0,
    swapShort: 0,
    tradingHoursStart: null,
    tradingHoursEnd: null,
    isActive: true,
  };
}

/**
 * Resolve a typed ticker in Hyperliquid mode.
 *
 * `resolveElsewhere` is the market-data bridge's own question — pass the mmds
 * adapter's, or omit it when no bridge is configured, which leaves a miss as a miss.
 */
export async function lookupHlSymbol(
  typed: string,
  registry: MarketRegistry,
  resolveElsewhere?: BridgeResolve,
): Promise<HlLookup> {
  const names = spellings(typed);
  if (!names.length) return { kind: "nowhere", candidates: [], partial: registry.isPartial() };

  // In-memory, so trying every plausible spelling costs nothing. `xyz:TSLA` is only
  // found by the spelling that keeps the dex prefix lowercase.
  for (const name of names) {
    const market = registry.bySymbol(name);
    if (market) return { kind: "here", market };
  }

  if (resolveElsewhere) {
    // Not a perp. Ask the other source before saying anything about existence: it
    // answers for listed equities, rates and indices, none of which Hyperliquid has.
    // It indexes bare upper-case codes, so `xyz:TSLA` is asked about as `TSLA` — with
    // the venue still named in the message, because a perp's price is not that stock's.
    const elsewhere = (typed.includes(":") ? typed.slice(typed.indexOf(":") + 1) : typed).trim().toUpperCase();
    if (!elsewhere) return { kind: "nowhere", candidates: hlCandidates(typed, registry), partial: registry.isPartial() };
    const record = await resolveElsewhere(elsewhere);
    if (record) return { kind: "there", symbol: record, source: "market data service" };
  }

  return {
    kind: "nowhere",
    candidates: hlCandidates(typed, registry),
    partial: registry.isPartial(),
  };
}

/** Re-exported so callers can build a chartable record without importing symbols.ts. */
export const hlMarketToSymbol = fromMarket;
