import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The vendor dialect: how naive timestamps become instants, and what a failing
 * call looks like to the caller. Every number here is a date a human checked —
 * `wallToUtc` is the only thing standing between an ASX bar and a chart where the
 * bars land twelve hours out.
 */
vi.hoisted(() => {
  process.env.LOG = "0";
  delete process.env.MMDS_Password;
  delete process.env.MMDS_PASSWORD;
  process.env.MMDS_RETRIES = "2";
  process.env.MMDS_RETRY_BACKOFF_MS = "1";
  process.env.MMDS_RETRY_WINDOW_MS = "10";
  process.env.MMDS_FETCH_GAP_MS = "0";
});

const { getBars, getIntraday, getPrices, naiveToWallMs, parseVendorTime, straddle, wallDateOf, wallToUtc, zoneOf } =
  await import("../mmds.mjs");

/** A fetch Response shaped the way `call()` reads it. */
const reply = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("naive timestamps", () => {
  it("reads a date and a time without going through the machine's zone", () => {
    expect(naiveToWallMs("2026-11-25")).toBe(Date.UTC(2026, 10, 25));
    expect(naiveToWallMs("2026-11-25T15:40:00")).toBe(Date.UTC(2026, 10, 25, 15, 40));
  });

  it("turns exchange-local wall clock into the right instant, DST included", () => {
    // New York is UTC-5 in January and UTC-4 in July. Same wall clock, one hour apart.
    expect(wallToUtc("America/New_York", Date.UTC(2026, 0, 15, 9, 30))).toBe(Date.UTC(2026, 0, 15, 14, 30));
    expect(wallToUtc("America/New_York", Date.UTC(2026, 6, 15, 9, 30))).toBe(Date.UTC(2026, 6, 15, 13, 30));
    // Sydney is UTC+11 in February (summer) and UTC+10 in August.
    expect(wallToUtc("Australia/Sydney", Date.UTC(2026, 1, 10, 10, 0))).toBe(Date.UTC(2026, 1, 9, 23, 0));
    expect(wallToUtc("Australia/Sydney", Date.UTC(2026, 7, 10, 10, 0))).toBe(Date.UTC(2026, 7, 10, 0, 0));
  });

  it("falls back to UTC for a market it does not know", () => {
    expect(zoneOf("de")).toBe("UTC");
    expect(wallToUtc("UTC", Date.UTC(2026, 2, 3, 4, 5))).toBe(Date.UTC(2026, 2, 3, 4, 5));
  });

  it("names the exchange date containing an instant", () => {
    // 2026-07-15T20:00Z is 16:00 in New York (same day) and 06:00 the next day in Sydney.
    const instant = Date.UTC(2026, 6, 15, 20, 0);
    expect(wallDateOf("America/New_York", instant)).toBe("2026-07-15");
    expect(wallDateOf("Australia/Sydney", instant)).toBe("2026-07-16");
  });
});

describe("quote stamps", () => {
  it("reads a naive stamp as UTC and a stamped one as given", () => {
    expect(parseVendorTime("2026-11-25T23:11:04")).toBe(Date.UTC(2026, 10, 25, 23, 11, 4));
    expect(parseVendorTime("2026-11-26T07:50:29.374084+00:00")).toBe(Date.UTC(2026, 10, 26, 7, 50, 29, 374));
    expect(parseVendorTime("")).toBeNaN();
    expect(parseVendorTime(undefined)).toBeNaN();
    // Appending Z to a value that already carries an offset yields NaN, which
    // every caller would silently replace with "now".
    expect(parseVendorTime("2026-11-26T07:50:29+00:00Z")).toBeNaN();
  });
});

describe("calls to the market-data service", () => {
  it("retries a bar call the vendor's store deadlocked on", async () => {
    const fetchMock = vi.fn(async () => reply(500, { error: "deadlock", retryable: true }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(getBars(["AAPL"], "US", 100, false)).rejects.toThrow(/deadlock/);
    expect(fetchMock).toHaveBeenCalledTimes(3); // 1 + MMDS_RETRIES
  });

  it("does not retry a request it answered wrong on purpose", async () => {
    const fetchMock = vi.fn(async () => reply(400, { error: "unknown_country_code" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(getBars(["AAPL"], "ZZ", 100, false)).rejects.toThrow(/unknown_country_code/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry a call that ran past its retry window", async () => {
    const fetchMock = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40)); // MMDS_RETRY_WINDOW_MS is 10
      return reply(500, { error: "deadlock", retryable: true });
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(getBars(["AAPL"], "US", 100, false)).rejects.toThrow(/deadlock/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reports an unreachable service as a transport failure, and a quote is not retried", async () => {
    const fetchMock = vi.fn(async () => {
      throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8003"), { name: "TypeError" });
    });
    vi.stubGlobal("fetch", fetchMock);

    const error = await getPrices(["AAPL"], "US", 15).catch((err) => err);
    expect(error.status).toBe(0);
    expect(error.detail.error).toMatch(/unreachable/);
    expect(fetchMock).toHaveBeenCalledTimes(1); // quotes are cheap: fail fast, the pump retries on its own beat
  });

  it("passes max_age_seconds only when one was asked for", async () => {
    const bodies = [];
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return reply(200, { quotes: {} });
    }));

    await getPrices(["AAPL"], "US", 15);
    await getPrices(["CBA"], "AU");

    expect(bodies[0].max_age_seconds).toBe(15);
    expect("max_age_seconds" in bodies[1]).toBe(false); // the service's own default: answered from its cache, free
  });

  it("anchors an intraday pull to the window a paging chart asked for", async () => {
    const bodies = [];
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return reply(200, { bars: {} });
    }));

    await getIntraday(["AAPL"], "US", "1Hour", 500, true, { from: "2026-11-03", to: "2026-11-04" });
    await getIntraday(["AAPL"], "US", "1Hour", 500, false);

    expect(bodies[0]).toMatchObject({ from: "2026-11-03", to: "2026-11-04", limit: 500 });
    // No edge still means the newest tape. Sending today's date instead would
    // make a first paint a windowed pull with no way to look further back.
    expect("from" in bodies[1] || "to" in bodies[1]).toBe(false);
  });

});

describe("straddle", () => {
  it("puts the book one tick each way, on the grid", () => {
    // MMDS answers one price. Half a tick each way would land between the prices
    // this instrument can trade at, and the ticket rounds to the tick anyway.
    expect(straddle(170, 0.01)).toEqual({ bid: 169.99, ask: 170.01 });
    expect(straddle(355.58, 0.01)).toEqual({ bid: 355.57, ask: 355.59 });
    expect(straddle(170, 0.05)).toEqual({ bid: 169.95, ask: 170.05 });
  });

  it("never quotes inside the spread of an off-tick last price", () => {
    const { bid, ask } = straddle(169.993, 0.01);
    expect(bid).toBeLessThan(169.993);
    expect(ask).toBeGreaterThan(169.993);
    expect(bid * 100 % 1).toBeCloseTo(0, 9);
    expect(ask * 100 % 1).toBeCloseTo(0, 9);
  });

  it("survives a universe entry with no tick size", () => {
    expect(straddle(10, 0)).toEqual({ bid: 9.99, ask: 10.01 });
  });
});
