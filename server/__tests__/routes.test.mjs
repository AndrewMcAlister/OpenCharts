import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";

/**
 * The HTTP surface: routes, status codes, the unit of what comes back, and the
 * Host guard — over a real socket, with only the market-data service faked.
 *
 * Unit tests cannot catch a route reaching for a helper that was never imported,
 * nor see that a symbol asked for as `CBA.AU` has to be polled as `CBA`. Both
 * failed quietly here until this file existed.
 */
vi.hoisted(() => {
  process.env.LOG = "0";
  process.env.MMDS_SYMBOLS_FILE = "server/__tests__/fixtures/universe.json";
  process.env.MMDS_TIMEFRAME_FALLBACK = "";
});

const { listen, close, makeHostGuard } = await import("../index.mjs");
const { stop: stopPump, streamStats } = await import("../stream.mjs");
const { config } = await import("../config.mjs");

const MMDS = config.mmdsBase;
const toBrowser = globalThis.fetch; // the real fetch, for talking to the service under test

/** Every call the bridge made upstream, so "did not spend a vendor unit" is checkable. */
let vendorCalls = [];

const vendorResponses = {
  "/healthz": { status: "ok", vendor_configured: true, version: "0.1.0" },
  "/prices": {
    quotes: {
      CBA: {
        price: 170,
        as_of: "2026-11-26T06:05:00",
        as_of_age_seconds: 9174.3,
        age_seconds: -0.336,
        previous_close: 169,
        change_pct: 0.5,
      },
    },
    fetched: [],
    missing: [],
  },
  "/bars": {
    bars: { CBA: { rows: [{ d: "2026-11-25T00:00:00", o: 168, h: 170, l: 167, c: 169.5, v: 1000 }] } },
    fetched: [],
    complete: true,
    short_history: [],
    requested_sessions: 1,
  },
  "/schedule": { markets: [] },
};

async function vendor(pathname, init) {
  const body = init?.body ? JSON.parse(init.body) : null;
  vendorCalls.push({ pathname, body });
  const reply = vendorResponses[pathname];
  if (!reply) return { ok: false, status: 404, text: async () => JSON.stringify({ error: "no_route" }) };
  return { ok: true, status: 200, text: async () => JSON.stringify(reply) };
}

let port;
const origin = () => `http://127.0.0.1:${port}`;
const get = (path, init) => toBrowser(`${origin()}${path}`, init);

/**
 * Plain `http` for the two cases fetch will not do: forging a `Host` header
 * (undici sets it from the URL, which is exactly the point of the guard), and
 * hanging up on a response that is meant to stay open.
 */
function rawRequest(path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** Attach an SSE client, read what arrives, detach. */
function readFrames(path, { expectData = false } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path, headers: { accept: "text/event-stream" } },
      (res) => {
        let text = "";
        // Bounded by the clock: a client with nothing to poll never receives a
        // data frame at all, and an SSE response does not end by itself.
        const finish = () => {
          clearTimeout(timer);
          req.destroy();
          resolve(text);
        };
        const timer = setTimeout(finish, expectData ? 1_500 : 300);
        res.on("data", (chunk) => {
          text += String(chunk);
          if (expectData ? text.includes("data:") : text.includes("retry:")) finish();
        });
      },
    );
    req.on("error", (error) => {
      if (!/aborted|ECONNRESET/.test(error.code || "")) reject(error);
    });
    req.end();
  });
}

beforeAll(async () => {
  globalThis.fetch = (url, init) =>
    String(url).startsWith(MMDS) ? vendor(new URL(url).pathname, init) : toBrowser(url, init);
  port = await listen(0, "127.0.0.1");
});

afterAll(async () => {
  stopPump(); // attaching an SSE client arms the pump; unref'd, but leave nothing behind
  await close();
  globalThis.fetch = toBrowser;
});

beforeEach(() => {
  vendorCalls = [];
});

