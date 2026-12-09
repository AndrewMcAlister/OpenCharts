import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Which instruments exist, answered by the market-data service instead of a file.
 *
 * These are the rules that replaced `unknown_symbol`: a typed ticker is priced in a
 * named market or it is nothing, one code is two instruments when two markets price
 * it, and every question asked upstream is one the deployment pays for. The vendor is
 * mocked at its client, so what is asserted is which calls this module decides to make.
 */
vi.hoisted(() => {
  process.env.LOG = "0";
  process.env.MMDS_SYMBOLS_FILE = "server/__tests__/fixtures/universe.json";
  process.env.MMDS_DEFAULT_COUNTRY = "US";
});

/** Calls made upstream, in order: `[method, symbol-or-market]`. */
let calls = [];
/** Codes the market prices, per market. Everything else answers `unpriced`. */
let priced = { US: ["AAPL", "GDX", "SLV", "GLD"], AU: ["CBA", "GDX", "QAN"] };
/**
 * Codes that exist as something other than a listed share, per market and class.
 * `US10Y` is the real case: `/price` refuses it, `/screener` has no row for it, and
 * only `/bars` with `asset_class: "rates"` returns rows.
 */
let barred = { US: { rates: ["US10Y"] }, AU: {} };

vi.mock("../mmds.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getPrice: vi.fn(async (symbol, country) => {
      calls.push(["price", `${symbol}@${country}`]);
      if (!priced[country]?.includes(String(symbol).toUpperCase())) {
        throw new actual.MmdsError("/price", 404, { error: "unpriced" });
      }
      return { symbol, price: 100, as_of: "2026-12-01T21:00:00" };
    }),
    getBars: vi.fn(async (symbols, country, sessions, allowFetch, assetClass) => {
      const id = symbols?.[0];
      calls.push(["bars", `${id}@${country}:${assetClass ?? "shares"}`]);
      // The vendor's rule, enforced here: naming a class the service does not know
      // is a 400 rather than an empty answer. Guessing stays cheap, but a fake that
      // accepted anything would let a typo pass as a probe.
      if (assetClass && !knownClasses.has(assetClass)) {
        throw new actual.MmdsError("/bars", 400, { error: "unknown-asset-class" });
      }
      const owned = barred[country]?.[assetClass] ?? [];
      const hit = owned.includes(String(id).toUpperCase());
      return { bars: { [id]: { symbol: id, rows: hit ? [{ d: "2026-12-01", c: 5.054 }] : [] } } };
    }),
    screenerRows: vi.fn(async (country, filters) => {
      calls.push(["screener", country]);
      // The vendor's contract, enforced here because it was broken once: `in` takes
      // an array. A joined string answers `unsupported-filter`, and the registry
      // treats a refused description as "no name" — so a fake that accepted either
      // shape would let a watchlist of bare tickers pass.
      const [field, op, value] = filters?.[0] ?? [];
      if (field !== "code" || op !== "in" || !Array.isArray(value)) {
        throw new actual.MmdsError("/screener", 400, { error: "unsupported-filter" });
      }
      return value
        .filter((code) => priced[country]?.includes(code))
        .map((code) => ({ code, name: `${code} Holdings`, exchange: country === "AU" ? "ASX" : "NYSEARCA" }));
    }),
  };
});

/** The classes MMDS accepts, copied from its own error text. */
const knownClasses = new Set(["rates", "index", "commodity", "crypto", "fx", "futures"]);

const {
  __resetRegistryForTests,
  assetClassOf,
  keyOf,
  listAll,
  markets,
  parseSymbol,
  registryStats,
  resolve,
  searchSymbols,
  tickSizeOf,
} = await import("../registry.mjs");

beforeEach(() => {
  calls = [];
  priced = { US: ["AAPL", "GDX", "SLV", "GLD"], AU: ["CBA", "GDX", "QAN"] };
  barred = { US: { rates: ["US10Y"] }, AU: {} };
  __resetRegistryForTests();
});

