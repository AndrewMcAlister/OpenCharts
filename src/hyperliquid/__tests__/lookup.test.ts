import { describe, expect, it, vi } from "vitest";
import { hlCandidates, lookupHlSymbol } from "../lookup.ts";
import type { HlMarket, MarketRegistry } from "../types.ts";
import type { Symbol as OcSymbol } from "../../services/schemas.ts";

/**
 * Deciding where a typed ticker lives when Hyperliquid's own list does not have it.
 *
 * The bug this pins down is the one that hid behind a plausible-looking `toUpperCase`:
 * Hyperliquid coins carry a lowercase dex prefix (`xyz:TSLA`), so normalising a typed
 * code before looking it up makes every builder-dex market unfindable — and the panel
 * then reports "no such market" about a coin that is plainly on the list. Case handling
 * is therefore asserted directly rather than left to a UI test to stumble on.
 */

function market(symbol: string, extra: Partial<HlMarket> = {}): HlMarket {
  return {
    symbol,
    coin: symbol,
    dex: symbol.includes(":") ? symbol.slice(0, symbol.indexOf(":")) : "",
    dexIndex: 1,
    indexInMeta: 0,
    assetId: 110_000,
    szDecimals: 2,
    maxLeverage: 10,
    onlyIsolated: false,
    category: "Crypto",
    displayName: symbol,
    ...extra,
  };
}

const LIST = ["BTC", "ETH", "xyz:TSLA", "xyz:EUR", "flx:GOLD"].map((s) => market(s));

function registry(markets: HlMarket[] = LIST, partial = false): MarketRegistry {
  return {
    load: () => Promise.resolve(),
    markets: () => markets,
    bySymbol: (s) => markets.find((m) => m.symbol === s),
    isPartial: () => partial,
  };
}

/**
 * A record from the market-data bridge, shaped as `SymbolSchema` requires. The lookup
 * hands this through untouched, so the test fake has to be a real one: a bare `{ name }`
 * would pass while the panel read `undefined` out of it.
 */
function bridgeRecord(name: string): OcSymbol {
  return {
    id: `${name}@US`,
    name,
    displayName: null,
    category: "Stocks",
    contractSize: 1,
    tickSize: 0.01,
    tickValue: 0.01,
    marginPercent: 50,
    maxLeverage: 2,
    commission: 0,
    swapLong: 0,
    swapShort: 0,
    tradingHoursStart: null,
    tradingHoursEnd: null,
    isActive: true,
  };
}

describe("lookupHlSymbol", () => {
  it("finds a core perp however it was capitalised", async () => {
    for (const typed of ["BTC", "btc", " btc "]) {
      const found = await lookupHlSymbol(typed, registry());
      expect(found).toMatchObject({ kind: "here" });
    }
  });

  it("finds a builder-dex market typed in any case — the prefix is lower case, the coin upper", async () => {
    // This is the regression. `XYZ:TSLA` and `xyz:tsla` are what people type; only
    // `xyz:TSLA` exists upstream, so an implementation that upper-cased first answered
    // "no market named xyz:TSLA" while looking at it.
    for (const typed of ["xyz:TSLA", "XYZ:TSLA", "xyz:tsla", "Xyz:Tsla"]) {
      const found = await lookupHlSymbol(typed, registry());
      expect(found).toMatchObject({ kind: "here" });
      if (found.kind === "here") expect(found.market.symbol).toBe("xyz:TSLA");
    }
  });

  it("asks the other source only after its own list misses", async () => {
    const elsewhere = vi.fn(async () => null);
    await lookupHlSymbol("BTC", registry(), elsewhere);
    expect(elsewhere).not.toHaveBeenCalled();
    // A request per typed ticker is a metered call at the bridge, so a hit in memory
    // must not reach it.
  });

  it("asks the other source using the bare upper-case code", async () => {
    const record = bridgeRecord("GDX");
    const elsewhere = vi.fn(async () => record);
    const found = await lookupHlSymbol("gdx", registry(), elsewhere);
    expect(elsewhere).toHaveBeenCalledWith("GDX");
    expect(found).toMatchObject({ kind: "there", source: "market data service" });
  });

  it("does not send a dex-prefixed code to the market-data service", async () => {
    // `xyz:FAKE` is not a listed equity; asking MMDS for it wastes a call and can only
    // answer no. The bare form is what that service indexes.
    const elsewhere = vi.fn(async () => null);
    await lookupHlSymbol("xyz:FAKE", registry(), elsewhere);
    expect(elsewhere).toHaveBeenCalledWith("FAKE");
  });

  it("reports nowhere with candidates when neither source has it", async () => {
    const found = await lookupHlSymbol("BTCC", registry(), async () => null);
    expect(found).toMatchObject({ kind: "nowhere", partial: false });
    if (found.kind === "nowhere") expect(found.candidates).toContain("BTC");
  });

  it("marks nowhere as partial when the registry is incomplete, so absence is not claimed", async () => {
    const found = await lookupHlSymbol("BTC", registry([], true));
    expect(found).toMatchObject({ kind: "nowhere", partial: true });
  });

  it("leaves a miss unexplained rather than asking nothing at all when no other source exists", async () => {
    // No bridge configured: `nowhere` here means "not among Hyperliquid's markets", and
    // the caller must not upgrade that to "does not exist anywhere".
    const found = await lookupHlSymbol("GDX", registry());
    expect(found).toMatchObject({ kind: "nowhere" });
  });

  it("propagates a failing lookup instead of turning it into absence", async () => {
    // A closed port has to surface as an error the UI reports as "no answer". Swallowing
    // it here is what would tell a trader their ticker is wrong because a service is down.
    await expect(lookupHlSymbol("GDX", registry(), async () => { throw new Error("ECONNREFUSED"); })).rejects.toThrow(
      "ECONNREFUSED",
    );
  });

  it("answers nowhere for empty input without consulting anything", async () => {
    const elsewhere = vi.fn(async () => null);
    const found = await lookupHlSymbol("   ", registry(), elsewhere);
    expect(found).toMatchObject({ kind: "nowhere", candidates: [] });
    expect(elsewhere).not.toHaveBeenCalled();
  });
});

describe("hlCandidates", () => {
  it("offers near codes from the loaded list", () => {
    expect(hlCandidates("BT", registry())).toContain("BTC");
    expect(hlCandidates("tsla", registry())).toContain("xyz:TSLA");
  });

  it("never offers the exact match — that is not a miss", () => {
    expect(hlCandidates("BTC", registry())).not.toContain("BTC");
  });

  it("answers nothing for empty input, and caps the list", () => {
    expect(hlCandidates("", registry())).toEqual([]);
    const wide = Array.from({ length: 40 }, (_, i) => market(`COIN${i}`));
    expect(hlCandidates("COIN", registry(wide)).length).toBeLessThanOrEqual(5);
  });
});
