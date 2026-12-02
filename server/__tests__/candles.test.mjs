import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * History: the adapter's candle request in, the vendor's bars out. The things
 * worth being sure about are the ones that fail quietly — the unit of `time`,
 * the `toMs` edge, which frame was actually served, and how far back the tape
 * really goes.
 */
vi.hoisted(() => {
  process.env.LOG = "0";
  process.env.MMDS_SYMBOLS_FILE = "server/__tests__/fixtures/universe.json";
  process.env.MMDS_TIMEFRAME_FALLBACK = "";
});

// Real time helpers, faked endpoints: this file is about mapping and windowing.
vi.mock("../mmds.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  getBars: vi.fn(),
  getIntraday: vi.fn(),
}));

const { getCandles, resolveFrame, SUPPORTED_TIMEFRAMES, __resetCandleCacheForTests } = await import(
  "../candles.mjs"
);
const { getBars, getIntraday } = await import("../mmds.mjs");

/** Vendor row: naive exchange-local wall clock, no offset. */
const row = (d, o, h, l, c, v = 100) => ({ d, o, h, l, c, v });

const intradayPayload = (id, rows) => ({
  bars: { [id]: { rows } },
  fetched: [id],
  complete: true,
});

const dailyPayload = (id, rows) => ({
  bars: { [id]: { rows } },
  fetched: [],
  complete: true,
  short_history: [],
  requested_sessions: rows.length,
});

/** Wall clock in New York -> the epoch seconds a candle must carry. */
const nySec = (isoLocal) => Date.parse(`${isoLocal}Z`) / 1000 + 5 * 3600;

beforeEach(() => {
  getBars.mockReset();
  getIntraday.mockReset();
  // The window cache is module state; without this the first test's bars answer
  // every later request for the same (symbol, frame).
  __resetCandleCacheForTests();
});

describe("frames", () => {
  it("accepts the spellings the terminal sends and normalises them", () => {
    expect(resolveFrame("1h").mmds).toBe("1Hour");
    expect(resolveFrame("60m").mmds).toBe("1Hour");
    expect(resolveFrame("4h").ms).toBe(240 * 60_000);
    expect(resolveFrame("1w")).toMatchObject({ daily: true, weekly: true });
    expect(resolveFrame("2h")).toBeNull();
  });

  it("answers 1m with nothing, because the vendor has no 1-minute frame", () => {
    expect(SUPPORTED_TIMEFRAMES).toContain("1m");
    expect(resolveFrame("1m")).toEqual({ empty: true, substitute: "1m" });
  });

  it("serves the opted-in substitute for 1m and says which frame it was", async () => {
    const { config } = await import("../config.mjs");
    config.timeframeFallback = "5m";
    try {
      expect(resolveFrame("1m")).toMatchObject({ mmds: "5Min", substitute: "1m" });

      getIntraday.mockResolvedValue(intradayPayload("CBA", [row("2026-11-20T10:00:00", 1, 1, 1, 1)]));
      const { candles, meta } = await getCandles({ symbol: "CBA", timeframe: "1m" });

      expect(candles).toHaveLength(1);
      expect(meta.frame).toBe("5Min");
      expect(meta.substitute).toBe("1m"); // the chart asked for 1m; be explicit about what it got
    } finally {
      config.timeframeFallback = "";
    }
  });
});

