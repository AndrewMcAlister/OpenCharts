import { config } from "./config.mjs";

/**
 * Client for the McTrader Market Data Service (MMDS) on 127.0.0.1:8003.
 *
 * Two things about that service shape everything in this file:
 *
 *  1. Timestamps. Daily `d` is a session date and intraday `d` is an
 *     exchange-LOCAL wall clock ("2026-11-25T15:40:00", no offset), while a
 *     quote's `as_of` is naive UTC. Every bar therefore has to be converted
 *     through the exchange's IANA zone, which keeps DST correct without a
 *     table.
 *  2. Keys. Requests accept bare or suffixed tickers, but responses are keyed
 *     by the BARE symbol, so the universe uses bare tickers throughout.
 */

export class MmdsError extends Error {
  constructor(pathname, status, detail) {
    const code = detail && typeof detail === "object" ? detail.error : undefined;
    super(`MMDS ${pathname} -> ${status}${code ? ` ${code}` : ""}`);
    this.pathname = pathname;
    this.status = status;
    this.detail = detail;
    this.retryable = Boolean(detail && typeof detail === "object" && detail.retryable);
  }
}

async function request(pathname, { method = "GET", body, headers, timeoutMs } = {}) {
  const budget = timeoutMs ?? config.mmdsTimeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), budget);
  const started = Date.now();
  try {
    const res = await fetch(config.mmdsBase + pathname, {
      method,
      headers: {
        accept: "application/json",
        ...(body ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = text.slice(0, 400);
      }
    }
    if (!res.ok) throw new MmdsError(pathname, res.status, json);
    return json;
  } catch (err) {
    if (err instanceof MmdsError) throw err;
    const why = err && err.name === "AbortError" ? `timeout after ${budget}ms` : err?.message;
    throw new MmdsError(pathname, 0, { error: `unreachable: ${why}` });
  } finally {
    clearTimeout(timer);
    if (config.log && Date.now() - started > 5_000) {
      console.warn(`[mmds] slow ${method} ${pathname} ${Date.now() - started}ms`);
    }
  }
}

// ── Authentication ──────────────────────────────────────────────────────────

/**
 * MMDS exchanges the shared password for a process-local bearer token. Login
 * is lazy so an open service still works, and the token is reused until it is
 * close to expiry. A 401 invalidates it once: MMDS restarts forget every token.
 */
let bearer = null;
let bearerExpiresAt = 0;
let loginInFlight = null;
let openService = false;

const password = () => String(config.mmdsPassword ?? "").trim();

function clearBearer() {
  bearer = null;
  bearerExpiresAt = 0;
}

async function login() {
  const payload = await request("/auth/login", {
    method: "POST",
    body: { password: password() },
    timeoutMs: config.mmdsTimeoutMs,
  });
  const token = payload?.token;
  if (typeof token !== "string" || !token) {
    throw new MmdsError("/auth/login", 200, { error: "invalid-login-response" });
  }
  bearer = token;
  const expiresIn = Number(payload?.expires_in);
  bearerExpiresAt = Date.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 43_200) * 1000;
  return bearer;
}

async function getBearer() {
  if (!password() || openService) return null;
  if (bearer && bearerExpiresAt > Date.now() + 30_000) return bearer;
  if (!loginInFlight) {
    loginInFlight = (async () => {
      try {
        return await login();
      } catch (error) {
        if (
          error instanceof MmdsError &&
          error.status === 503 &&
          error.detail?.error === "password-not-configured"
        ) {
          // The service has auth disabled; its guard lets requests through.
          openService = true;
          clearBearer();
          return null;
        }
        throw error;
      } finally {
        loginInFlight = null;
      }
    })();
  }
  return loginInFlight;
}

