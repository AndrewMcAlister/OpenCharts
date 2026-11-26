import { config } from "./config.mjs";
import { bareId, countryOf, isKnown, listSymbols, tickSizeOf } from "./universe.mjs";
import { anyMarketOpen, getPrices, parseVendorTime, straddle } from "./mmds.mjs";

/**
 * Live quotes as Server-Sent Events.
 *
 * SSE rather than WebSocket: the app's build-time CSP only whitelists http
 * origins in connect-src (a ws:// origin cannot even be added by
 * VITE_CSP_EXTRA_CONNECT), and a same-origin EventSource is covered by
 * `connect-src 'self'`.
 *
 * The McTrader service publishes no streaming feed, and every quote poll can be
 * a metered vendor call, so this pump is deliberately narrow:
 *   - it only polls symbols the browser has actually asked about,
 *   - it polls at most `tickMaxSymbols` of them per pass,
 *   - it idles while no client is attached and while no market is open.
 *
 * MMDS quotes carry no bid/ask, so the BBO is synthesised around the last
 * price at half the instrument's tick size.
 */

const clients = new Set();
const interest = new Map(); // bare symbol -> last-touched epoch ms
let timer = null;
let pumping = false;
let lastError = null;
let lastPollAt = null;
let lastPaid = []; // symbols the last poll actually cost vendor units for

const pad2 = (n) => String(n).padStart(2, "0");

/** Log line with a UTC timestamp; NSSM captures stdout to the log file. */
function log(...args) {
  if (!config.log) return;
  const d = new Date();
  const ts = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(
    d.getUTCHours(),
  )}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}Z`;
  console.log(ts, ...args);
}

/** Remember that the browser wants this symbol, for `tickInterestTtlMs`. */
export function noteInterest(symbol) {
  const id = bareId(symbol);
  if (!id || !isKnown(id)) return;
  interest.set(id, Date.now());
  if (interest.size > config.tickMaxSymbols * 4) {
    const cutoff = Date.now() - config.tickInterestTtlMs;
    for (const [key, at] of interest) if (at < cutoff) interest.delete(key);
  }
}

function liveSymbols() {
  const cutoff = Date.now() - config.tickInterestTtlMs;
  const alive = [];
  for (const [id, at] of interest) {
    if (at < cutoff) interest.delete(id);
    else if (countryOf(id)) alive.push(id);
  }
  return alive.sort((a, b) => interest.get(b) - interest.get(a)).slice(0, config.tickMaxSymbols);
}

function send(res, event) {
  try {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  } catch {
    clients.delete(res);
  }
}

/** Attach an SSE response. Returns a detach function. */
export function addClient(res, symbols) {
  clients.add(res);
  for (const s of symbols) noteInterest(s);
  log(`sse client attached (${clients.size}), polling`, liveSymbols().join(",") || "-");
  if (symbols.length) send(res, { type: "sync", symbols: liveSymbols() });
  start();
  return () => {
    if (clients.delete(res)) log(`sse client detached (${clients.size} left)`);
  };
}

export function streamStats() {
  return {
    clients: clients.size,
    polling: liveSymbols(),
    // Whether the interval is armed, not whether one pass happens to be in flight:
    // an operator reads this as "is the pump alive", and the re-entrancy guard is
    // almost always released by the time /api/health looks. `lastPollAt` is when it
    // last asked the service, which is also how to spot a pump that skips because
    // every market it watches is closed.
    running: timer != null,
    // Symbols the last poll actually cost vendor units for; the rest were served
    // free out of the service's own cache.
    lastPaid,
    lastPollAt,
    lastError,
  };
}

function groupByCountry(symbols) {
  const groups = new Map();
  for (const id of symbols) {
    const country = countryOf(id);
    if (!groups.has(country)) groups.set(country, []);
    groups.get(country).push(id);
  }
  return groups;
}

function tickFromQuote(id, quote) {
  const price = Number(quote?.price);
  if (!Number.isFinite(price) || price <= 0) return null;
  // Same straddle as /api/quote, so the price the chart marks and the price the
  // header quotes are the same number rather than two roundings of one.
  const { bid, ask } = straddle(price, tickSizeOf(id));
  const timestamp = parseVendorTime(quote?.as_of);
  return {
    type: "tick",
    symbol: id,
    bid,
    ask,
    timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
  };
}

async function pollOnce() {
  const symbols = liveSymbols(); // most recently watched first
  if (!symbols.length) return;
  const hot = new Set(symbols.slice(0, Math.max(0, config.tickLiveSymbols)));
  const events = [];
  const paid = [];
  for (const [country, group] of groupByCountry(symbols)) {
    const tiers = [
      [group.filter((id) => hot.has(id)), config.tickMaxAgeSeconds],
      [group.filter((id) => !hot.has(id)), config.tickBackgroundMaxAgeSeconds],
    ];
    for (const [batch, maxAgeSeconds] of tiers) {
      if (!batch.length) continue;
      try {
        const payload = await getPrices(batch.slice(0, 200), country, maxAgeSeconds);
        const quotes = payload?.quotes ?? {};
        for (const id of batch) {
          const tick = tickFromQuote(id, quotes[id]);
          if (tick) events.push(tick);
        }
        if (Array.isArray(payload?.fetched)) paid.push(...payload.fetched);
        if (Array.isArray(payload?.missing) && payload.missing.length) {
          lastError = `missing: ${payload.missing.join(",")}`;
        }
      } catch (err) {
        lastError = err?.message ?? String(err);
        log("quote poll failed:", lastError);
      }
    }
  }
  lastPollAt = Date.now();
  lastPaid = paid;
  if (!events.length) return;
  for (const res of clients) {
    for (const event of events) send(res, event);
  }
}

/**
 * The pump is cheap enough to run whenever a client is attached, but a market
 * that is closed will not move: skip those passes unless MMDS_PUMP_ALWAYS=1.
 * The first pass after attach always runs so a fresh chart gets a tick at once.
 */
async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    const fresh = lastPollAt == null || Date.now() - lastPollAt > 5 * 60_000;
    if (clients.size && (config.pumpAlways || fresh || (await anyMarketOpen()))) {
      await pollOnce();
    }
  } finally {
    pumping = false;
  }
}

export function start() {
  if (timer) return;
  timer = setInterval(() => {
    void pump();
  }, Math.max(1_000, config.tickIntervalMs));
  timer.unref?.();
  log(
    `tick pump started: every ${config.tickIntervalMs}ms, max ${config.tickMaxSymbols} symbols`,
  );
}

export function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}