describe("candles", () => {
  it("converts exchange-local bars to epoch seconds", async () => {
    getIntraday.mockResolvedValue(intradayPayload("AAPL", [row("2026-11-20T09:30:00", 10, 12, 9, 11)]));

    const { candles } = await getCandles({ symbol: "AAPL", timeframe: "1h" });

    expect(candles).toHaveLength(1);
    // 09:30 in New York in November is 14:30Z.
    expect(candles[0].time).toBe(Date.UTC(2026, 10, 20, 14, 30) / 1000);
    // The contract's unit check: a millisecond timestamp would be ~1e12.
    expect(candles[0].time).toBeLessThan(1e11);
    expect(candles[0]).toEqual({ time: candles[0].time, open: 10, high: 12, low: 9, close: 11, volume: 100 });
    // `bucketMs` is internal bookkeeping and must not reach the browser.
    expect("bucketMs" in candles[0]).toBe(false);
  });

  it("returns the newest `limit` bars, oldest first", async () => {
    getIntraday.mockResolvedValue(
      intradayPayload(
        "AAPL",
        [
          row("2026-11-20T09:30:00", 1, 1, 1, 1),
          row("2026-11-20T10:30:00", 2, 2, 2, 2),
          row("2026-11-20T11:30:00", 3, 3, 3, 3),
          row("2026-11-20T12:30:00", 4, 4, 4, 4),
        ],
      ),
    );

    const { candles } = await getCandles({ symbol: "AAPL", timeframe: "1h", limit: 2 });

    expect(candles.map((c) => c.open)).toEqual([3, 4]);
    const times = candles.map((c) => c.time);
    expect([...times].sort((a, b) => a - b)).toEqual(times);
  });

  it("treats toMs as exclusive, which is how the chart pages backwards", async () => {
    const rows = [
      row("2026-11-20T09:30:00", 1, 1, 1, 1),
      row("2026-11-20T10:30:00", 2, 2, 2, 2),
      row("2026-11-20T11:30:00", 3, 3, 3, 3),
    ];
    getIntraday.mockResolvedValue(intradayPayload("MSFT", rows));

    const recent = await getCandles({ symbol: "MSFT", timeframe: "1h" });
    const oldestSec = recent.candles[0].time;
    const older = await getCandles({ symbol: "MSFT", timeframe: "1h", toMs: oldestSec * 1000 });

    // Same boundary as a request must not return that bar again, or scroll-back
    // hands the chart the same bar forever.
    expect(older.candles).toEqual([]);
    // The request is past the newest tape, so it is a window of its own: MMDS
    // must be asked for those sessions, not for the newest 500 buckets again.
    expect(getIntraday).toHaveBeenCalledTimes(2);
    expect(getIntraday.mock.calls[1][5]).toMatchObject({ from: "2026-07-22", to: "2026-11-20" });
  });

  it("pages with the window the chart asked for, not the newest tape", async () => {
    getIntraday.mockImplementation(async (_symbols, _country, _frame, _limit, _allow, window) => {
      // A window-less request returns the newest tape, which is what the old
      // bridge did for every page; answering the window is the behaviour under
      // test, and only that answer contains the older bar.
      if (!window) return intradayPayload("AAPL", [row("2026-11-20T11:30:00", 4, 4, 4, 4)]);
      return intradayPayload("AAPL", [
        row(`${window.from}T09:30:00`, 1, 1, 1, 1),
        row(`${window.to}T09:30:00`, 2, 2, 2, 2),
      ]);
    });

    const { candles } = await getCandles({
      symbol: "AAPL",
      timeframe: "1h",
      fromMs: Date.UTC(2026, 10, 18, 14, 30),
      toMs: Date.UTC(2026, 10, 20, 15, 30),
    });

    expect(getIntraday).toHaveBeenCalledTimes(1);
    // Both are exchange-local session dates, and `to` is inclusive: 15:30Z on
    // the 20th is still the 20th's session, so nothing is filed under the 21st.
    expect(getIntraday.mock.calls[0][5]).toEqual({ from: "2026-11-18", to: "2026-11-20" });
    expect(candles.map((c) => c.open)).toEqual([1, 2]);
  });

  it("derives a window from toMs alone, so scroll-back leaves the newest tape", async () => {
    const asked = [];
    getIntraday.mockImplementation(async (_symbols, _country, _frame, _limit, _allow, window) => {
      asked.push(window);
      // The first paint's bar is newer than the page's `toMs`, so an
      // unwindowed answer would come back empty and scroll-back would stall.
      if (!window) return intradayPayload("AAPL", [row("2026-11-20T11:30:00", 5, 5, 5, 5)]);
      return intradayPayload("AAPL", [row(`${window.from}T09:30:00`, 3, 3, 3, 3)]);
    });

    const recent = await getCandles({ symbol: "AAPL", timeframe: "1h" });
    const oldestMs = recent.candles[0].time * 1000;
    const older = await getCandles({ symbol: "AAPL", timeframe: "1h", toMs: oldestMs });

    expect(asked).toHaveLength(2);
    expect(asked[1].to).toBe("2026-11-20");
    expect(asked[1].from < "2026-11-19").toBe(true); // wide enough for 500 hourly buckets
    expect(older.candles.map((c) => c.open)).toEqual([3]);
    expect(older.meta.tapeWindow).toEqual(asked[1]);
  });

  it("sizes a four-hour window inside the vendor's 600-day depth", async () => {
    getIntraday.mockResolvedValue(intradayPayload("AAPL", []));

    await getCandles({ symbol: "AAPL", timeframe: "4h", toMs: Date.UTC(2026, 10, 20, 15, 30) });

    const asked = getIntraday.mock.calls[0][5];
    expect(asked.to).toBe("2026-11-20");
    // 500 4h buckets need about 250 sessions. Sizing from one bucket per
    // session instead of two hits the 600-day vendor cap, and both window
    // dates are inclusive, so the request would span 601 days and be refused.
    expect(asked.from).toBe("2025-12-02");
    const days = (Date.parse(`${asked.to}T00:00:00Z`) - Date.parse(`${asked.from}T00:00:00Z`)) / 86_400_000 + 1;
    expect(days).toBeLessThanOrEqual(600);
  });

  it("caches per window: the same page is free, the next page is not", async () => {
    getIntraday.mockResolvedValue(intradayPayload("AAPL", []));
    const page = {
      symbol: "AAPL",
      timeframe: "1h",
      fromMs: Date.UTC(2026, 10, 18, 14, 30),
      toMs: Date.UTC(2026, 10, 19, 14, 30),
    };

    await getCandles(page);
    await getCandles(page);
    expect(getIntraday).toHaveBeenCalledTimes(1); // a repaint of the same page

    await getCandles({ ...page, fromMs: Date.UTC(2026, 10, 17, 14, 30), toMs: Date.UTC(2026, 10, 18, 14, 30) });
    expect(getIntraday).toHaveBeenCalledTimes(2); // the page one session older
  });

  it("reports how far back this (symbol, frame) actually reaches", async () => {
    const rows = [
      row("2026-11-19T09:30:00", 1, 1, 1, 1),
      row("2026-11-20T09:30:00", 2, 2, 2, 2),
      row("2026-11-20T10:30:00", 3, 3, 3, 3),
    ];
    getIntraday.mockResolvedValue(intradayPayload("QAN", rows));

    const { candles, meta } = await getCandles({ symbol: "QAN", timeframe: "1h", limit: 2 });

    expect(meta.returned).toBe(2);
    expect(meta.available).toBe(3);
    // The tape holds one bar the request did not ask for, a day earlier: that is
    // how far back this frame reaches, which is what tells the chart to stop
    // scrolling. (`timestamp` is not a field a vendor row has, so reading it here
    // used to report null forever.)
    expect(meta.oldestOwnedSec).toBe(candles[0].time - 24 * 3600);
    expect(meta.newestOwnedSec).toBe(candles[1].time);
    expect(meta.oldestOwnedSec).toBeLessThan(1e11);
  });

  it("asks the vendor once for a (symbol, frame) however many charts ask", async () => {
    getIntraday.mockResolvedValue(
      intradayPayload("CBA", [row("2026-11-20T10:00:00", 1, 1, 1, 1), row("2026-11-20T11:00:00", 2, 2, 2, 2)]),
    );

    await getCandles({ symbol: "CBA", timeframe: "1h", limit: 100 });
    await getCandles({ symbol: "CBA", timeframe: "1h", limit: 20 });
    const { candles } = await getCandles({ symbol: "CBA", timeframe: "1h" });

    expect(getIntraday).toHaveBeenCalledTimes(1);
    expect(candles).toHaveLength(2);
    // The vendor call is always for the whole owned tape, whatever the chart asked for.
    expect(getIntraday.mock.calls[0][3]).toBe(500);
  });

  it("aggregates weeks from daily bars, split on exchange-local Mondays", async () => {
    getBars.mockResolvedValue(
      dailyPayload("AAPL", [
        row("2026-11-18"), // Wednesday
        row("2026-11-20"), // Friday
        row("2026-11-23"), // Monday: a new week on the exchange's calendar
        row("2026-11-24"), // Tuesday
      ].map((r, i) => ({ ...r, o: i + 1, h: i + 10, l: i, c: i + 5, v: 10 }))),
    );

    const { candles, meta } = await getCandles({ symbol: "AAPL", timeframe: "1w", limit: 10 });

    expect(candles).toHaveLength(2);
    // Both weeks start Monday 00:00 on the exchange's clock, which is 05:00Z
    // while New York is on EST.
    expect(candles[0].time).toBe(Date.UTC(2026, 10, 16, 5, 0) / 1000);
    expect(nySec("2026-11-16T00:00")).toBe(candles[0].time);
    expect(candles[1].time).toBe(Date.UTC(2026, 10, 23, 5, 0) / 1000);
    // Open of the first day, close of the last, extremes across the week, volume summed.
    expect(candles[0]).toMatchObject({ open: 1, close: 6, high: 11, low: 0, volume: 20 });
    expect(meta.frame).toBe("1w");
    expect(meta.sessions).toBeGreaterThanOrEqual(10 * 5);
  });

  it("is honest about a timeframe with no source", async () => {
    const { candles, meta } = await getCandles({ symbol: "AAPL", timeframe: "1m" });

    expect(candles).toEqual([]);
    expect(meta.reason).toBe("no_source");
    expect(meta.detail).toMatch(/MMDS_TIMEFRAME_FALLBACK/);
    expect(getIntraday).not.toHaveBeenCalled();
  });

  it("refuses a frame it cannot serve, and takes any ticker the route has resolved", async () => {
    // A symbol is no longer checked against a list here: `/api/candles` resolves it
    // against the market-data service first, so this layer's only symbol error is one
    // with no code left in it. An unknown code answers empty rather than 404 — the
    // route above already said whether it exists.
    await expect(getCandles({ symbol: ".AU", timeframe: "1h" })).rejects.toMatchObject({ status: 400 });
    await expect(getCandles({ symbol: "AAPL", timeframe: "2h" })).rejects.toMatchObject({ status: 400 });

    getIntraday.mockResolvedValue(intradayPayload("NOPE", []));
    const { candles, meta } = await getCandles({ symbol: "NOPE", timeframe: "1h" });
    expect(candles).toEqual([]);
    expect(meta.symbol).toBe("NOPE");
  });

  it("strips the market suffix the watchlist adds and keeps the bare key", async () => {
    getIntraday.mockResolvedValue(intradayPayload("AAPL", [row("2026-11-20T09:30:00", 1, 1, 1, 1)]));

    const { meta } = await getCandles({ symbol: "AAPL.US", timeframe: "1h" });

    expect(meta.symbol).toBe("AAPL");
    expect(meta.country).toBe("US");
    expect(getIntraday.mock.calls[0][0]).toEqual(["AAPL"]); // the vendor keys by bare ticker
  });
});