describe("naming a market from the ticker", () => {
  it("reads a bare code as the default market and a suffix as that market", () => {
    expect(parseSymbol("GDX")).toMatchObject({ id: "GDX", country: "US", suffixed: false });
    expect(parseSymbol("gdx.au")).toMatchObject({ id: "GDX", country: "AU", suffixed: true });
    expect(parseSymbol(" CBA.AU ")).toMatchObject({ id: "CBA", country: "AU" });
  });

  it("keeps a suffix that is not a market as part of the code", () => {
    // `BRK.B` is one ticker, not BRK in country "B". Only listed markets split.
    expect(parseSymbol("BRK.B")).toMatchObject({ id: "BRK.B", country: "US", suffixed: false });
  });

  it("has nothing to resolve when there is no code left", () => {
    for (const junk of ["", "   ", ".AU", null, undefined]) expect(parseSymbol(junk)).toBeNull();
  });

  it("keys an instrument by code and market together", () => {
    // The pair that started this: same bare code, two instruments. One key each, so
    // neither can overwrite the other in any map above.
    expect([keyOf("GDX"), keyOf("GDX.AU")]).toEqual(["GDX@US", "GDX@AU"]);
  });

  it("serves only the markets the vendor accepts", () => {
    expect(markets()).toEqual(["US", "AU"]);
  });
});

describe("resolve", () => {
  it("prices a ticker that is on no list", async () => {
    // GDX is in neither the seed file nor any deployment config, and used to be
    // refused with `unknown_symbol` before anything was asked.
    const gdx = await resolve("GDX");
    expect(gdx).toMatchObject({
      id: "GDX",
      name: "GDX",
      country: "US",
      currency: "USD",
      displayName: "GDX Holdings",
      sessionTimezone: "America/New_York",
    });
  });

  it("gives the same code different records per market", async () => {
    const us = await resolve("GDX");
    const au = await resolve("GDX.AU");

    expect([us.name, au.name]).toEqual(["GDX", "GDX.AU"]);
    expect([us.currency, au.currency]).toEqual(["USD", "AUD"]);
    expect([us.sessionTimezone, au.sessionTimezone]).toEqual(["America/New_York", "Australia/Sydney"]);
    // Names have to differ or the watchlist and the tick pump would key them alike.
    expect(us.name).not.toBe(au.name);
  });

  it("suffixes a non-default market even when it was typed bare", async () => {
    // `resolve("GDX")` in an AU-defaulted deployment still needs a name that says
    // which line it is, or the answer cannot be asked for again.
    const au = await resolve("CBA.AU");
    expect(au.name).toBe("CBA.AU");
    expect(await resolve("CBA.AU")).toBe(au); // and the second time is the same object
  });

  it("answers null for a code that market does not price", async () => {
    expect(await resolve("NOPE")).toBeNull();
    // A real ASX code typed bare means US, where it is not priced: the honest answer
    // is "nothing", and the route turns that into a hint about the suffix.
    expect(await resolve("CBA")).toBeNull();
  });

  it("is a paper instrument: one share per contract, no leverage, no commission", async () => {
    const cba = await resolve("CBA.AU");
    expect(cba).toMatchObject({
      contractSize: 1,
      marginPercent: 100,
      maxLeverage: 1,
      commission: 0,
      isActive: true,
    });
    expect(cba.tickValue).toBe(cba.tickSize);
    expect(cba.tradingHours.find((h) => h.dayOfWeek === 1)).toEqual({
      dayOfWeek: 1,
      openTime: "10:00",
      closeTime: "16:00",
    });
  });

  it("asks once and remembers, in both directions", async () => {
    await resolve("GDX");
    const spent = calls.length;
    expect(await resolve("GDX")).toBeTruthy();
    expect(await resolve("gdx")).toBeTruthy(); // spelling is not a new instrument
    expect(calls.length).toBe(spent);

    // A refusal is remembered too, briefly: a symbol being typed one character at a
    // time must not bill the vendor per keystroke.
    await resolve("NOPE");
    const afterRefusal = calls.filter((c) => c[0] === "price").length;
    expect(await resolve("NOPE")).toBeNull();
    expect(calls.filter((c) => c[0] === "price").length).toBe(afterRefusal);
  });

  it("settles existence with one cached read and one description", async () => {
    await resolve("GDX");
    expect(calls).toEqual([
      ["price", "GDX@US"],
      ["screener", "US"],
    ]);
  });

  it("still charts a symbol whose description the vendor refuses", async () => {
    // Names are decoration. A metered call that fails must not cost the chart.
    priced = { US: ["GDX"], AU: [] };
    const { screenerRows } = await import("../mmds.mjs");
    screenerRows.mockRejectedValueOnce(new Error("vendor says no"));

    const gdx = await resolve("GDX");
    expect(gdx).toMatchObject({ id: "GDX", displayName: "GDX" });
  });

  it("keeps the seed's curation for a listed symbol", async () => {
    // QAN is curated with a hand-picked tick size; resolution must not flatten it to
    // the market default. Its name comes from the file, not the vendor.
    const qan = await resolve("QAN.AU");
    expect(qan.tickSize).toBe(0.02);
    expect(tickSizeOf("QAN.AU")).toBe(0.02);
  });

  it("never returns an undefined tick size", async () => {
    expect(tickSizeOf("UNHEARD")).toBe(0.01); // a divide by it follows
    expect(tickSizeOf("")).toBe(0.01);
  });
});

