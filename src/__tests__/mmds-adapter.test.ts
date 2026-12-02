import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createMmdsMarketData,
  createMmdsPaperAdapter,
} from "../../examples/mmds-adapter/mmds-adapter";
import { DEMO_SYMBOLS } from "@/services/demo/instruments";
import { getLastPrice } from "@/services/demo/engine";

/**
 * The browser half of the local market-data bridge, tested offline: what it asks
 * the API for, what it makes of the answer, and how it drives one shared tick
 * stream. The server side is covered by `server/__tests__/`.
 */

// ── Fakes ────────────────────────────────────────────────────────────────────

class FakeEventSource {
  static instances: FakeEventSource[] = [];

  /** Browsers report the resolved URL, and the adapter compares on it. */
  readonly url: string;
  closed = false;
  onerror: (() => void) | null = null;
  private handlers = new Map<string, ((event: MessageEvent<string>) => void)[]>();

  constructor(url: string) {
    this.url = new URL(url, location.href).href;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, handler: (event: MessageEvent<string>) => void): void {
    const list = this.handlers.get(type) ?? [];
    list.push(handler);
    this.handlers.set(type, list);
  }

  close(): void {
    this.closed = true;
  }

  /** Push one frame, exactly as `data: {...}\\n\\n` would arrive. */
  emit(payload: unknown): void {
    const data = typeof payload === "string" ? payload : JSON.stringify(payload);
    for (const handler of this.handlers.get("message") ?? []) {
      handler({ data } as MessageEvent<string>);
    }
  }
}

const jsonResponse = (body: unknown, status = 200) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;

const UNIVERSE = [
  {
    id: "AAPL",
    name: "AAPL",
    displayName: "Apple Inc.",
    category: "US Equity",
    contractSize: 1,
    tickSize: 0.01,
    tickValue: 0.01,
    marginPercent: 100,
    maxLeverage: 1,
    commission: 0,
    swapLong: 0,
    swapShort: 0,
    tradingHoursStart: null,
    tradingHoursEnd: null,
    isActive: true,
    country: "US",
    currency: "USD",
    sessionTimezone: "America/New_York",
    tradingHours: [],
  },
];

/** Route fetches by pathname; anything unlisted fails the test loudly. */
function routeApi(routes: Record<string, Response | ((url: URL) => Response)>) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), location.href);
      calls.push(`${url.pathname}${url.search}`);
      const route = routes[url.pathname];
      if (!route) throw new Error(`unexpected request: ${url.pathname}`);
      return typeof route === "function" ? route(url) : route;
    }),
  );
  return calls;
}

