import { config } from "./config.mjs";
import {
  getBars,
  getIntraday,
  naiveToWallMs,
  wallDateOf,
  wallToUtc,
  zoneOf,
  zoneOffsetMs,
} from "./mmds.mjs";
import { assetClassOf, countryOf, idOf, parseSymbol } from "./registry.mjs";

/**
 * History for the terminal: adapter candle requests in, MMDS bars out.
 *
 * Two properties of the market-data service drive the shape of this module:
 *
 *  - The intraday tape is addressed by exchange-local date window. A request
 *    with an edge asks MMDS for the window that edge falls in, and MMDS serves
 *    the exact window it has already pulled from its tape; a repeated page is
 *    free. A request with no edge at all means "the newest `limit` bars", the
 *    one shape MMDS answers without a date and the deepest it keeps (500).
 *    Going below what the tape owns is answered with an empty series, never a
 *    lie.
 *  - Bar timestamps are exchange-local wall clock, so each bar is converted
 *    through the instrument's IANA zone before it can become an epoch.
 *
 * `1m` has no source at all: it is answered with an empty series unless
 * MMDS_TIMEFRAME_FALLBACK names a real frame. Weeks are aggregated here from
 * daily bars, because the vendor has no weekly frame.
 *
 * The Candle contract is **epoch seconds** (README → "Rules the terminal relies
 * on", asserted by `src/adapter/conformance.ts`). MMDS gives wall clock, so the
 * conversion to an instant is milliseconds and every comparison here — the
 * request window, the cache, the Monday bucketing — is done in milliseconds and
 * converted once, on the way out. Emitting the raw milliseconds instead puts the
 * chart fifty thousand years ahead and breaks every indicator, whose series are
 * keyed off `Candle.time` directly.
 */

/** Cache/window milliseconds -> the seconds the terminal expects. */
const toEpochSec = (ms) => Math.floor(ms / 1000);

const MINUTE = 60_000;

/** frame -> { ms, mmds } where mmds is the frame the service answers. */
const FRAMES = {
  "5m": { ms: 5 * MINUTE, mmds: "5Min" },
  "15m": { ms: 15 * MINUTE, mmds: "15Min" },
  "30m": { ms: 30 * MINUTE, mmds: "30Min" },
  "1h": { ms: 60 * MINUTE, mmds: "1Hour" },
  "4h": { ms: 240 * MINUTE, mmds: "4Hour" },
  "1d": { ms: 24 * 60 * MINUTE, daily: true },
  "1w": { ms: 7 * 24 * 60 * MINUTE, daily: true, weekly: true },
};

/** The service accepts several spellings; normalise to the frame keys above. */
const ALIASES = {
  "1m": "1m",
  "5m": "5m",
  "15m": "15m",
  "30m": "30m",
  "1h": "1h",
  "60m": "1h",
  "4h": "4h",
  "1d": "1d",
  "1day": "1d",
  "1w": "1w",
};

export const SUPPORTED_TIMEFRAMES = ["1m", ...Object.keys(FRAMES)];

export function resolveFrame(timeframe) {
  const key = ALIASES[String(timeframe || "").trim().toLowerCase()];
  if (!key) return null;
  if (key === "1m") {
    const fallback = ALIASES[String(config.timeframeFallback).trim().toLowerCase()];
    // No 1-minute source: serve an empty series, or the opted-in substitute.
    return fallback && FRAMES[fallback] ? { ...FRAMES[fallback], substitute: "1m" } : { empty: true, substitute: "1m" };
  }
  return FRAMES[key];
}

// ── Row conversion ──────────────────────────────────────────────────────────

/**
 * MMDS row -> Candle. `d` is naive exchange-local, so it becomes an epoch
 * through the exchange zone. The schema has no trade-count field, and the
 * service reports none, so volume is the only size figure carried.
 */
