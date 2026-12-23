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
  delete process.env.MMDS_Password;
  delete process.env.MMDS_PASSWORD;
  process.env.MMDS_SYMBOLS_FILE = "server/__tests__/fixtures/universe.json";
  process.env.MMDS_TIMEFRAME_FALLBACK = "";
  // The production lane pauses a second between bar calls so the vendor's store
  // cannot deadlock with itself. A code no market prices costs one probe per asset
  // class per market, which would put every such test over its budget.
  process.env.MMDS_FETCH_GAP_MS = "0";
  // The fixture's AU names are the interesting case: bare tickers mean US, so a
  // test that wants CBA has to spell it. Left default otherwise, resolution would
  // look up CBA in the wrong market and the fake vendor would answer anyway.
  process.env.MMDS_DEFAULT_COUNTRY = "US";
});

const { listen, close, makeHostGuard } = await import("../index.mjs");
const { stop: stopPump, streamStats } = await import("../stream.mjs");
const { config } = await import("../config.mjs");
const { __resetRegistryForTests } = await import("../registry.mjs");

const MMDS = config.mmdsBase;
const toBrowser = globalThis.fetch; // the real fetch, for talking to the service under test

/** Every call the bridge made upstream, so "did not spend a vendor unit" is checkable. */
let vendorCalls = [];
/** When true, the fake service behaves like a socket that cannot be reached. */
let vendorDown = false;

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

/** What the vendor says about a code when asked to describe it. */
const screenerRowsByCode = {
  GDX: { code: "GDX", name: "VanEck Gold Miners ETF", exchange: "NYSEARCA", sector: "" },
  // The fund the spot-metal aliases stand in for: a listed ETF, so the screener has
  // a row for it — the spot codes themselves (XAGUSD, XAUUSD) never get this far.
  SLV: { code: "SLV", name: "iShares Silver Trust", exchange: "NYSEARCA", sector: "" },
};

/**
 * A quote payload for one ticker, standing in for a market that prices it. Note the
 * shape: `/price/{symbol}` answers with the quote itself, while `/prices` wraps
 * quotes in `{ quotes: {...} }`. Getting these two confused reads every symbol as
 * unpriced, which is exactly what this fake exists to catch.
 */
function priceFor(symbol) {
  return {
    symbol,
    price: 170,
    as_of: "2026-11-26T06:05:00",
    as_of_age_seconds: 9174.3,
    age_seconds: -0.336,
    previous_close: 169,
    change_pct: 0.5,
  };
}

/**
 * The bridge asks three kinds of question upstream, and which one was asked is the
 * interesting half of every cost assertion below: `/price/{code}` settles whether
 * an instrument exists at all, `/prices` is the pollable batch, and `/screener`
 * describes a code rather than price it.
 */
async function vendor(url, init) {
  const body = init?.body ? JSON.parse(init.body) : null;
  const { pathname, search } = new URL(String(url));
  // The query is kept: `max_age_seconds` is what decides whether a read costs the
  // vendor anything, so it belongs in every cost assertion.
  vendorCalls.push({ pathname: pathname + search, body });
  if (vendorDown) throw new TypeError("fetch failed");
  if (pathname === "/screener") {
    // Answer only the codes this fixture knows about, so an unpriced ticker still
    // looks unpriced rather than gaining a name from nowhere. `in` must carry an
    // array — that is what MMDS requires, and it is asserted here rather than trusted.
    const [field, op, value] = body?.filters?.[0] ?? [];
    if (field !== "code" || op !== "in" || !Array.isArray(value)) {
      return {
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: "unsupported-filter" }),
      };
    }
    const wanted = value.filter(Boolean);
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ rows: wanted.map((code) => screenerRowsByCode[code]).filter(Boolean) }),
    };
  }
  if (pathname === "/bars" || pathname === "/bars/intraday") {
    // Answer per code and per class. A canned payload for every request would hand
    // rows to the registry's existence probe whatever it asked, so any typo would
    // come back as a rate. An unnamed class is the service's own default — shares —
    // which is what every equity call sends, so those keep their fixture rows.
    const named = body?.asset_class;
    const wanted = (body?.symbols ?? []).filter((s) =>
      named ? s === "US10Y" && named === "rates" : !/^NOPE/.test(s),
    );
    const bars = {};
    for (const symbol of wanted) {
      bars[symbol] = {
        symbol,
        rows: [{ d: "2026-12-01", o: 168, h: 170, l: 167, c: 169.5, v: 1000 }],
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ bars, fetched: [], complete: true, short_history: [], requested_sessions: 1 }),
    };
  }
  // `/price/{symbol}` is the existence test, so it answers per ticker rather than
  // from one canned payload. `NOPE` stands for anything a market refuses.
  const single = /^\/price\/(.+)$/.exec(pathname);
  if (single) {
    const symbol = decodeURIComponent(single[1]);
    if (/^NOPE/.test(symbol)) {
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: "unpriced" }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(priceFor(symbol)) };
  }
  const reply = vendorResponses[pathname];
  if (pathname === "/prices") {
    // Answer for whatever was asked, so a ticker the registry resolves is priced on
    // the quote call too. `NOPE` again stands for anything no market will price.
    const quotes = {};
    for (const symbol of body?.symbols ?? []) if (!/^NOPE/.test(symbol)) quotes[symbol] = priceFor(symbol);
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ quotes, fetched: [], missing: [] }),
    };
  }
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
    String(url).startsWith(MMDS) ? vendor(String(url), init) : toBrowser(url, init);
  port = await listen(0, "127.0.0.1");
});