beforeEach(() => {
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ── Market data ──────────────────────────────────────────────────────────────

describe("createMmdsMarketData", () => {
  it("asks for the window it was given and returns the bars it was handed", async () => {
    const candles = [
      { time: 1_700_000_000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 },
      { time: 1_700_003_600, open: 1.5, high: 2, low: 1, close: 1.25, volume: 7 },
    ];
    const calls = routeApi({
      "/api/candles": () => jsonResponse({ candles, meta: { returned: 2 } }),
    });

    const data = createMmdsMarketData();
    const result = await data.getCandles({
      symbol: "AAPL",
      timeframe: "1h",
      limit: 500,
      fromMs: 1_700_000_000_000,
      toMs: 1_700_003_600_000,
    });

    expect(result).toEqual(candles); // seconds in, seconds out — no unit games
    expect(calls[0]).toBe(
      "/api/candles?symbol=AAPL&timeframe=1h&limit=500&from=2023-11-14T22%3A13%3A20.000Z&to=2023-11-14T23%3A13%3A20.000Z",
    );
  });

  it("leaves out a window it was not given", async () => {
    const calls = routeApi({ "/api/candles": () => jsonResponse({ candles: [] }) });

    await createMmdsMarketData().getCandles({ symbol: "CBA", timeframe: "1d" });

    expect(calls[0]).toBe("/api/candles?symbol=CBA&timeframe=1d");
  });

  it("fails with the status the bridge reported, so the trader sees the reason", async () => {
    routeApi({ "/api/candles": () => jsonResponse({ error: "market_data_unavailable" }, 502) });

    await expect(
      createMmdsMarketData().getCandles({ symbol: "AAPL", timeframe: "1h" }),
    ).rejects.toThrow("/api/candles -> HTTP 502");
  });

  it("loads the universe once and retries after a failed load", async () => {
    let ok = false;
    const calls = routeApi({
      "/api/symbols": () => (ok ? jsonResponse({ symbols: UNIVERSE }) : jsonResponse({}, 503)),
    });

    const data = createMmdsMarketData();
    await expect(data.getSymbols()).rejects.toBeTruthy();
    ok = true;
    const symbols = await data.getSymbols();
    expect(symbols.map((s) => s.name)).toEqual(["AAPL"]);
    await data.getSymbols();

    // Two requests, not three: a failed load must not be cached (the watchlist
    // would otherwise stay empty until reload), and a good one must not repeat.
    expect(calls).toHaveLength(2);
  });

  it("returns every venue the bridge found, in the order it was given", async () => {
    const us = { ...UNIVERSE[0]!, name: "GDX", country: "US" };
    const au = { ...UNIVERSE[0]!, name: "GDX.AU", country: "AU", currency: "AUD" };
    const calls = routeApi({
      "/api/search": () => jsonResponse({ query: "gdx", matches: [us, au] }),
    });

    const matches = await createMmdsMarketData().searchSymbols("gdx");

    // Two rows, not one: collapsing here would undo the server's fan-out.
    expect(matches.map((s) => s.name)).toEqual(["GDX", "GDX.AU"]);
    expect(calls).toEqual(["/api/search?q=gdx"]);
  });

  it("fails loudly when search answers without a matches array", async () => {
    routeApi({ "/api/search": () => jsonResponse({ query: "GDX" }) });

    await expect(createMmdsMarketData().searchSymbols("GDX")).rejects.toThrow(
      "/api/search returned no matches array",
    );
  });

  it("keeps a search outage distinguishable from an unknown symbol", async () => {
    routeApi({ "/api/search": () => jsonResponse({ error: "market_data_unavailable" }, 502) });

    // The hook shows "service unreachable" for a throw and "not found" for `[]`;
    // swallowing the failure here would mislabel an outage as a typo.
    await expect(createMmdsMarketData().searchSymbols("GDX")).rejects.toThrow("/api/search -> HTTP 502");
  });

  it("quotes the tick straddling the last price, and survives a missing quote", async () => {
    routeApi({
      "/api/quote": (url) =>
        url.searchParams.get("symbol") === "MSFT"
          ? jsonResponse({ error: "no_quote" }, 404)
          : jsonResponse({
              quote: { symbol: "AAPL", bid: 199.99, ask: 200.01, last: 200, timestamp: 1_700_000_000_000 },
            }),
    });

    const data = createMmdsMarketData();
    // `getQuote` is optional in the contract; this implementation always has one.
    await expect(data.getQuote!("AAPL")).resolves.toEqual({
      symbol: "AAPL",
      bid: 199.99,
      ask: 200.01,
      timestamp: 1_700_000_000_000,
    });
    await expect(data.getQuote!("MSFT")).resolves.toBeNull(); // no quote is not an exception
  });

  it("falls back to the last price when the feed has no book", async () => {
    routeApi({
      "/api/quote": () =>
        jsonResponse({ quote: { symbol: "AAPL", bid: null, ask: null, last: 200, timestamp: 1_700_000_000_000 } }),
    });

    await expect(createMmdsMarketData().getQuote!("AAPL")).resolves.toMatchObject({ bid: 200, ask: 200 });
  });
});

// ── Tick stream ──────────────────────────────────────────────────────────────

describe("the shared tick stream", () => {
  it("opens one stream for every subscriber and closes it with the last", () => {
    routeApi({});
    const data = createMmdsMarketData();

    const offA = data.subscribe(() => {});
    const offB = data.subscribe(() => {});
    expect(FakeEventSource.instances).toHaveLength(1);

    offA();
    expect(FakeEventSource.instances[0]!.closed).toBe(false);
    offB();
    expect(FakeEventSource.instances[0]!.closed).toBe(true);
  });

  it("reopens with the symbols on screen, so the bridge only polls what is watched", () => {
    routeApi({});
    const data = createMmdsMarketData();
    data.subscribe(() => {});

    data.setSymbolInterest?.(["AAPL", "AAPL", "CBA"]);

    const stream = FakeEventSource.instances.at(-1)!;
    expect(FakeEventSource.instances[0]!.closed).toBe(true);
    expect(stream.url).toContain("/api/stream?symbols=AAPL%2CCBA"); // sorted, de-duplicated
  });

  it("delivers ticks and ignores the sync snapshot and anything malformed", () => {
    routeApi({});
    const data = createMmdsMarketData();
    const seen: string[] = [];
    data.subscribe((event) => seen.push(`${event.type}:${event.symbol}`));

    const stream = FakeEventSource.instances[0]!;
    stream.emit({ type: "sync", symbols: ["AAPL"] });
    stream.emit({ type: "tick", symbol: "AAPL", bid: 199.99, ask: 200.01, timestamp: 1_700_000_000_000 });
    stream.emit("not json");
    stream.emit({ type: "tick", symbol: "AAPL" }); // no prices: nothing to mark

    expect(seen).toEqual(["tick:AAPL"]);
  });

  it("stops delivering once unsubscribed", () => {
    routeApi({});
    const data = createMmdsMarketData();
    const handler = vi.fn();
    const off = data.subscribe(handler);
    const stream = FakeEventSource.instances[0]!;
    const tick = { type: "tick", symbol: "AAPL", bid: 199.99, ask: 200.01, timestamp: 1_700_000_000_000 };

    stream.emit(tick);
    expect(handler).toHaveBeenCalledTimes(1);

    off();
    stream.emit(tick); // a frame that was already in flight must not reach a gone handler
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

// ── Composed with the paper engine ───────────────────────────────────────────

describe("createMmdsPaperAdapter", () => {
  it("registers the universe with the paper engine and marks it from the stream", async () => {
    routeApi({
      "/api/symbols": () => jsonResponse({ symbols: UNIVERSE }),
      "/api/candles": () => jsonResponse({ candles: [] }),
    });

    const adapter = await createMmdsPaperAdapter();
    expect(adapter.name).toBe("mmds-paper");
    expect(adapter.trading).toBeTruthy(); // the bundled paper engine, untouched

    const symbols = await adapter.marketData.getSymbols();
    expect(symbols.map((s) => s.name)).toEqual(["AAPL"]);
    // Registration is fire-and-forget so a slow universe cannot hold up the first
    // chart; it has to land before the first order, and this is the wait for it.
    await vi.waitFor(() => expect(DEMO_SYMBOLS.some((s) => s.name === "AAPL")).toBe(true));
    expect(DEMO_SYMBOLS.filter((s) => s.name === "AAPL")).toHaveLength(1); // registered once

    // The demo feed is not running in this composition, so the engine only learns
    // a price from the stream — without this, positions never move and resting
    // orders never fire.
    FakeEventSource.instances.at(-1)!.emit({
      type: "tick",
      symbol: "AAPL",
      bid: 199.99,
      ask: 200.01,
      timestamp: Date.now(),
    });
    expect(getLastPrice("AAPL")).toBeCloseTo(200, 6);
  });
});