describe("/api/health", () => {
  it("says what is up, what is served and what the pump is doing", async () => {
    const { status, body } = await (async () => {
      const res = await get("/api/health");
      return { status: res.status, body: await res.json() };
    })();

    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.symbols).toBe(4); // the fixture universe
    expect(body.upstream).toMatchObject({ base: MMDS, ok: true, status: "ok" });
    expect(body.stream).toMatchObject({ clients: 0, running: false });
    expect(body.policy).toMatchObject({ historyAllowFetch: false, timeframeFallback: null });
    expect(vendorCalls.map((c) => c.pathname)).toEqual(["/healthz"]);
  });

  it("still answers when the market-data service is down", async () => {
    const reply = vendorResponses["/healthz"];
    delete vendorResponses["/healthz"];
    try {
      const body = await (await get("/api/health")).json();
      expect(body.ok).toBe(true); // the terminal must load and report the outage
      expect(body.upstream.ok).toBe(false);
    } finally {
      vendorResponses["/healthz"] = reply;
    }
  });
});

describe("/api/symbols", () => {
  it("serves the universe with terms per market", async () => {
    const body = await (await get("/api/symbols")).json();
    const byId = Object.fromEntries(body.symbols.map((s) => [s.id, s]));

    expect(Object.keys(byId)).toEqual(["AAPL", "MSFT", "CBA", "QAN"]);
    expect(byId.AAPL).toMatchObject({ name: "AAPL", currency: "USD", sessionTimezone: "America/New_York" });
    expect(byId.CBA).toMatchObject({ currency: "AUD", sessionTimezone: "Australia/Sydney" });
    expect(byId.QAN.tickSize).toBe(0.02); // per-symbol override wins over the market default
    expect(byId.CBA.tradingHours[0]).toMatchObject({ dayOfWeek: 1, openTime: "10:00" });
  });
});

describe("/api/quote", () => {
  const quote = async (symbol) => {
    const res = await get(`/api/quote?symbol=${encodeURIComponent(symbol)}`);
    return { status: res.status, body: await res.json() };
  };

  it("builds a book around the last price and asks for the bare ticker", async () => {
    const { status, body } = await quote("CBA.AU");

    expect(status).toBe(200);
    expect(body.quote).toMatchObject({ symbol: "CBA", bid: 169.99, ask: 170.01, last: 170 });
    // One tick each way, never inside it: a half-tick price cannot be filled.
    expect(body.quote.ask - body.quote.bid).toBeCloseTo(0.02, 10);
    // A quote's stamp is UTC (unlike a bar's `d`, which is exchange-local).
    expect(body.quote.timestamp).toBe(Date.parse("2026-11-26T06:05:00Z"));
    // The age reported is the trade's. `age_seconds` is the age of the fetch, and
    // on this box it is negative: clock skew, not a freshly printed tick.
    expect(body.quote.ageSeconds).toBeCloseTo(9174.3, 1);
    expect(body.quote.fetchedAgeSeconds).toBeCloseTo(-0.336, 3);
    expect(vendorCalls).toEqual([{ pathname: "/prices", body: { symbols: ["CBA"], country_code: "AU" } }]);
  });

  it("refuses a symbol outside the universe without asking the vendor for it", async () => {
    const { status, body } = await quote("NOPE");

    expect(status).toBe(404);
    expect(body.error).toBe("unknown_symbol");
    expect(vendorCalls).toEqual([]); // an unknown ticker is a typo, not a metered call
  });

  it("wants a symbol", async () => {
    expect((await get("/api/quote")).status).toBe(400);
  });
});

describe("/api/candles", () => {
  const candles = async (query) => {
    const res = await get(`/api/candles?${query}`);
    return { status: res.status, body: await res.json() };
  };

  it("answers in seconds and says how far back the frame really goes", async () => {
    const { status, body } = await candles("symbol=CBA&timeframe=1d&limit=1");

    expect(status).toBe(200);
    expect(body.candles).toHaveLength(1);
    // src/adapter/types.ts: Candle.time is epoch seconds. A millisecond here is a
    // chart whose candles sit in 55779, and indicators that silently key wrong.
    expect(body.candles[0].time).toBeLessThan(1e11);
    expect(body.meta).toMatchObject({ symbol: "CBA", country: "AU", timeframe: "1d", source: "daily" });
    expect(body.meta.newestOwnedSec).toBeLessThan(1e11);
  });

  it("names the frames it supports when asked for one it does not have", async () => {
    const { status, body } = await candles("symbol=CBA&timeframe=2m");
    expect(status).toBe(400);
    expect(body.error).toBe("bad_request");
    expect(body.detail).toContain("1h");
  });

  it("says there is no 1-minute source rather than inventing one", async () => {
    const { status, body } = await candles("symbol=CBA&timeframe=1m");
    expect(status).toBe(200); // empty is a valid answer; 500 would look like an outage
    expect(body.candles).toEqual([]);
    expect(body.meta.reason).toBe("no_source");
    expect(vendorCalls).toEqual([]);
  });

  it("rejects an unknown symbol and a malformed window", async () => {
    expect((await candles("symbol=NOPE&timeframe=1d")).status).toBe(404);
    expect((await candles("symbol=CBA&timeframe=1d&from=yesterday")).status).toBe(400);
  });

  it("registers interest, so a chart that is open is a chart worth quoting", async () => {
    await candles("symbol=AAPL&timeframe=1d");
    expect(streamStats().polling).toContain("AAPL");
  });
});

