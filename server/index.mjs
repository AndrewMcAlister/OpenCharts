import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { gzipSync } from "node:zlib";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { config } from "./config.mjs";
import { candleCacheStats, getCandles, SUPPORTED_TIMEFRAMES } from "./candles.mjs";
import { MmdsError, getPrices, healthz, parseVendorTime, straddle } from "./mmds.mjs";
import { listSymbols } from "./universe.mjs";
import { countryOf, listAll, resolve, registryStats, searchSymbols, tickSizeOf } from "./registry.mjs";
import { addClient, noteInterest, start as startPump, streamStats } from "./stream.mjs";

/**
 * OpenCharts as an always-on local service: the built terminal, plus the
 * /api that feeds it from the McTrader Market Data Service on 127.0.0.1:8003.
 *
 * One process, one port, loopback only. Static files and API share an origin,
 * so the app needs no CORS and its build-time CSP (`connect-src 'self'`)
 * already covers /api and the SSE stream.
 *
 * Endpoints — the shape src/adapter/types.ts asks for:
 *   GET /api/health                       service + upstream status
 *   GET /api/symbols                      instrument metadata (Symbol[])
 *   GET /api/resolve?symbols=GDX,GDX.AU   terms for typed tickers
 *   GET /api/search?q=gdx                 every venue that prices the code
 *   GET /api/candles?symbol&timeframe&limit&from&to
 *   GET /api/quote?symbol                 one BBO
 *   GET /api/stream?symbols=A,B           Server-Sent Events: ticks for those symbols
 */

const startedAt = Date.now();

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

/** Compressible text types. The bundle is ~1 MB, so this is worth doing. */
const COMPRESSIBLE = /^(text\/|application\/(json|javascript|manifest\+json)|image\/svg)/;
const gzipCache = new Map(); // absolute path -> { key, buf }

// ── Small helpers ───────────────────────────────────────────────────────────

function log(...args) {
  if (!config.log) return;
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, "0");
  const ts = `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(
    d.getUTCHours(),
  )}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}Z`;
  console.log(ts, ...args);
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function apiError(res, error) {
  if (error instanceof MmdsError) {
    // Upstream trouble: say so plainly, including whatever it complained about.
    const detail = typeof error.detail === "object" ? error.detail : { error: error.detail };
    json(res, error.status === 0 ? 502 : 502, {
      error: "market_data_unavailable",
      detail,
      hint: "is the McTrader Market Data Service running on " + config.mmdsBase + "?",
    });
    return;
  }
  const status = Number(error?.status) || 500;
  // The candle/universe helpers throw with a status but no code, so a bad
  // request must not be reported as internal_error.
  const code =
    error?.code ||
    (status === 400 ? "bad_request" : status === 404 ? "not_found" : status === 429 ? "rate_limited" : "internal_error");
  json(res, status, { error: code, detail: error?.message });
  if (status >= 500) console.error("[api]", error);
}

/**
 * Accept epoch milliseconds, epoch seconds or an ISO date; reject anything else
 * rather than guess. Units are told apart by magnitude, the same rule the chart
 * uses (`secOrMsToMs`), because a caller pasting `1700000000` means a date, not
 * twelve days after the epoch.
 */