describe("searchSymbols", () => {
  it("returns every venue that prices a bare code, default market first", async () => {
    // The bug this exists for: `gdx` is a US ETF and an ASX one at a different price.
    // A single answer would silently chart whichever market happened to be default.
    const matches = await searchSymbols("gdx");
    expect(matches.map((s) => [s.name, s.country, s.currency])).toEqual([
      ["GDX", "US", "USD"],
      ["GDX.AU", "AU", "AUD"],
    ]);
  });

  it("scopes an explicitly suffixed code to the market it names", async () => {
    expect((await searchSymbols("gdx.au")).map((s) => s.name)).toEqual(["GDX.AU"]);
    expect((await searchSymbols("gdx.us")).map((s) => s.name)).toEqual(["GDX"]);
  });

  it("finds a bare code that only one venue prices, so it can open directly", async () => {
    expect((await searchSymbols("cba")).map((s) => s.name)).toEqual(["CBA.AU"]);
  });

  it("answers empty when no venue prices the code, and for no code at all", async () => {
    expect(await searchSymbols("NOPE")).toEqual([]);
    expect(await searchSymbols("  ")).toEqual([]);
  });

  it("fails instead of reporting a partial list when a market cannot be asked", async () => {
    // With US down and AU still answering, GDX.AU exists — but returning it alone
    // would make the list look complete while silently hiding the US listing.
    const { getPrice, MmdsError } = await import("../mmds.mjs");
    getPrice.mockRejectedValueOnce(new MmdsError("/price", 0, { error: "unreachable: ECONNREFUSED" }));

    await expect(searchSymbols("gdx")).rejects.toThrow(/unreachable/);
  });

  it("does not ask twice for the same search", async () => {
    await searchSymbols("GDX");
    const spent = calls.length;
    await searchSymbols("gdx");
    expect(calls.length).toBe(spent);
  });
});

describe("curated spot aliases", () => {
  // XAGUSD and XAUUSD are the codes traders type most after crypto, and the ones
  // no listed market prices: the vendor has no spot-metal data at all (probed,
  // metered, `Ticker Not Found`). Without the map the terminal answers "Not Found"
  // for both; with it, they chart the funds that stand in — labelled as proxies.
  it("rewrites a spot code to the fund that stands in for it, before anything is asked", () => {
    expect(parseSymbol("XAGUSD")).toMatchObject({ id: "SLV", country: "US", key: "SLV@US", aliasFor: "XAGUSD" });
    expect(parseSymbol("xauusd")).toMatchObject({ id: "GLD", aliasFor: "XAUUSD" });
    // A code with no alias is untouched.
    expect(parseSymbol("GDX")).not.toHaveProperty("aliasFor");
  });

  it("resolves the alias without ever asking the market for the spot code", async () => {
    const rec = await resolve("XAGUSD");
    expect(rec).toMatchObject({ id: "SLV", name: "SLV", country: "US", aliasFor: "XAGUSD" });
    // The rewrite happens at parse time, so the spot code never reaches the vendor.
    expect(calls.filter(([, sym]) => sym.startsWith("XAGUSD"))).toEqual([]);
    expect(calls.some(([kind, sym]) => kind === "price" && sym === "SLV@US")).toBe(true);
  });

  it("keeps the alias off the target's own record and cache", async () => {
    await resolve("XAGUSD");
    const plain = await resolve("SLV");
    expect(plain.aliasFor).toBeUndefined();
    // The cached target record is the same object however it is asked for.
    expect(await resolve("SLV")).toBe(plain);
  });

  it("answers a search with the single venue and the substitution named", async () => {
    const matches = await searchSymbols("XAGUSD");
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ name: "SLV", country: "US", aliasFor: "XAGUSD" });
    // A curated proxy has one venue: the other market is not asked.
    expect(calls.some(([kind, sym]) => sym === "SLV@AU")).toBe(false);
  });

  it("leaves a code no market prices as null, alias or no alias", async () => {
    expect(await resolve("ZZZZZZ")).toBeNull();
    expect(await searchSymbols("ZZZZZZ")).toEqual([]);
  });
});