/** Call an MMDS route with a bearer, refreshing once if the token was forgotten. */
async function call(pathname, options = {}) {
  let refreshed = false;
  for (;;) {
    const token = await getBearer();
    try {
      return await request(pathname, {
        ...options,
        headers: {
          ...options.headers,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
      });
    } catch (error) {
      if (error instanceof MmdsError && error.status === 401 && password() && !refreshed) {
        refreshed = true;
        openService = false;
        clearBearer();
        continue;
      }
      throw error;
    }
  }
}

// ── Retrying and lane ───────────────────────────────────────────────────────

/**
 * The service reads and writes one shared SQL Server store, and two intraday
 * frames pulled at the same moment can deadlock inside it — measured: a 1-hour
 * and a 4-hour pull for the same ASX symbol returned
 * "Transaction ... was deadlocked on lock resources with another process and has
 * been chosen as the deadlock victim. Rerun the transaction." as a 500, which
 * would look like a broken chart. Two guards:
 *
 *  - bar calls run through a lane, `maxConcurrentFetch` at a time, so the store
 *    is written by one bar fetch at a time (quotes bypass it: they are fast);
 *  - a failed bar call is retried when it failed *quickly* with something that
 *    says try again. A call that ran to its timeout is not retried — waiting
 *    twice as long is not a recovery, and the chart is already late.
 */
const TRANSIENT =
  /deadlock|lock resources|rerun the transaction|temporar|unavailable|connection|ECONNRESET|ECONNREFUSED|socket hang up|timeout/i;

const errText = (error) => `${error?.message ?? ""} ${JSON.stringify(error?.detail ?? "")}`;

function isTransient(error) {
  if (!(error instanceof MmdsError)) return true; // transport, or a shape nobody expected
  if (error.status === 400 || error.status === 404) return false; // our request was wrong
  return TRANSIENT.test(errText(error));
}

let active = 0;
const queued = [];

/** Semaphore with direct handoff: a released slot goes to the waiter, if any. */
function acquire() {
  if (active < config.maxConcurrentFetch) {
    active += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => queued.push(resolve));
}

function release() {
  const next = queued.shift();
  if (!next) {
    active -= 1;
    return;
  }
  // Hand the slot over rather than freeing it, so nothing else steps in, and
  // hold it quiet for a moment before the next bar call starts.
  if (config.fetchGapMs > 0) setTimeout(next, config.fetchGapMs);
  else next();
}

async function callLane(pathname, options) {
  const attempts = 1 + Math.max(0, config.mmdsRetries);
  for (let attempt = 1; ; attempt++) {
    let failure = null;
    let elapsed = 0;
    await acquire();
    const started = Date.now(); // queue time does not count against the retry window
    try {
      return await call(pathname, options);
    } catch (error) {
      failure = error;
    } finally {
      elapsed = Date.now() - started;
      release();
    }
    const quick = elapsed < config.retryWindowMs;
    if (attempt >= attempts || !quick || !isTransient(failure)) throw failure;
    const backoff = config.retryBackoffMs * 2 ** (attempt - 1) + Math.floor(Math.random() * 500);
    if (config.log) {
      const why = errText(failure).slice(0, 160);
      console.warn(`[mmds] ${pathname} attempt ${attempt} failed after ${elapsed}ms: ${why} — retrying in ${backoff}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, backoff));
  }
}

// ── Endpoints ───────────────────────────────────────────────────────────────

export const healthz = () => call("/healthz", { timeoutMs: 5_000 });

/**
 * Completed daily bars. `sessions` excludes the session still in progress.
 * The service holds ~1300 sessions for ASX listings and ~576 for some US ones,
 * so asking for 5000 is not the same as getting 5000 back.
 *
 * `assetClass` is what makes a non-equity reachable: `US10Y` answers under
 * `rates` and is `unpriced` everywhere else, so a request that omits it cannot
 * find a yield series at all. Omitted means the service's own default (shares).
 */
export const getBars = (symbols, countryCode, sessions, allowFetch, assetClass) =>
  callLane("/bars", {
    method: "POST",
    body: {
      symbols,
      country_code: countryCode,
      sessions,
      allow_fetch: allowFetch,
      ...(assetClass ? { asset_class: assetClass } : {}),
    },
    timeoutMs: config.candleTimeoutMs,
  });

/**
 * 5-minute bars and their 15m/30m/1h/4h aggregates. Without `window` there is
 * no date anchor: `limit` is the newest N buckets, capped at 500.
 *
 * `window` is `{ from, to }`, both exchange-local `YYYY-MM-DD` session dates and
 * both inclusive. Passing it is what lets a chart page backwards: the service
 * reads and fetches that window, and once it has recorded a complete pull of
 * the exact window it answers from its own tape however old the pull is. The
 * same page asked for twice is therefore free.
 *
 * A cold frame that has to be pulled from the vendor takes about a minute, so
 * this uses the long budget and the caller should expect to wait once.
 */
export const getIntraday = (symbols, countryCode, timeframe, limit, allowFetch, window, assetClass) =>
  callLane("/bars/intraday", {
    method: "POST",
    body: {
      symbols,
      country_code: countryCode,
      timeframe,
      limit: Math.min(500, Math.max(1, limit)),
      allow_fetch: allowFetch,
      ...(assetClass ? { asset_class: assetClass } : {}),
      ...(window?.from && window?.to ? { from: window.from, to: window.to } : {}),
    },
    timeoutMs: config.candleTimeoutMs,
  });

/**
 * Latest quotes, max 200 symbols per call. `bid`/`ask` are null: no feed.
 *
 * `maxAgeSeconds` (default 300) decides whether the service answers from its
 * own cache or spends a vendor call: pass a small number for the symbol the
 * user is actually watching, and leave the default for everything else. The
 * response's `fetched` names the symbols it actually paid for.
 */
export const getPrices = (symbols, countryCode, maxAgeSeconds) =>
  call("/prices", {
    method: "POST",
    body: {
      symbols,
      country_code: countryCode,
      ...(Number.isFinite(Number(maxAgeSeconds)) ? { max_age_seconds: Number(maxAgeSeconds) } : {}),
    },
    timeoutMs: config.quoteTimeoutMs,
  });

/**
 * One quote, by bare or suffixed ticker. `max_age_seconds: 0` keeps it a read of
 * what the service already holds rather than a fresh pull. Rejects with `MmdsError`
 * status 404 and detail `unpriced` for a code the market does not list, which makes
 * it a cheap existence test as well as a price read (see registry.mjs).
 */
export const getPrice = (symbol, countryCode) =>
  call(
    `/price/${encodeURIComponent(symbol)}?country_code=${encodeURIComponent(countryCode)}&max_age_seconds=0`,
    { timeoutMs: config.quoteTimeoutMs },
  );

/**
 * Raw vendor screener rows for one market — the only endpoint that describes a
 * ticker rather than price it (name, sector, exchange). `filters` are vendor
 * triples and the caller owns them; MMDS appends the venue triple itself.
 *
 * Metered, so registry.mjs batches codes into one `in` query and caches what it
 * learns: a screener row is stamped with yesterday's date, so asking twice in a
 * session buys nothing.
 */
export async function screenerRows(countryCode, filters, limit = 100) {
  const payload = await call("/screener", {
    method: "POST",
    body: { country_code: countryCode, filters, limit },
    timeoutMs: config.quoteTimeoutMs,
  });
  return Array.isArray(payload?.rows) ? payload.rows : [];
}

// ── Sessions ────────────────────────────────────────────────────────────────

let scheduleCache = null;

/**
 * GET /schedule, cached briefly. Shape (per market): { is_open,
 * session_open_utc, session_close_utc, next_fire_utc }.
 */
export async function getSchedule({ force = false } = {}) {
  if (!force && scheduleCache && scheduleCache.expires > Date.now()) return scheduleCache.value;
  const value = await call("/schedule", { timeoutMs: Math.min(5_000, config.mmdsTimeoutMs) });
  scheduleCache = { value, expires: Date.now() + 30_000 };
  return value;
}

/** True when at least one supported market is open. Fails open. */
export async function anyMarketOpen() {
  try {
    const schedule = await getSchedule();
    const markets = Array.isArray(schedule?.markets)
      ? schedule.markets
      : Object.values(schedule?.markets ?? schedule ?? {});
    const flags = markets
      .filter((m) => m && typeof m === "object" && typeof m.is_open === "boolean")
      .map((m) => m.is_open);
    return flags.length ? flags.some(Boolean) : true;
  } catch {
    return true;
  }
}

// ── Timezones ───────────────────────────────────────────────────────────────

const ZONES = { US: "America/New_York", AU: "Australia/Sydney" };

export function zoneOf(countryCode) {
  return ZONES[String(countryCode || "").toUpperCase()] || "UTC";
}

const formatters = new Map();
function zoneParts(zone, date) {
  let dtf = formatters.get(zone);
  if (!dtf) {
    dtf = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(zone, dtf);
  }
  const out = {};
  for (const part of dtf.formatToParts(date)) {
    if (part.type !== "literal") out[part.type] = part.value;
  }
  return out;
}

/** Offset (ms) of `zone` from UTC at instant `utcMs`. */
export function zoneOffsetMs(zone, utcMs) {
  const p = zoneParts(zone, new Date(utcMs));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/**
 * UTC instant at which the clock in `zone` reads `wallMs`, where `wallMs` is a
 * wall-clock timestamp expressed as if it were UTC (what parsing a naive ISO
 * string gives you). Two passes settle DST transitions.
 */
export function wallToUtc(zone, wallMs) {
  let instant = wallMs - zoneOffsetMs(zone, wallMs);
  instant = wallMs - zoneOffsetMs(zone, instant);
  return instant;
}

// ── Derived quotes ──────────────────────────────────────────────────────────

/**
 * A book around a single price. MMDS quotes one number and no size, while the
 * terminal's contract wants a bid and an ask, so each side is one tick away.
 *
 * Snapped to the grid on purpose: a half-tick straddle (169.995 on a 0.01 tick)
 * is not a price any market can print, and the order ticket rounds to the tick,
 * so a user clicking the bid would submit something the exchange would reject.
 */
export function straddle(price, tickSize) {
  const tick = Number(tickSize) > 0 ? Number(tickSize) : 0.01;
  const onGrid = (value, direction) => {
    const steps = value / tick;
    return Number(((direction < 0 ? Math.floor(steps) : Math.ceil(steps)) * tick).toFixed(6));
  };
  return { bid: onGrid(price - tick / 2, -1), ask: onGrid(price + tick / 2, 1) };
}

const pad = (n, width = 2) => String(n).padStart(width, "0");

/**
 * MMDS instant -> epoch milliseconds.
 *
 * A quote's `as_of` is naive but UTC — checked against the service's own
 * `as_of_age_seconds`: 08:37:54Z minus 41873s is exactly AAPL's stamp of
 * 2026-11-25T21:00:00, its last print at the New York close.
 *
 * Bar `d` is the opposite convention (exchange-local wall clock) and never comes
 * through here: candles.mjs sends it through naiveToWallMs and wallToUtc, because
 * reading a Sydney bar as UTC would put it eleven hours out.
 *
 * Some responses do carry an offset (`2026-11-26T07:50:29.374084+00:00`), and
 * appending `Z` to one of those gives NaN, which downstream silently becomes
 * "now" — so only a naive value gets the suffix.
 */
export function parseVendorTime(value) {
  const text = String(value ?? "").trim();
  if (!text) return NaN;
  const naive = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text);
  return Date.parse(naive ? `${text}Z` : text);
}

/**
 * MMDS `d` → wall-clock ms. Accepts "2026-11-25" and
 * "2026-11-25T15:40:00" without constructing a local-time Date.
 */
export function naiveToWallMs(d) {
  const s = String(d);
  const year = +s.slice(0, 4);
  const month = +s.slice(5, 7);
  const day = +s.slice(8, 10);
  const hour = s.length >= 13 ? +s.slice(11, 13) : 0;
  const minute = s.length >= 16 ? +s.slice(14, 16) : 0;
  return Date.UTC(year, month - 1, day, hour, minute);
}

/** The exchange calendar date containing `utcMs`, as YYYY-MM-DD. */
export function wallDateOf(zone, utcMs) {
  const d = new Date(utcMs + zoneOffsetMs(zone, utcMs));
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}