function parseTime(value) {
  if (value == null || value === "") return undefined;
  const asNumber = Number(value);
  if (Number.isFinite(asNumber) && Math.abs(asNumber) > 1e6) {
    return Math.abs(asNumber) < 1e11 ? asNumber * 1000 : asNumber;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : NaN;
}

/**
 * Compiles `ALLOWED_HOSTS` into a `Host` header check.
 *
 * The purpose is DNS rebinding: a service on this machine must not answer to a
 * name a browser was tricked into resolving here. Loopback names are always in.
 * Beyond that the list is comma-separated hostnames, where `*` stands for one
 * label — `terminal.example.com`, or `*.example.com` for whatever subdomains the
 * tunnel hands out. A bare `*` turns the guard off, which is what a machine
 * deliberately published behind a tunnel wants: rebinding is moot once the
 * origin is reachable from outside anyway, and refusing the tunnel's own
 * hostname only produces a service that looks broken from the browser.
 */
export function makeHostGuard(value) {
  const entries = [
    "127.0.0.1",
    "localhost",
    "[::1]",
    ...String(value || "")
      .split(",")
      .map((host) => host.trim().toLowerCase().replace(/:\d+$/, "")),
  ].filter(Boolean);

  if (entries.includes("*")) return { allowed: () => true, listed: "*" };

  const exact = new Set(entries.filter((host) => !host.includes("*")));
  const patterns = entries
    .filter((host) => host.includes("*"))
    .map(
      (host) =>
        new RegExp(`^${host.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^.]*")}$`),
    );

  return {
    /** A missing Host (HTTP/1.0, some probes) is allowed: there is nothing to spoof. */
    allowed(headerValue) {
      const host = String(headerValue || "").toLowerCase().replace(/:\d+$/, "");
      return host === "" || exact.has(host) || patterns.some((p) => p.test(host));
    },
    listed: entries.join(", "),
  };
}

const hostGuard = makeHostGuard(process.env.ALLOWED_HOSTS);

// ── Quotes ──────────────────────────────────────────────────────────────────

const quotes = new Map(); // symbol -> { expires, quote }

/**
 * One quote, from the vendor's single price: see `straddle` in mmds.mjs for what
 * the bid and the ask mean here, and why they are not a real book.
 */
async function fetchQuote(input) {
  // Resolve first: this is what lets a ticker outside the seed file be quoted at
  // all. `record.name` is the suffixed form in a non-default market, so GDX and
  // GDX.AU stay two instruments through every layer above.
  const record = await resolve(input);
  if (!record) return null;
  const hit = quotes.get(record.name);
  if (hit && hit.expires > Date.now()) return hit.quote;
  const payload = await getPrices([record.id], record.country);
  const raw = payload?.quotes?.[record.id];
  const price = Number(raw?.price);
  if (!Number.isFinite(price) || price <= 0) return null;
  const { bid, ask } = straddle(price, record.tickSize);
  const asOf = parseVendorTime(raw?.as_of);
  /*
   * Staleness. Three stamps come back and only two of them answer the question
   * the terminal asks, which is "how old is this price":
   *
   *   - `as_of` is when the trade happened, in UTC;
   *   - `as_of_age_seconds` is how long ago that was, and agrees with it;
   *   - `age_seconds` is the age of the *fetch*, measured between two machines
   *     whose clocks are not quite alike — AAPL was served with `age_seconds`
   *     -0.336 for a print 11.6 hours old, because that is the skew between this
   *     box and the service, not the age of the trade.
   *
   * So the age reported is the trade's, and `fetchedAgeSeconds` keeps the other
   * number visible for when the question is whether the service is caching.
   */
  const asOfAge = Number(raw?.as_of_age_seconds);
  const fetchAge = Number(raw?.age_seconds);
  const ageSeconds = Number.isFinite(asOfAge)
    ? Math.max(0, asOfAge)
    : Number.isFinite(fetchAge)
      ? Math.max(0, fetchAge)
      : null;
  const quote = {
    symbol: record.name,
    bid,
    ask,
    timestamp: Number.isFinite(asOf) ? asOf : Date.now(),
    // Beyond the Quote contract, for the header and for curl:
    last: price,
    previousClose: Number.isFinite(Number(raw?.previous_close)) ? Number(raw.previous_close) : null,
    changePct: Number.isFinite(Number(raw?.change_pct)) ? Number(raw.change_pct) : null,
    fetched: Boolean(payload?.fetched?.includes?.(record.id)),
    ageSeconds,
    fetchedAgeSeconds: Number.isFinite(fetchAge) ? fetchAge : null,
    vendorAsOf: raw?.as_of ?? null,
  };
  quotes.set(record.name, { expires: Date.now() + config.quoteTtlMs, quote });
  return quote;
}

// ── API ─────────────────────────────────────────────────────────────────────

async function handleApi(req, res, url) {
  const route = url.pathname.replace(/^\/api/, "") || "/";

  if (route === "/health") {
    let upstream = { ok: false };
    try {
      upstream = { ok: true, ...(await healthz()) };
    } catch (error) {
      upstream = { ok: false, error: error?.message };
    }
    return json(res, 200, {
      ok: true,
      service: "opencharts",
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      symbols: listSymbols().length,
      timeframes: SUPPORTED_TIMEFRAMES,
      upstream: { base: config.mmdsBase, ...upstream },
      stream: streamStats(),
      cache: candleCacheStats(),
      registry: registryStats(),
      policy: {
        defaultCountry: config.defaultCountry,
        historyAllowFetch: config.historyAllowFetch,
        intradayAllowFetch: config.intradayAllowFetch,
        timeframeFallback: config.timeframeFallback || null,
      },
    });
  }

  if (route === "/symbols") {
    return json(res, 200, { symbols: await listAll() });
  }

  /**
   * Every venue that prices a typed code: `GET /api/search?q=gdx`.
   *
   * `/resolve` has to name a market — from a suffix or the deployment default — and
   * that is fine for a chart request. It is not fine for a person typing a bare code,
   * because `GDX` is a US ETF and an ASX one at a different price. This answers all
   * of them, default market first, so the terminal can show the choice instead of
   * silently charting whichever one the default happened to select. An empty list
   * means no market prices it.
   */
  if (route === "/search") {
    const query = (url.searchParams.get("q") || "").trim().slice(0, 40);
    return json(res, 200, { query, matches: query ? await searchSymbols(query) : [] });
  }

  /**
   * Look typed tickers up by name: `GET /api/resolve?symbols=GDX,GDX.AU,NOPE`.
   *
   * The terminal needs an instrument's terms — currency and tick size mostly —
   * before it can render a price for a symbol that is not on the watchlist yet,
   * and it must not guess them: quoting an ASX line in dollars is exactly the kind
   * of quiet wrong this bridge exists to prevent. Answers `null` per symbol rather
   * than 404ing the batch, because one misspelled code should not hide the two
   * that resolved.
   */
  if (route === "/resolve") {
    const requested = (url.searchParams.get("symbols") || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 50);
    const entries = await Promise.all(
      requested.map(async (symbol) => [symbol, (await resolve(symbol)) ?? null]),
    );
    return json(res, 200, { symbols: Object.fromEntries(entries) });
  }

  /**
   * A ticker the market-data service will not price. Answered before any bar or
   * quote call is attempted, and distinct from a transport failure: this is the
   * vendor saying the instrument does not exist in that market, so the terminal
   * can say so instead of showing an empty chart.
   */
  const unknownSymbol = (symbol) => {
    const parsedMarket = countryOf(symbol);
    return json(res, 404, {
      error: "unknown_symbol",
      detail: `"${String(symbol).slice(0, 40)}" is not priced in ${parsedMarket}`,
      hint:
        `MMDS has no price for it in ${parsedMarket}. If it trades on the other exchange, spell that out — ` +
        `bare tickers mean ${config.defaultCountry}, so GDX.AU and GDX are different instruments.`,
    });
  };

  if (route === "/candles") {
    const symbol = url.searchParams.get("symbol");
    if (!symbol) return json(res, 400, { error: "missing_symbol", detail: "symbol is required" });
    if (!(await resolve(symbol))) return unknownSymbol(symbol);
    const from = parseTime(url.searchParams.get("from"));
    const to = parseTime(url.searchParams.get("to"));
    if (Number.isNaN(from) || Number.isNaN(to)) {
      return json(res, 400, { error: "bad_time", detail: "from/to must be epoch ms or an ISO date" });
    }
    // A chart drawn for a symbol is a symbol worth quoting: the panel is open,
    // so keep it in the stream's interest set even if the SSE client has not
    // listed it (an image export, or a curl of one chart).
    noteInterest(symbol);
    const result = await getCandles({
      symbol,
      timeframe: url.searchParams.get("timeframe") || "1d",
      limit: url.searchParams.get("limit"),
      fromMs: from,
      toMs: to,
    });
    return json(res, 200, result);
  }

  if (route === "/quote") {
    const symbol = url.searchParams.get("symbol");
    if (!symbol) return json(res, 400, { error: "missing_symbol", detail: "symbol is required" });
    if (!(await resolve(symbol))) return unknownSymbol(symbol);
    const quote = await fetchQuote(symbol);
    // Known, but nothing to answer with: the service has never traded it, or the
    // call failed. Distinct from the 404 above, which is a typo.
    if (!quote) return json(res, 404, { error: "no_quote", detail: `no quote for ${symbol}` });
    noteInterest(symbol);
    return json(res, 200, { quote });
  }

  if (route === "/stream") {
    const symbols = (await Promise.all(
      (url.searchParams.get("symbols") || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        // Only symbols that resolve are polled: an unpriced code in the list would
        // otherwise be re-checked by the pump on every pass and billed for nothing.
        .map(async (s) => ((await resolve(s)) ? s : null)),
    )).filter(Boolean);
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write("retry: 3000\n\n");
    const detach = addClient(res, symbols);
    // Comment lines are ignored by EventSource and keep idle proxies honest.
    const keepalive = setInterval(() => {
      try {
        res.write(`: ping ${Date.now()}\n\n`);
      } catch {
        /* closed below */
      }
    }, 15_000);
    keepalive.unref?.();
    req.on("close", () => {
      clearInterval(keepalive);
      detach();
    });
    return;
  }

  return json(res, 404, { error: "not_found", detail: `no api route ${route}` });
}

// ── Static files ────────────────────────────────────────────────────────────

/** Resolve a URL path inside staticDir, or null when it escapes or is empty. */
async function resolveStatic(pathname) {
  const decoded = decodeURIComponent(pathname).replace(/^\/+/, "");
  const candidate = path.resolve(config.staticDir, decoded);
  const root = path.resolve(config.staticDir);
  if (candidate !== root && !candidate.startsWith(root + path.sep)) return null;
  try {
    const info = await fs.stat(candidate);
    if (info.isDirectory()) return null;
    return { file: candidate, info };
  } catch {
    return null;
  }
}

async function sendFile(req, res, file, info) {
  const type = MIME[path.extname(file).toLowerCase()] || "application/octet-stream";
  const immutable = path.basename(path.dirname(file)) === "assets";
  const headers = {
    "content-type": type,
    "x-content-type-options": "nosniff",
    // Hashed build output can be cached forever; index.html must not be, or a
    // redeploy would not show up until the browser gave up on its cache.
    "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
    etag: `"${info.size.toString(16)}-${Number(info.mtimeMs).toString(16)}"`,
  };
  const etag = String(req.headers["if-none-match"] || "");
  if (etag === headers.etag) {
    res.writeHead(304, { etag: headers.etag, "cache-control": headers["cache-control"] });
    return res.end();
  }

  if (COMPRESSIBLE.test(type) && /\bgzip\b/.test(String(req.headers["accept-encoding"] || ""))) {
    const key = `${file}:${info.size}:${Math.round(info.mtimeMs)}`;
    let entry = gzipCache.get(file);
    if (!entry || entry.key !== key) {
      const raw = await fs.readFile(file);
      entry = { key, buf: gzipSync(raw, { level: 6 }) };
      gzipCache.set(file, entry);
    }
    res.writeHead(200, {
      ...headers,
      "content-encoding": "gzip",
      "content-length": entry.buf.length,
      vary: "accept-encoding",
    });
    return res.end(req.method === "HEAD" ? undefined : entry.buf);
  }

  res.writeHead(200, headers);
  if (req.method === "HEAD") return res.end();
  createReadStream(file).pipe(res);
}

async function serveStatic(req, res, url) {
  const index = path.join(config.staticDir, "index.html");
  let found = await resolveStatic(url.pathname);
  if (!found && path.extname(url.pathname) === "") {
    // Client-side routing: /trading, /history, ... all render the same shell.
    try {
      const info = await fs.stat(index);
      found = { file: index, info };
    } catch {
      found = null;
    }
  }
  if (!found) {
    return json(res, 404, {
      error: "not_found",
      detail: `${url.pathname} is not served. Run "npm run build" and restart the service.`,
    });
  }
  await sendFile(req, res, found.file, found.info);
}

// ── Server ──────────────────────────────────────────────────────────────────

const server = createServer((req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
  if (!hostGuard.allowed(req.headers.host)) {
    const got = String(req.headers["host"] || "").slice(0, 80);
    return json(res, 400, {
      error: "bad_host",
      detail:
        `"${got}" is not an allowed Host. Set ALLOWED_HOSTS to the hostname your ` +
        `browser or tunnel uses (ALLOWED_HOSTS currently: "${hostGuard.listed}"), ` +
        `or ALLOWED_HOSTS=* to accept any.`,
    });
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    return json(res, 405, { error: "method_not_allowed", detail: req.method });
  }
  const work = url.pathname.startsWith("/api/")
    ? handleApi(req, res, url).catch((error) => apiError(res, error))
    : serveStatic(req, res, url).catch((error) => {
        if (!res.headersSent) json(res, 500, { error: "static_error", detail: error?.message });
        else res.end();
      });
  return work;
});

server.headersTimeout = 65_000; // longer than the SSE keepalive
server.requestTimeout = 0; // an SSE response is open-ended

// An 'error' event with no listener throws, and an always-on service must not
// go down over one bad socket. `main` adds its own listener for the fatal case.
server.on("error", (error) => console.error("[opencharts] server error:", error?.message));

/**
 * Bind the socket and resolve with the port actually used (0 means "any", which
 * is what the route tests pass). Production always goes through `main`.
 */
export function listen(port = config.port, host = config.host) {
  return new Promise((resolve, reject) => {
    const fail = (error) => reject(error);
    server.once("error", fail);
    server.listen(port, host, () => {
      server.removeListener("error", fail);
      resolve(server.address()?.port ?? port);
    });
  });
}

/** Stop listening, including any open SSE stream. */
export function close() {
  return new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections?.();
  });
}