describe("instruments that are not shares", () => {
  it("charts a series the price endpoint refuses but the bar endpoint serves", async () => {
    // US10Y, the US 10-year yield: `unpriced` on /price, no row in /screener, and
    // /bars returns it under rates. Before this probe the bridge answered 404 and
    // there was nothing to argue with.
    const us10y = await resolve("US10Y");
    expect(us10y).toMatchObject({ id: "US10Y", country: "US", assetClass: "rates", isActive: true });
    expect(us10y.name).toBe("US10Y");
  });

  it("names the class on every later bar request", async () => {
    await resolve("US10Y");
    expect(assetClassOf("US10Y")).toBe("rates");
  });

  it("sends no class for a share, so equity calls are unchanged upstream", async () => {
    await resolve("GDX");
    expect(assetClassOf("GDX")).toBeUndefined();
  });

  it("probes with cached reads only — an existence test cannot bill the vendor", async () => {
    await resolve("US10Y");
    // Every probe call must be `allow_fetch: false`; one that fetched would spend a
    // unit per class tried, and six classes per keystroke is how a meter gets burned.
    const { getBars } = await import("../mmds.mjs");
    expect(getBars.mock.calls.length).toBeGreaterThan(0);
    for (const call of getBars.mock.calls) {
      expect(call[3]).toBe(false);
    }
  });

  it("asks the screener nothing about a rate — no row describes it", async () => {
    await resolve("US10Y");
    expect(calls.filter((c) => c[0] === "screener")).toHaveLength(0);
  });

  it("ticks a yield finely enough to see it move", async () => {
    const us10y = await resolve("US10Y");
    // The equity default would flatten a series around 5.054 into one straight line.
    expect(us10y.tickSize).toBeLessThanOrEqual(0.01);
    expect(tickSizeOf("US10Y")).toBe(us10y.tickSize);
  });

  it("groups it somewhere honest rather than leaving it unsorted", async () => {
    const us10y = await resolve("US10Y");
    expect(us10y.category).toBe("US Rates");
  });

  it("still answers null for a code no endpoint serves", async () => {
    expect(await resolve("NOPE")).toBeNull();
    // Refused once, remembered: typing one more character must not retry six classes.
    const probes = calls.filter((c) => c[0] === "bars").length;
    expect(probes).toBeGreaterThan(0);
    await resolve("NOPE");
    expect(calls.filter((c) => c[0] === "bars").length).toBe(probes);
  });

  it("does not find a share's price in another class", async () => {
    // A code priced nowhere in AU stays missing there even though rates exist in US:
    // the probe is per market, or every ASX typo would resolve to a US yield.
    expect(await resolve("US10Y.AU")).toBeNull();
  });
});

describe("listAll", () => {
  it("describes the whole seed in one call per market", async () => {
    const list = await listAll();

    // Two markets in the fixture, so two screener calls — not one per symbol. A
    // sixty-row watchlist billed sixty times would make opening the panel a spend.
    expect(calls.filter((c) => c[0] === "screener")).toHaveLength(2);
    expect(list.map((s) => s.id).sort()).toEqual(["AAPL", "CBA", "MSFT", "QAN"]);
  });

  it("gives every seed row its own readable name", async () => {
    const list = await listAll();
    const names = list.map((s) => s.name);

    // The ASX rows are suffixed even though they were seeded bare, or the watchlist
    // would offer `CBA` as a name that resolves to a different market's instrument.
    expect(names).toEqual(expect.arrayContaining(["AAPL", "CBA.AU", "QAN.AU"]));
    expect(new Set(names).size).toBe(names.length);
  });

  it("adds what was resolved since, without duplicating the seed", async () => {
    await listAll();
    await resolve("GDX");
    const list = await listAll();

    expect(list.map((s) => s.name)).toContain("GDX");
    expect(list.filter((s) => s.name === "AAPL")).toHaveLength(1);
    expect(registryStats().resolved).toBe(1);
  });

  it("describes the seed once, however often the list is opened", async () => {
    await listAll();
    const after = calls.length;
    await listAll();
    await listAll();
    expect(calls.length).toBe(after);
  });
});
