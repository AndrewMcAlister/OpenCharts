import { describe, expect, it, vi } from "vitest";

/**
 * The starting watchlist. This used to be the allow-list for the whole terminal —
 * a ticker absent from it was refused before the market-data service was asked
 * anything, which is how a real symbol could appear to do nothing. registry.mjs owns
 * what exists now; this file's rules are only about reading a curated list: bare ids
 * (the vendor keys its responses that way), one listing per code, and graceful
 * absence.
 */
vi.hoisted(() => {
  process.env.LOG = "0";
  process.env.MMDS_SYMBOLS_FILE = "server/__tests__/fixtures/universe.json";
});

const { bareId, findSymbol, listSymbols } = await import("../universe.mjs");

describe("the seed watchlist", () => {
  it("loads the curated symbols in file order", () => {
    expect(listSymbols().map((s) => s.id)).toEqual(["AAPL", "MSFT", "CBA", "QAN"]);
    expect(findSymbol(" aapl ")).toBe(findSymbol("AAPL")); // the browser may send anything
    expect(findSymbol("nope")).toBeUndefined(); // and absence is now only "not listed"
  });

  it("lands on one entry whatever spelling the caller used", () => {
    // The vendor takes bare or suffixed tickers but answers keyed by the bare one,
    // and the watchlist likes to decorate: all four must be the same row.
    for (const spelling of ["CBA", "cba", "CBA.AU", " CBA.AU "]) {
      expect(findSymbol(spelling)).toBe(findSymbol("CBA"));
    }
    expect(findSymbol("AAPL.US")).toBe(findSymbol("AAPL"));
    expect(bareId("gdx.au")).toBe("GDX");
  });

  it("carries the curation, and nothing invented", () => {
    const qan = findSymbol("QAN");
    expect(qan).toMatchObject({
      id: "QAN",
      name: "QAN",
      displayName: "Quantium Solutions",
      country: "AU",
      tickSize: 0.02, // a per-symbol override the market default does not know about
    });
    // Terms — currency, session, contract size — are registry's business now, per
    // market, so a seed row must not pretend to carry them.
    expect(qan.currency).toBeUndefined();
  });

  it("refuses a file where one ticker means two markets", async () => {
    // The file is read on first use, so the failure surfaces at the first lookup
    // rather than at import: the process must not serve a half-loaded list. One bare
    // code under two countries would collide in the vendor's response keys.
    vi.resetModules();
    process.env.MMDS_SYMBOLS_FILE = "server/__tests__/fixtures/duplicate.json";
    const reloaded = await import("../universe.mjs");
    expect(() => reloaded.listSymbols()).toThrow(/duplicate id AAPL/);
  });

  it("starts empty when there is no file at all", async () => {
    // The case that made the old behaviour a dead end: a deployment with no curated
    // list is one where every symbol is typed, not one that charts nothing.
    vi.resetModules();
    process.env.MMDS_SYMBOLS_FILE = "server/__tests__/fixtures/absent.json";
    const reloaded = await import("../universe.mjs");
    expect(reloaded.listSymbols()).toEqual([]);
  });
});