function candleFromRow(row, { zone, ms }) {
  // Milliseconds here, converted to seconds in getCandles. Internal rows keep ms
  // because `wallToUtc` and the request window are ms, and one conversion at the
  // edge is one place to get the unit wrong.
  const time = wallToUtc(zone, naiveToWallMs(row.d));
  const open = Number(row.o);
  const high = Number(row.h);
  const low = Number(row.l);
  const close = Number(row.c);
  if (![open, high, low, close].every(Number.isFinite)) return null;
  return {
    time,
    open,
    high: Number.isFinite(high) ? high : Math.max(open, close),
    low: Number.isFinite(low) ? low : Math.min(open, close),
    close,
    volume: Number.isFinite(Number(row.v)) ? Number(row.v) : 0,
    // No per-bar update time from the vendor, so `timestamp` is left out rather
    // than filled with the bucket start, which is what `time` already is.
    bucketMs: ms,
  };
}

/** Ascending, de-duplicated by bucket start, oldest first (the contract). */
function sortRows(rows) {
  const byTime = new Map();
  for (const row of rows) if (row) byTime.set(row.time, row);
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

// ── Cache ───────────────────────────────────────────────────────────────────

/**
 * Cache of whole source windows, not of answers: an intraday entry holds every
 * bar of one window (or of the newest tape when the request had no edge), and
 * requests slice from it, so ten charts drawing the same page cost one vendor
 * call. Negative results are cached briefly to stop a failing symbol from being
 * retried on every paint.
 */
const cache = new Map(); // key -> { expires, rows, meta }
const inflight = new Map(); // key -> promise

function cached(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (hit.expires < Date.now()) {
    cache.delete(key);
    return null;
  }
  return hit;
}

async function getOrLoad(key, ttlMs, load) {
  const hit = cached(key);
  if (hit) return hit;
  const pending = inflight.get(key);
  if (pending) return pending;
  const promise = (async () => {
    try {
      const result = await load();
      cache.set(key, { ...result, expires: Date.now() + (result.rows.length ? ttlMs : 5_000) });
      return cache.get(key);
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, promise);
  return promise;
}

const SESSION_STEPS = [100, 300, 600, 1200, 2500, 5000];
/** Round a session count up to a step so different charts share one cache key. */
function sessionStep(needed) {
  for (const step of SESSION_STEPS) if (needed <= step) return step;
  return 5000;
}

// ── Sources ─────────────────────────────────────────────────────────────────

const INTRADAY_WINDOW = 500; // the service's ceiling, and the cache's depth

const DAY_MS = 86_400_000;
/** A US regular session. The padding below only has to be the right order of magnitude. */
const SESSION_MS = 6.5 * 60 * 60 * 1000;
/** The deepest range the vendor answers; MMDS caps its own pulls at 600 days. */
const VENDOR_DEPTH_DAYS = 600;

/**
 * The exchange-local session dates a paged intraday request covers.
 *
 * MMDS records a completed pull against exactly the `{from, to}` it was given
 * and serves that window from its tape afterwards, so deriving the same pair
 * for the same request is what makes a repeated page free. Both dates are
 * inclusive; `toMs` is exclusive, so the newest session is the one containing
 * the last instant it admits (a page starting at midnight would otherwise be
 * filed under the next day).
 *
 * Without a lower edge the window is sized to hold `limit` buckets: `limit`
 * times the frame, padded for the 17.5 hours a US session is closed and for
 * the weekend, because only five of seven calendar days trade. Asking for more
 * than the vendor keeps would only widen the marker, not the answer.
 */
function intradayWindow(fromMs, toMs, zone, frame, limit) {
  const newest = wallDateOf(zone, Math.max(0, toMs - 1));
  let startMs = fromMs;
  if (!(startMs > 0)) {
    // A session carries at least two bucket-widths' worth of candles for any
    // supported frame: 13 30-minute buckets, 7 hourly ones, and *two* 4-hour
    // ones from the 6.5-hour session. The floor alone says one for 4h, which
    // doubles the lookback into the vendor's ceiling; the answer is still one
    // pull of 500 buckets, so size for the service's ceiling rather than the
    // caller's (possibly larger) limit.
    const wanted = Math.min(limit, INTRADAY_WINDOW);
    const perSession = Math.max(2, Math.floor(SESSION_MS / frame.ms));
    const sessions = Math.ceil(wanted / perSession);
    const days = Math.min(VENDOR_DEPTH_DAYS, Math.ceil((sessions * 7) / 5) + 3);
    startMs = toMs - days * DAY_MS;
  }
  const oldest = wallDateOf(zone, Math.max(0, startMs));
  return oldest <= newest ? { from: oldest, to: newest } : { from: newest, to: newest };
}

async function loadIntraday(id, country, frame, window, assetClass) {
  const payload = await getIntraday(
    [id],
    country,
    frame.mmds,
    INTRADAY_WINDOW,
    config.intradayAllowFetch,
    window,
    assetClass,
  );
  const bars = sortRows(
    (payload?.bars?.[id]?.rows ?? []).map((row) => candleFromRow(row, { zone: zoneOf(country), ms: frame.ms })),
  );
  return {
    rows: bars,
    meta: {
      source: "intraday",
      fetched: payload?.fetched ?? null,
      complete: payload?.complete ?? null,
      // The most one pull can answer, whether the request named a window or not.
      deepestBuckets: INTRADAY_WINDOW,
      // What MMDS was asked for, so a caller can see why a page stops where it
      // does. `null` means the newest tape, which has no date.
      tapeWindow: window ?? null,
    },
  };
}

async function loadDaily(id, country, sessions, assetClass) {
  const payload = await getBars([id], country, sessions, config.historyAllowFetch, assetClass);
  const rows = payload?.bars?.[id]?.rows ?? [];
  return {
    rows: sortRows(rows.map((row) => candleFromRow(row, { zone: zoneOf(country), ms: FRAMES["1d"].ms }))),
    meta: {
      source: "daily",
      fetched: payload?.fetched ?? null,
      complete: payload?.complete ?? null,
      shortHistory: (payload?.short_history ?? []).includes(id),
      requestedSessions: payload?.requested_sessions ?? sessions,
    },
  };
}

/** Monday 00:00 in the exchange zone, as UTC ms. */
function weekStartMs(utcMs, zone) {
  const offset = zoneOffsetMs(zone, utcMs);
  const localMidnight = Math.floor((utcMs + offset) / 86_400_000) * 86_400_000;
  const weekday = new Date(localMidnight).getUTCDay(); // 0 = Sunday
  const sinceMonday = (weekday + 6) % 7;
  return wallToUtc(zone, localMidnight - sinceMonday * 86_400_000);
}

/** Weekly bars aggregated from daily ones, split on exchange-local Mondays. */
function aggregateWeeks(dailyRows, zone) {
  const out = [];
  let current = null;
  for (const bar of dailyRows) {
    const start = weekStartMs(bar.time, zone);
    if (!current || current.time !== start) {
      current = {
        time: start,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume,
        bucketMs: FRAMES["1w"].ms,
      };
      out.push(current);
    } else {
      current.high = Math.max(current.high, bar.high);
      current.low = Math.min(current.low, bar.low);
      current.close = bar.close;
      current.volume += bar.volume;
    }
  }
  return out;
}

// ── Public ──────────────────────────────────────────────────────────────────

/**
 * Serve an adapter CandleRequest.
 *
 * @param {{symbol:string,timeframe:string,limit?:number,fromMs?:number,toMs?:number}} request
 * @returns {Promise<{candles: object[], meta: object}>} oldest-first candles
 */
export async function getCandles(request) {
  // The route has already resolved the ticker, so this only needs the bare code
  // MMDS keys by and the market its suffix names. Nothing here consults a list of
  // permitted symbols: an instrument the service prices is one this bridge serves.
  const symbol = idOf(request.symbol);
  if (!symbol) {
    const error = new Error(`invalid symbol: ${request.symbol}`);
    error.status = 400;
    throw error;
  }
  // What the resolver learned this code is. A rate or an index only answers bar
  // requests that name its class, so a request that omits it gets nothing back even
  // though the series exists — `US10Y` is exactly that case. Undefined for shares.
  const assetClass = assetClassOf(request.symbol);
  const frame = resolveFrame(request.timeframe);
  if (!frame) {
    const error = new Error(
      `unsupported timeframe: ${request.timeframe} (supported: ${SUPPORTED_TIMEFRAMES.join(", ")})`,
    );
    error.status = 400;
    throw error;
  }

  const limit = Math.min(1000, Math.max(1, Number(request.limit) || 500));
  const toMs = Number(request.toMs) || Date.now();
  // An edge in the request means the caller is paging, not asking for "the
  // newest N bars": for intraday that is the difference between a window MMDS
  // can cache against and an anchorless call it must answer from what it holds.
  const explicitWindow = Number(request.fromMs) > 0;
  const fromMs = explicitWindow ? Number(request.fromMs) : 0;
  const paged = explicitWindow || Number(request.toMs) > 0;
  const country = countryOf(request.symbol);

  if (frame.empty) {
    return {
      candles: [],
      meta: {
        symbol,
        timeframe: request.timeframe,
        reason: "no_source",
        detail: "the local market-data service has no 1-minute frame; set MMDS_TIMEFRAME_FALLBACK=5m to serve 5m instead",
      },
    };
  }

  let rows;
  let meta;
  if (frame.daily) {
    // Daily bars are sessions, not wall-clock buckets, and the vendor always
    // answers with the most recent ones: there is no date anchor. So a window
    // has to be sized from *now* back to its lower edge, not by its own length
    // — asking for May in November means asking for every session since May,
    // and the response is then sliced. Weeks need about five sessions each.
    const backFromNow = explicitWindow ? Math.ceil((Date.now() - fromMs) / 86_400_000) : 0;
    // Daily bars come free out of the service's database, so a deep scroll-back
    // is a bigger response rather than a spend; the ceiling is its 5000 sessions.
    const needed = (frame.weekly ? limit * 5 : limit) + 10;
    const sessions = sessionStep(Math.max(backFromNow + 5, needed));
    const entry = await getOrLoad(`d:${country}:${symbol}:${sessions}`, config.candleTtlMs, () =>
      loadDaily(symbol, country, sessions, assetClass),
    );
    rows = frame.weekly ? aggregateWeeks(entry.rows, zoneOf(country)) : entry.rows;
    meta = { ...entry.meta, sessions };
  } else {
    // A paged request names the sessions it wants and gets them even when the
    // service's newest 500 buckets no longer reach that far; no edge at all
    // keeps the old "newest tape" request, which is what a first paint wants.
    const zone = zoneOf(country);
    const window = paged ? intradayWindow(fromMs, toMs, zone, frame, limit) : null;
    const key = `i:${country}:${symbol}:${frame.mmds}:${
      window ? `${window.from}..${window.to}` : "latest"
    }`;
    const entry = await getOrLoad(key, config.candleTtlMs, () =>
      loadIntraday(symbol, country, frame, window, assetClass),
    );
    rows = entry.rows;
    meta = entry.meta;
  }

  // Milliseconds internally, and `toMs` is exclusive: the chart pages with
  // `toMs = oldestBar.time`, so an inclusive upper edge would hand that same bar
  // back and scroll-back would never make progress. Converted to the seconds the
  // Candle contract asks for, once, here.
  const startMs = Number.isFinite(fromMs) ? fromMs : 0;
  const windowed = rows.filter((candle) => candle.time >= startMs && candle.time < toMs);
  const candles = windowed.slice(-limit).map(({ bucketMs, time, ...candle }) => ({
    time: toEpochSec(time),
    ...candle,
  }));

  return {
    candles,
    meta: {
      symbol,
      country,
      timeframe: request.timeframe,
      frame: frame.weekly ? "1w" : frame.daily ? "1d" : frame.mmds,
      substitute: frame.substitute ?? null,
      returned: candles.length,
      available: rows.length,
      // Seconds, like the candles: how far back the source answered. For a
      // windowed intraday pull this is the window's oldest bar, not the whole
      // tape; `tapeWindow` names the dates MMDS was asked for.
      oldestOwnedSec: rows.length ? toEpochSec(rows[0].time) : null,
      newestOwnedSec: rows.length ? toEpochSec(rows[rows.length - 1].time) : null,
      windowFromMs: fromMs,
      windowToMs: toMs,
      ...meta,
    },
  };
}

/** Cache inspection for /api/health. */
export function candleCacheStats() {
  return { entries: cache.size, inflight: inflight.size };
}

/**
 * Forget every cached window. Tests need this because the cache is module state
 * and one test's symbol must not answer another's request; a operator-facing
 * "reload this symbol" would use the same door.
 */
export function __resetCandleCacheForTests() {
  cache.clear();
  inflight.clear();
}