afterAll(async () => {
  stopPump(); // attaching an SSE client arms the pump; unref'd, but leave nothing behind
  await close();
  globalThis.fetch = toBrowser;
});

beforeEach(() => {
  vendorCalls = [];
  vendorDown = false;
  // Resolution caches what it learns for hours; without this, one test's symbol
  // answers another's and "did it ask the vendor?" means nothing.
  __resetRegistryForTests();
});

describe("/api/health", () => {
  it("says what is up, what is served and what the pump is doing", async () => {
    const { status, body } = await (async () => {
      const res = await get("/api/health");
      return { status: res.status, body: await res.json() };
    })();

    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.symbols).toBe(4); // the fixture seed; anything else is resolved on demand
    expect(body.upstream).toMatchObject({ base: MMDS, ok: true, status: "ok" });
    expect(body.stream).toMatchObject({ clients: 0, running: false });
    expect(body.registry).toMatchObject({ defaultCountry: "US" });
    expect(body.policy).toMatchObject({ historyAllowFetch: false, timeframeFallback: null });
    // Health is free. The watchlist count comes from the seed file rather than by
    // asking the vendor what it has, because this route is polled.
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
  it("serves the seed watchlist with terms per market", async () => {
    const body = await (await get("/api/symbols")).json();
    const byId = Object.fromEntries(body.symbols.map((s) => [s.id, s]));

    expect(body.symbols.map((s) => s.id).sort()).toEqual(["AAPL", "CBA", "MSFT", "QAN"]);
    expect(byId.AAPL).toMatchObject({ name: "AAPL", currency: "USD", sessionTimezone: "America/New_York" });
    // Seeded in the other market, so its wire name carries the suffix it would need to
    // be asked for again. A bare `CBA` means the US default market and is a different
    // instrument; the watchlist must not offer the ambiguous spelling.
    expect(byId.CBA).toMatchObject({ name: "CBA.AU", currency: "AUD", sessionTimezone: "Australia/Sydney" });
    expect(byId.QAN.tickSize).toBe(0.02); // per-symbol override wins over the market default
    expect(byId.CBA.tradingHours[0]).toMatchObject({ dayOfWeek: 1, openTime: "10:00" });
  });

  it("fills names and venues from the vendor in one batched call per market", async () => {
    const body = await (await get("/api/symbols")).json();
    const qan = body.symbols.find((s) => s.id === "QAN");

    // Two markets in the seed file, so two screener calls — not one per symbol. A
    // sixty-row watchlist billed sixty times would make opening the panel a spend.
    expect(vendorCalls.filter((c) => c.pathname === "/screener").map((c) => c.body.country_code).sort()).toEqual([
      "AU",
      "US",
    ]);
    // A code the fake vendor has nothing to say about keeps the name from the file:
    // resolution adds description, it never invents one.
    expect(qan.displayName).toBe("Quantium Solutions");
  });
});

describe("/api/resolve", () => {
  const resolve = async (...symbols) => {
    const res = await get(`/api/resolve?symbols=${symbols.map(encodeURIComponent).join(",")}`);
    return { status: res.status, body: await res.json() };
  };

  it("prices a ticker that is on no list, with the market its suffix names", async () => {
    const { status, body } = await resolve("GDX.AU");

    expect(status).toBe(200);
    // The whole point: GDX was never in universe.json and used to be refused.
    expect(body.symbols["GDX.AU"]).toMatchObject({
      id: "GDX",
      name: "GDX.AU",
      country: "AU",
      currency: "AUD",
      displayName: "VanEck Gold Miners ETF",
      sessionTimezone: "Australia/Sydney",
    });
  });

  it("reads a bare ticker as the default market and suffixes it in the other", async () => {
    const us = (await resolve("GDX")).body.symbols.GDX;
    expect(us).toMatchObject({ name: "GDX", country: "US", currency: "USD" });

    // Same code, different instrument — two rows that must never collapse into one.
    const au = (await resolve("GDX.AU")).body.symbols["GDX.AU"];
    expect([us.name, au.name]).toEqual(["GDX", "GDX.AU"]);
  });

  it("answers null for a code the market does not price, without failing the batch", async () => {
    const { body } = await resolve("NOPE", "GDX");
    expect(body.symbols.NOPE).toBeNull();
    expect(body.symbols.GDX).toBeTruthy();
  });

  it("asks the vendor once and remembers the answer", async () => {
    await resolve("GDX");
    const afterFirst = vendorCalls.length;
    await resolve("GDX");
    expect(vendorCalls.length).toBe(afterFirst);
  });
});

describe("/api/search", () => {
  const search = async (q) => {
    const res = await get(`/api/search?q=${encodeURIComponent(q)}`);
    return { status: res.status, body: await res.json() };
  };

  it("lists every venue that prices a bare code instead of picking the default", async () => {
    const { status, body } = await search("gdx");

    expect(status).toBe(200);
    expect(body.query).toBe("gdx");
    expect(body.matches.map((s) => [s.name, s.country, s.currency])).toEqual([
      ["GDX", "US", "USD"],
      ["GDX.AU", "AU", "AUD"],
    ]);
  });

  it("keeps an explicit suffix scoped to that market", async () => {
    const { body } = await search("gdx.au");
    expect(body.matches.map((s) => s.name)).toEqual(["GDX.AU"]);
  });

  it("answers an empty list for a code no market prices, and for no query", async () => {
    expect((await search("NOPE")).body.matches).toEqual([]);
    vendorCalls = [];
    expect((await search("   ")).body.matches).toEqual([]);
    expect(vendorCalls).toEqual([]); // nothing to ask, so nothing is billed
  });

  it("reports an outage instead of an empty list when the vendor cannot be reached", async () => {
    // `[]` is the client's "not found" signal. Answering it while the service is
    // down would turn an outage into a typo and hide every venue at once.
    vendorDown = true;
    const { status, body } = await search("gdx");

    expect(status).toBe(502);
    expect(body.error).toBe("market_data_unavailable");
  });

  it("answers a curated spot alias with the fund it stands in for", async () => {
    // XAGUSD is the report that started this: spot silver, priced nowhere, answered
    // "Not Found" for one of the codes traders type most.
    const { status, body } = await search("XAGUSD");

    expect(status).toBe(200);
    expect(body.matches).toHaveLength(1);
    expect(body.matches[0]).toMatchObject({ id: "SLV", name: "SLV", country: "US", aliasFor: "XAGUSD" });
    // The substitution is a local map: the spot code itself is never asked of the
    // vendor, so the answer costs nothing the vendor bills for.
    expect(vendorCalls.some((c) => c.pathname.includes("XAGUSD"))).toBe(false);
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
    expect(body.quote).toMatchObject({ symbol: "CBA.AU", bid: 169.99, ask: 170.01, last: 170 });
    // One tick each way, never inside it: a half-tick price cannot be filled.
    expect(body.quote.ask - body.quote.bid).toBeCloseTo(0.02, 10);
    // A quote's stamp is UTC (unlike a bar's `d`, which is exchange-local).
    expect(body.quote.timestamp).toBe(Date.parse("2026-11-26T06:05:00Z"));
    // The age reported is the trade's. `age_seconds` is the age of the fetch, and
    // on this box it is negative: clock skew, not a freshly printed tick.
    expect(body.quote.ageSeconds).toBeCloseTo(9174.3, 1);
    expect(body.quote.fetchedAgeSeconds).toBeCloseTo(-0.336, 3);
    // The name the terminal trades by is suffixed outside the instrument's own
    // market; the vendor only ever takes the bare code, and only in the market the
    // suffix named. Existence is settled by one cached read, then one description.
    expect(vendorCalls).toEqual([
      { pathname: "/price/CBA?country_code=AU&max_age_seconds=0", body: null },
      { pathname: "/screener", body: { country_code: "AU", filters: [["code", "in", ["CBA"]]], limit: 2 } },
      { pathname: "/prices", body: { symbols: ["CBA"], country_code: "AU" } },
    ]);
  });

  it("charts a ticker on no list, and says which market it tried when one will not price", async () => {
    // The bug this whole change exists for: GDX is priced by the service but absent
    // from the seed file, and used to be refused before anything was asked.
    const ok = await quote("GDX");
    expect(ok.status).toBe(200);
    expect(ok.body.quote).toMatchObject({ symbol: "GDX", last: 170 });

    // A typo still costs one cached read and is answered with the market it tried,
    // so the terminal can suggest spelling the other one out.
    const bad = await quote("NOPE");
    expect(bad.status).toBe(404);
    expect(bad.body.error).toBe("unknown_symbol");
    expect(bad.body.detail).toContain("US");
    expect(bad.body.hint).toContain("GDX.AU");
  });

  it("quotes a curated spot alias as the fund it stands in for", async () => {
    // The chart, the header and the paper engine all trade the target: quoting
    // XAGUSD means SLV's price, never a 404 for a code the vendor has never heard.
    const { status, body } = await quote("XAGUSD");
    expect(status).toBe(200);
    expect(body.quote).toMatchObject({ symbol: "SLV", last: 170 });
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
    const { status, body } = await candles("symbol=CBA.AU&timeframe=1d&limit=1");

    expect(status).toBe(200);
    expect(body.candles).toHaveLength(1);
    // src/adapter/types.ts: Candle.time is epoch seconds. A millisecond here is a
    // chart whose candles sit in 55779, and indicators that silently key wrong.
    expect(body.candles[0].time).toBeLessThan(1e11);
    expect(body.meta).toMatchObject({ symbol: "CBA", country: "AU", timeframe: "1d", source: "daily" });
    expect(body.meta.newestOwnedSec).toBeLessThan(1e11);
  });

  it("names the frames it supports when asked for one it does not have", async () => {
    const { status, body } = await candles("symbol=CBA.AU&timeframe=2m");
    expect(status).toBe(400);
    expect(body.error).toBe("bad_request");
    expect(body.detail).toContain("1h");
  });

  it("says there is no 1-minute source rather than inventing one", async () => {
    const { status, body } = await candles("symbol=CBA.AU&timeframe=1m");
    expect(status).toBe(200); // empty is a valid answer; 500 would look like an outage
    expect(body.candles).toEqual([]);
    expect(body.meta.reason).toBe("no_source");
    // Nothing metered: the frame is refused before any bar call, and resolution costs
    // only cached reads.
    expect(vendorCalls.map((c) => c.pathname)).toEqual([
      "/price/CBA?country_code=AU&max_age_seconds=0",
      "/screener",
    ]);
  });

  it("refuses a code no market prices, and a malformed window", async () => {
    // Not "not in the universe": the answer now comes from the service, so the
    // message names the market it tried rather than a file the user cannot see.
    const { status, body } = await candles("symbol=NOPE&timeframe=1d");
    expect(status).toBe(404);
    expect(body.error).toBe("unknown_symbol");
    expect((await candles("symbol=CBA.AU&timeframe=1d&from=yesterday")).status).toBe(400);
  });

  it("registers interest, so a chart that is open is a chart worth quoting", async () => {
    await candles("symbol=AAPL&timeframe=1d");
    expect(streamStats().polling).toContain("AAPL");
  });

  it("charts a curated spot alias under the target's history", async () => {
    // History is addressed by the bare code MMDS keys by — the alias rewrite
    // happens at parse time, so `XAGUSD` asks for SLV's bars and nothing else.
    const { status, body } = await candles("symbol=XAGUSD&timeframe=1d&limit=1");
    expect(status).toBe(200);
    expect(body.candles).toHaveLength(1);
    expect(body.meta.symbol).toBe("SLV");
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
    // The one point of the sync frame: the instrument is echoed back under the name
    // the terminal trades it by — suffixed outside its own market — so a tick for
    // CBA.AU can never land on the US row of the same code.
    expect(JSON.parse(frame)).toMatchObject({ type: "sync" });
    const polling = JSON.parse(frame).symbols;
    expect(polling).toContain("CBA.AU");
    expect(polling).not.toContain("NOPE");
  });

  it("does not poll a code the market will not price", async () => {
    const text = await readFrames("/api/stream?symbols=NOPE");
    expect(text).toContain("retry:"); // the connection is fine
    expect(streamStats().polling).not.toContain("NOPE"); // and it costs nothing to poll
  });

  it("keeps one bare code as two instruments when both markets are watched", async () => {
    await readFrames("/api/stream?symbols=GDX,GDX.AU");
    const polling = streamStats().polling;

    // The pair that started all this: GDX is a US ETF and an ASX one, at different
    // prices. Collapsing them would quote Sydney money on the New York chart.
    expect(polling).toContain("GDX");
    expect(polling).toContain("GDX.AU");
  });

  it("polls a curated spot alias as the fund it stands in for", async () => {
    await readFrames("/api/stream?symbols=XAGUSD");
    const polling = streamStats().polling;

    // Ticks land under the name the terminal trades by, so a chart opened on the
    // alias marks the same price the header quotes — and the spot code itself is
    // never sent upstream, where it would be refused on every pass.
    expect(polling).toContain("SLV");
    expect(polling).not.toContain("XAGUSD");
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
