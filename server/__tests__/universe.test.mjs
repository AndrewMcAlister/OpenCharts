import { describe, expect, it, vi } from "vitest";

/**
 * The universe is the only place this deployment says which tickers exist and
 * which market they belong to. It is read once, so its rules are load-bearing:
 * bare ids (the vendor keys its responses that way), unique across countries,
 * and terms per market rather than per symbol.
 */
vi.hoisted(() => {
  process.env.LOG = "0";
  process.env.MMDS_SYMBOLS_FILE = "server/__tests__/fixtures/universe.json";
});

const { countryOf, findSymbol, idsByCountry, isKnown, listSymbols, tickSizeOf } = await import("../universe.mjs");

describe("the instrument universe", () => {
  it("loads the symbols this deployment trades", () => {
    expect(listSymbols().map((s) => s.id)).toEqual(["AAPL", "MSFT", "CBA", "QAN"]);
    expect(findSymbol(" aapl ")).toBe(findSymbol("AAPL")); // the browser may send anything
    expect(isKnown("nope")).toBe(false);
  });

  it("lands on one record whatever spelling the caller used", () => {
    // The vendor takes bare or suffixed tickers but answers keyed by the bare one,
    // and the watchlist likes to decorate: all three must be the same instrument.
    for (const spelling of ["CBA", "cba", "CBA.AU", " CBA.AU "]) {
      expect(findSymbol(spelling)).toBe(findSymbol("CBA"));
    }
    expect(findSymbol("AAPL.US")).toBe(findSymbol("AAPL"));
    expect(tickSizeOf("QAN.AU")).toBe(0.02);
    expect(countryOf("msft")).toBe("US");
  });

  it("gives each market its own currency, clock and session", () => {
    const aapl = findSymbol("AAPL");
    const cba = findSymbol("CBA");

    expect([aapl.currency, cba.currency]).toEqual(["USD", "AUD"]);
    expect(aapl.sessionTimezone).toBe("America/New_York");
    expect(cba.sessionTimezone).toBe("Australia/Sydney");
    // The market-closed banner reads these off the symbol: 0 = Sunday, exchange wall clock.
    expect(cba.tradingHours.find((h) => h.dayOfWeek === 1)).toEqual({
      dayOfWeek: 1,
      openTime: "10:00",
      closeTime: "16:00",
    });
    expect(cba.tradingHours).toHaveLength(5); // weekdays; holidays are not modelled here
  });

  it("is a paper instrument: one share per contract, no leverage, no commission", () => {
    const qan = findSymbol("QAN");
    expect(qan).toMatchObject({ contractSize: 1, marginPercent: 100, maxLeverage: 1, commission: 0, isActive: true });
    expect(qan.tickValue).toBe(qan.tickSize);
  });

  it("takes a tick size from the universe when one is listed, and the market's otherwise", () => {
    expect(tickSizeOf("QAN")).toBe(0.02);
    expect(tickSizeOf("AAPL")).toBe(0.01);
    expect(tickSizeOf("UNHEARD")).toBe(0.01); // never undefined: a divide by it follows
  });

  it("groups ids by country for the batched vendor calls", () => {
    const groups = idsByCountry();
    expect(groups.get("US")).toEqual(["AAPL", "MSFT"]);
    expect(groups.get("AU")).toEqual(["CBA", "QAN"]);
  });

  it("refuses to start on a universe where one ticker means two markets", async () => {
    // The file is read on first use, so the failure surfaces at the first lookup
    // rather than at import: the process must not serve a half-loaded universe.
    vi.resetModules();
    process.env.MMDS_SYMBOLS_FILE = "server/__tests__/fixtures/duplicate.json";
    const reloaded = await import("../universe.mjs");
    expect(() => reloaded.listSymbols()).toThrow(/duplicate id AAPL/);
  });
});