function shutdown(signal) {
  log(`${signal}: shutting down`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3_000).unref();
}

/**
 * Run as the service: bind the configured port, arm the tick pump, and die
 * cleanly on Ctrl-C or `nssm stop`. Only this entrypoint does any of it, so the
 * routes can be imported and exercised over HTTP in a test without pre-empting
 * the real port or starting a pump that polls the vendor.
 */
export async function main() {
  const port = await listen();
  log(`OpenCharts on http://${config.host}:${port} (root ${config.staticDir})`);
  log(`universe: ${listSymbols().length} seeded, resolved on demand; market data: ${config.mmdsBase}`);
  startPump();

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("unhandledRejection", (error) => console.error("[unhandled]", error));
  server.on("error", (error) => {
    if (error.code === "EADDRINUSE") {
      console.error(
        `[opencharts] ${config.host}:${config.port} is already in use. Free it, or set PORT and restart the service.`,
      );
    }
    process.exit(1);
  });

  try {
    const health = await healthz();
    log("market data service reachable:", JSON.stringify(health).slice(0, 300));
  } catch (error) {
    // Stay up: the app should load and report the outage rather than the
    // service refusing to start while the vendor service is restarting.
    console.warn(`[opencharts] market data service unreachable: ${error?.message}`);
  }
  return port;
}

// `node server/index.mjs` runs the service; importing it does not. Case-insensitive
// because Windows: a service registered as `node d:\OpenCharts\...\index.mjs` and a
// checkout at `D:\` are the same file, and a silent no-op there would look like a
// service that starts and never serves.
const self = fileURLToPath(import.meta.url).toLowerCase();
const invokedDirectly = Boolean(process.argv[1]) && path.resolve(process.argv[1]).toLowerCase() === self;
if (invokedDirectly) {
  void main();
}
