import { readFileSync } from "node:fs";
import { config } from "./config.mjs";

/**
 * The instrument universe, read from server/universe.json (MMDS_SYMBOLS_FILE to
 * point elsewhere). Tickers are bare because the market-data service keys its
 * responses by the bare symbol, so an id has to be unique across countries.
 *
 * Terms are static per country: this deployment is a paper terminal, so
 * instruments are quoted in their own currency at one share per contract with
 * no leverage. Real margin terms would come from the broker, not from here.
 */

/** Monday to Friday: the days both exchanges sit, ignoring public holidays. */
const WEEKDAYS = [1, 2, 3, 4, 5];

/**
 * `sessionTimezone` and `tradingHours` are read off the symbol by the
 * market-closed banner (`pages/trading/MarketClosedBanner.tsx`), which is not
 * part of `SymbolSchema`: days are 0 = Sunday and the times are the exchange's
 * own wall clock. The regular session only — the vendor's /schedule answers
 * just today-or-next, so holidays are never modelled here either.
 */
const TERMS = {
  US: {
    tickSize: 0.01,
    currency: "USD",
    sessionTimezone: "America/New_York",
    tradingHours: WEEKDAYS.map((dayOfWeek) => ({ dayOfWeek, openTime: "09:30", closeTime: "16:00" })),
  },
  AU: {
    tickSize: 0.01,
    currency: "AUD",
    sessionTimezone: "Australia/Sydney",
    tradingHours: WEEKDAYS.map((dayOfWeek) => ({ dayOfWeek, openTime: "10:00", closeTime: "16:00" })),
  },
};

function load() {
  const raw = JSON.parse(readFileSync(config.universeFile, "utf8"));
  const entries = Array.isArray(raw) ? raw : raw.symbols;
  if (!Array.isArray(entries)) throw new Error(`${config.universeFile}: expected a symbols array`);

  const symbols = [];
  const byId = new Map();
  const seen = new Set();
  for (const entry of entries) {
    const id = bareId(entry?.id);
    const country = String(entry?.country || "").trim().toUpperCase();
    if (!id || !country) throw new Error(`${config.universeFile}: entry needs id and country`);
    if (seen.has(id)) throw new Error(`${config.universeFile}: duplicate id ${id}`);
    seen.add(id);
    const terms = { tickSize: 0.01, currency: country, sessionTimezone: "UTC", tradingHours: [], ...(TERMS[country] ?? {}) };
    const tickSize = Number(entry.tickSize) > 0 ? Number(entry.tickSize) : terms.tickSize;
    symbols.push({
      id,
      name: id,
      displayName: entry.name || id,
      category: entry.category || `${country} Equity`,
      contractSize: 1,
      tickSize,
      tickValue: tickSize,
      marginPercent: 100,
      maxLeverage: 1,
      commission: 0,
      swapLong: 0,
      swapShort: 0,
      tradingHoursStart: null,
      tradingHoursEnd: null,
      isActive: true,
      // Kept alongside the contract-shaped record: the browser needs the market
      // a ticker belongs to, the currency it trades in (the order ticket and
      // the positions table read `currency`), and its session (see TERMS).
      country,
      currency: terms.currency,
      sessionTimezone: terms.sessionTimezone,
      tradingHours: terms.tradingHours,
    });
    byId.set(id, symbols[symbols.length - 1]);
  }
  if (!symbols.length) throw new Error(`${config.universeFile}: no symbols`);
  return { symbols, byId };
}

/**
 * The key for a request. The watchlist may show `CBA.AU` while the vendor wants
 * the bare `CBA`, and its responses come back keyed by the bare form, so every
 * lookup lands on the same record whichever spelling a caller used.
 */
export function bareId(id) {
  return String(id || "").trim().toUpperCase().replace(/\.(US|AU)$/, "");
}

let universe;
function current() {
  if (!universe) universe = load();
  return universe;
}

/** Symbol records in universe order (also the priority order for tick polling). */
export function listSymbols() {
  return current().symbols;
}

export function findSymbol(id) {
  return current().byId.get(bareId(id));
}

export function isKnown(id) {
  return current().byId.has(bareId(id));
}

export function countryOf(id) {
  return findSymbol(id)?.country;
}

export function tickSizeOf(id) {
  return findSymbol(id)?.tickSize ?? 0.01;
}

/** Universe ids grouped by country, for the batched MMDS calls. */
export function idsByCountry() {
  const groups = new Map();
  for (const symbol of listSymbols()) {
    if (!groups.has(symbol.country)) groups.set(symbol.country, []);
    groups.get(symbol.country).push(symbol.id);
  }
  return groups;
}