describe("/api/stream", () => {
  it("greets a new client with the symbols it is polling", async () => {
    const text = await readFrames("/api/stream?symbols=CBA.AU", { expectData: true });

    expect(text).toContain("retry:");
    const frame = text
      .split("\n\n")
      .find((chunk) => chunk.startsWith("data:"))
      .slice("data: ".length);
    // The one point of the sync frame: the suffixed spelling the browser used has
    // become the bare id the pump polls, so the watchlist and the feed agree.
    expect(JSON.parse(frame)).toMatchObject({ type: "sync" });
    const polling = JSON.parse(frame).symbols;
    expect(polling).toContain("CBA");
    expect(polling).not.toContain("NOPE");
    expect(polling).not.toContain("CBA.AU");
  });

  it("ignores symbols that are not in the universe", async () => {
    const text = await readFrames("/api/stream?symbols=NOPE");
    expect(text).toContain("retry:"); // the connection is fine
    expect(streamStats().polling).not.toContain("NOPE"); // and it costs nothing to poll
  });
});

describe("the edge", () => {
  it("refuses a Host header from elsewhere", async () => {
    const { status, body } = await rawRequest("/api/health", { host: "evil.example" });
    expect(status).toBe(400);
    const parsed = JSON.parse(body);
    expect(parsed.error).toBe("bad_host");
    // The message has to be usable from the box it happened on: this is what a
    // tunnel whose hostname was never listed looks like, and "loopback only" is
    // no help to someone who is deliberately not on loopback.
    expect(parsed.detail).toContain("evil.example");
    expect(parsed.detail).toContain("ALLOWED_HOSTS");
  });

  it("is read-only", async () => {
    expect((await get("/api/symbols", { method: "POST" })).status).toBe(405);
  });

  it("404s an unknown api route rather than serving the app", async () => {
    const res = await get("/api/nonsense");
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("not_found");
  });
});

describe("makeHostGuard", () => {
  it("always answers to loopback, however it is spelled", () => {
    const guard = makeHostGuard("");
    for (const host of ["127.0.0.1", "127.0.0.1:4173", "localhost:5173", "[::1]", "LOCALHOST"]) {
      expect(guard.allowed(host)).toBe(true);
    }
    expect(guard.allowed("charts.example.com")).toBe(false);
  });

  it("accepts the domain a tunnel presents, with or without its port", () => {
    const guard = makeHostGuard("charts.example.com");
    expect(guard.allowed("charts.example.com")).toBe(true);
    expect(guard.allowed("charts.example.com:4173")).toBe(true);
    expect(guard.allowed("Charts.Example.COM")).toBe(true);
    // The apex is a different name, and the tunnel's own error page host is not
    // this origin either.
    expect(guard.allowed("example.com")).toBe(false);
  });

  it("matches one label per star", () => {
    const guard = makeHostGuard("*.example.com");
    expect(guard.allowed("asx.example.com")).toBe(true);
    expect(guard.allowed("deep.inner.example.com")).toBe(false);
    expect(guard.allowed("example.com")).toBe(false);
    expect(guard.allowed("charts.example.com.evil.net")).toBe(false);
  });

  it("turns itself off for a single star, and lists what it accepts", () => {
    const guard = makeHostGuard("*");
    expect(guard.allowed("anything.at.all")).toBe(true);
    expect(guard.listed).toBe("*");
    expect(makeHostGuard(" a.example.com ,, b.example.com ").listed).toContain("a.example.com, b.example.com");
  });

  it("does not treat a missing Host as an attack", () => {
    // HTTP/1.0 clients and health probes send none: there is no name to rebind to.
    expect(makeHostGuard("charts.example.com").allowed(undefined)).toBe(true);
  });
});
