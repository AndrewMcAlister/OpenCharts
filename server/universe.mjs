import { existsSync, readFileSync } from "node:fs";
import { config } from "./config.mjs";

/**
 * The starting watchlist, read from server/universe.json (MMDS_SYMBOLS_FILE to
 * point elsewhere).
 *
 * This used to be the allow-list for the whole terminal: a ticker absent from it
 * was refused with `unknown_symbol` before the market-data service was asked
 * anything, which is why typing a real symbol could do nothing at all. That job
 * now belongs to registry.mjs, which resolves any ticker straight from MMDS.
 *
 * What is left here is curation rather than permission — the names, categories and
 * tick sizes chosen by hand, shown without waiting on a vendor call, and available
 * before the service has been reached once. The file may be absent or empty: an
 * empty watchlist is not a broken terminal, it is one where every symbol is typed.
 *
 * Tickers stay bare because MMDS keys its responses by the bare symbol; the market
 * a code belongs to travels beside it as `country`.
 */

function load() {
  // One shape for every answer, empty included: `current()` is cached on first use,
  // so an early return that skipped `byId` would make the first lookup throw.
  if (!existsSync(config.universeFile)) return { symbols: [], byId: new Map() };
  let raw;
  try {
    raw = JSON.parse(readFileSync(config.universeFile, "utf8"));
  } catch (error) {
    throw new Error(`${config.universeFile}: ${error.message}`);
  }
  const entries = Array.isArray(raw) ? raw : raw.symbols;
  if (entries == null) return { symbols: [], byId: new Map() };
  if (!Array.isArray(entries)) throw new Error(`${config.universeFile}: expected a symbols array`);

  const symbols = [];
  const byId = new Map();
  const seen = new Set();
  for (const entry of entries) {
    const id = bareId(entry?.id);
    const country = String(entry?.country || "").trim().toUpperCase();
    if (!id || !country) throw new Error(`${config.universeFile}: entry needs id and country`);
    // Two markets under one bare code would collide in MMDS's response keys, which
    // is why the seed file spells each listing once. registry.mjs sidesteps this
    // by keying on `CODE@COUNTRY` rather than the bare ticker.
    if (seen.has(id)) throw new Error(`${config.universeFile}: duplicate id ${id}`);
    seen.add(id);
    const symbol = {
      id,
      name: id,
      displayName: entry.name || id,
      category: entry.category || `${country} Equity`,
      country,
      tickSize: Number(entry.tickSize) > 0 ? Number(entry.tickSize) : undefined,
    };
    symbols.push(symbol);
    byId.set(id, symbol);
  }
  return { symbols, byId };
}

/**
 * The bare form of a request: `CBA.AU` and `cba ` both land on `CBA`, because MMDS
 * answers keyed by the bare ticker whichever spelling was sent.
 */
export function bareId(id) {
  return String(id || "").trim().toUpperCase().replace(/\.(US|AU)$/, "");
}

let universe;
function current() {
  if (!universe) universe = load();
  return universe;
}

/** Seed entries in file order (also the priority order for tick polling). */
export function listSymbols() {
  return current().symbols;
}

export function findSymbol(id) {
  return current().byId.get(bareId(id));
}
