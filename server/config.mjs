import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Service configuration. Everything is environment-driven so the NSSM service
 * needs no code edits: set values with `nssm set OpenCharts AppEnvironmentExtra`.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

const num = (value, fallback) => {
  const n = Number(value);
  return value == null || value === "" || !Number.isFinite(n) ? fallback : n;
};
const bool = (value, fallback) =>
  value == null || value === "" ? fallback : /^(1|true|yes|on)$/i.test(String(value));
const origin = (value, fallback) => String(value || fallback).trim().replace(/\/+$/, "");

export const config = {
  /**
   * Bind address. Loopback unless this terminal is published on purpose: a
   * tunnel or reverse proxy on the same box connects through 127.0.0.1 and needs
   * no change here, only `ALLOWED_HOSTS` for the hostname it presents.
   */
  host: process.env.HOST || "127.0.0.1",
  port: num(process.env.PORT, 4173),
  staticDir: path.resolve(ROOT, process.env.STATIC_DIR || "dist"),

  /** The McTrader Market Data Service that owns every price on this box. */
  mmdsBase: origin(process.env.MMDS_BASE, "http://127.0.0.1:8003"),
  /** Shared password exchanged for an MMDS bearer token; never log this value. */
  mmdsPassword: (process.env.MMDS_Password ?? process.env.MMDS_PASSWORD ?? "").trim(),
  /**
   * Two budgets, because the two kinds of call are nothing alike: a quote read
   * is milliseconds, while an intraday frame the service has never pulled goes
   * to the vendor and takes about a minute. Failing a chart request at 10s
   * would make a symbol look broken when it is only slow once.
   */
  mmdsTimeoutMs: num(process.env.MMDS_TIMEOUT_MS, 10_000),
  candleTimeoutMs: num(process.env.MMDS_CANDLE_TIMEOUT_MS, 90_000),
  quoteTimeoutMs: num(process.env.MMDS_QUOTE_TIMEOUT_MS, 8_000),

  /**
   * How many bar fetches may run at once. The service's store is one SQL Server
   * and concurrent intraday pulls deadlock inside it, so the default is one: a
   * second chart frame waits its turn rather than failing. Quotes do not queue,
   * being served from the service's own cache and returning fast.
   */
  maxConcurrentFetch: Math.max(1, num(process.env.MMDS_MAX_CONCURRENT_FETCH, 1)),
  /**
   * Extra attempts for a bar call that failed quickly with a retryable error.
   * Two, because the service deadlocks with itself under load and has been seen
   * to lose twice in a row: a deadlock answers in about five seconds, so a retry
   * costs little and a chart that eventually paints is worth the wait.
   */
  mmdsRetries: Math.max(0, num(process.env.MMDS_RETRIES, 2)),
  /** Only retry failures faster than this; a call that ran to its timeout is not retried. */
  retryWindowMs: num(process.env.MMDS_RETRY_WINDOW_MS, 15_000),
  /** The first retry waits this long, then doubles, plus jitter. */
  retryBackoffMs: num(process.env.MMDS_RETRY_BACKOFF_MS, 1_500),
  /**
   * Quiet time the lane holds between bar calls: the store needs a moment to
   * settle after writing a frame, and the frame asked for immediately after it
   * is the one that gets picked as the deadlock victim.
   */
  fetchGapMs: num(process.env.MMDS_FETCH_GAP_MS, 1_000),

  /**
   * Optional starting watchlist. It is no longer the authority on what exists —
   * registry.mjs asks the market-data service for any ticker typed — but it is
   * still where hand-picked names, categories and tick sizes live, and its rows
   * are the only ones that never wait on a vendor call to appear. The file may be
   * absent or empty.
   */
  universeFile: path.resolve(ROOT, process.env.MMDS_SYMBOLS_FILE || "server/universe.json"),

  /**
   * The market a bare ticker belongs to. MMDS requires `country_code` on every
   * call because a ticker alone does not name an exchange — `GDX` is both a US ETF
   * and an ASX one — so typing bare tickers needs this default, and the other
   * market is reached by spelling it out (`GDX.AU`).
   */
  defaultCountry: (process.env.MMDS_DEFAULT_COUNTRY || "US").trim().toUpperCase(),
  /**
   * How long a ticker resolved from the service is remembered. Long on purpose:
   * resolution is a quote read plus a metered screener row, and an instrument's
   * name and venue do not move within a session.
   */
  symbolResolveTtlMs: num(process.env.MMDS_SYMBOL_TTL_MS, 6 * 60 * 60_000),

  /**
   * What else to ask a ticker is when the price endpoint refuses it. Only listed
   * securities are priced, so a yield, an index or a commodity answers `unpriced`
   * there while `/bars` serves it under its own `asset_class`. These are tried in
   * order for such a code, each with `allow_fetch: false`, so guessing costs one
   * rejected request rather than a vendor unit. Empty disables the search and leaves
   * `/price` as the only word on what exists.
   */
  assetClasses: (process.env.MMDS_ASSET_CLASSES || "rates,index,commodity,crypto,fx,futures")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),

  /**
   * Vendor calls are metered. Daily history is served from the local cache by
   * default; opt in per deployment if a symbol has never been pulled.
   */
  historyAllowFetch: bool(process.env.MMDS_HISTORY_ALLOW_FETCH, false),
  /** The 5-minute tape is already owned, so intraday reads may fetch. */
  intradayAllowFetch: bool(process.env.MMDS_INTRADAY_ALLOW_FETCH, true),
  /**
   * The local service has no 1-minute frame. Leave empty to answer `1m` with an
   * empty series, or name a real frame ("5m") to serve that instead.
   */
  timeframeFallback: (process.env.MMDS_TIMEFRAME_FALLBACK || "").trim(),

  /**
   * Bars are held for minutes rather than seconds. MMDS has no push, and an
   * intraday frame that its own cache has let go costs tens of seconds and real
   * vendor units to re-pull (measured: 38s for one symbol's 1-hour tape), while
   * the live edge of a chart comes from the tick pump regardless. A chart
   * redrawn or paged inside this window is served from here at no cost.
   */
  candleTtlMs: num(process.env.MMDS_CANDLE_TTL_MS, 120_000),
  /**
   * The top-of-book a pane asks for is only as fresh as the pump's last pass, so
   * caching a quote is about not hammering the service between passes.
   */
  quoteTtlMs: num(process.env.MMDS_QUOTE_TTL_MS, 4_000),

  /**
   * Live tick pump. Only symbols the browser has asked about are polled, and
   * freshness is tiered, because every quote the local service cannot answer
   * from its own cache is a metered vendor call:
   *
   *   - the `tickLiveSymbols` most recently watched symbols are polled with a
   *     tight `max_age_seconds`, so the chart in front of the user moves;
   *   - everything else is polled with the service's default age, which is
   *     served from its cache and costs nothing.
   *
   * Rough worst case with the defaults: ~3 paid quotes a minute, one symbol.
   */
  tickIntervalMs: num(process.env.TICK_INTERVAL_MS, 20_000),
  tickMaxSymbols: num(process.env.TICK_MAX_SYMBOLS, 6),
  tickLiveSymbols: num(process.env.MMDS_LIVE_SYMBOLS, 1),
  tickMaxAgeSeconds: num(process.env.MMDS_MAX_AGE_SECONDS, 15),
  tickBackgroundMaxAgeSeconds: num(process.env.MMDS_BACKGROUND_MAX_AGE_SECONDS, 300),
  tickInterestTtlMs: num(process.env.TICK_INTEREST_TTL_MS, 90_000),
  /** Pump regardless of market hours and of whether anything is watching. */
  pumpAlways: bool(process.env.MMDS_PUMP_ALWAYS, false),

  log: bool(process.env.LOG, true),
};
