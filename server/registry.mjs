import { aliasOf } from "./aliases.mjs";
import { config } from "./config.mjs";
import { MmdsError, getBars, getPrice, screenerRows, zoneOf } from "./mmds.mjs";
import { listSymbols } from "./universe.mjs";

/**
 * Which instruments exist, answered by the market-data service rather than a list.
 *
 * This replaced a static universe file as the authority on what may be charted.
 * A typed ticker used to be looked up in `universe.json` and refused with
 * `unknown_symbol` when absent, so a symbol the vendor priced happily was
 * invisible in the terminal until someone edited a file and restarted. Now every
 * request asks MMDS directly, which is the only thing that actually knows:
 *
 *   - `/price/{symbol}` answers for anything priced in that market, and 404s with
 *     `unpriced` for anything not — one call settles existence and price at once;
 *   - `/screener` filtered on `code` supplies what no price endpoint carries: the
 *     display name, sector, and the exchange the ticker really trades on.
 *
 * A market has to be named either way: `country_code` is required by MMDS because
 * `GDX` is a US ETF and an ASX one, at $78.14 and $101.19. So the identity of an
 * instrument is the pair, and `keyOf` is how the pair is held in one string —
 * suffixed spellings are what makes `GDX` and `GDX.AU` two rows rather than one
 * overwriting the other.
 *
 * Terms (currency, tick, session) still come from `TERMS` per market: MMDS quotes
 * a price, it does not describe a contract, and this is a paper terminal where
 * those are chosen rather than brokered.
 */

/** Monday to Friday: the days both markets sit, ignoring public holidays. */
const WEEKDAYS = [1, 2, 3, 4, 5];

/**
 * Contract terms per market country code, plus how its session reads. Used for
 * every symbol resolved from MMDS, and as defaults for a seed entry whose market
 * is not listed here.
 */
export const TERMS = {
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

/** Market country codes this deployment can serve. MMDS only accepts US and AU. */
const MARKETS = new Set(["US", "AU"]);

export function markets() {
  return [...MARKETS];
}

/**
 * What kind of thing a ticker is, in MMDS's vocabulary.
 *
 * `/price` and `/screener` only know about listed securities, so `US10Y` — the US
 * 10-year yield — answers `unpriced` there while `/bars` happily returns it under
 * `asset_class: "rates"`. Without this, a real series the service serves is refused
 * before anything is asked for it. MMDS rejects an unknown class outright, which
 * makes guessing harmless: a wrong guess costs one 400, not a vendor unit.
 *
 * `shares` is deliberately absent: it is the service's own default when the field is
 * omitted, so probing it would ask the same question twice.
 */
export const DEFAULT_ASSET_CLASSES = ["rates", "index", "commodity", "crypto", "fx", "futures"];
export const ASSET_CLASSES = config.assetClasses.length ? config.assetClasses : DEFAULT_ASSET_CLASSES;

/** The class a request should carry upstream: nothing for a listed share. */
function assetClassParam(assetClass) {
  return assetClass && assetClass !== "shares" ? assetClass : undefined;
}

/**
 * The market a ticker belongs to, from its suffix (`GDX.AU` → AU), or the default
 * when it has none. `MMDS_DEFAULT_COUNTRY` is how a deployment that lives on one
 * exchange types bare tickers and gets that exchange; the other market stays
 * reachable by spelling it out.
 *
 * A curated spot alias (`XAGUSD`) becomes the instrument that stands in for it
 * here, before anything else looks at the pair: the target is the identity from
 * this point on, so candles, ticks and orders all address it and only `aliasFor`
 * on the parse result remembers what was typed. See aliases.mjs for why these
 * codes need the substitution at all.
 */
export function parseSymbol(input, defaultCountry = config.defaultCountry) {
  const text = String(input || "").trim().toUpperCase();
  const match = /^(.*)\.([A-Z]{2})$/.exec(text);
  const suffix = match?.[2];
  const bare = (match ? match[1] : text).trim();
  if (!bare) return null;
  const alias = aliasOf(bare);
  if (alias) {
    return { id: alias.target, country: alias.country, key: `${alias.target}@${alias.country}`, suffixed: false, aliasFor: bare };
  }
  const country = suffix && MARKETS.has(suffix) ? suffix : String(defaultCountry || "US").toUpperCase();
  return { id: bare, country, key: `${bare}@${country}`, suffixed: Boolean(match) };
}

/**
 * A contract-shaped record for one ticker in one market. `name` is the canonical,
 * addressable spelling: bare in the deployment's own market, suffixed in any other,
 * so `CBA` and `CBA.AU` can never collapse into one row.
 */
function record(id, country, meta = {}) {
  const terms = { tickSize: 0.01, currency: country, sessionTimezone: zoneOf(country), tradingHours: [], ...(TERMS[country] ?? {}) };
  const tickSize = Number(meta.tickSize) > 0 ? Number(meta.tickSize) : terms.tickSize;
  return {
    id,
    name: country !== config.defaultCountry ? `${id}.${country}` : id,
    displayName: meta.name || id,
    category: meta.category || `${country} Equity`,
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
    country,
    currency: terms.currency,
    sessionTimezone: terms.sessionTimezone,
    tradingHours: terms.tradingHours,
    // Which exchanges the vendor reports for this code. Only in the seed list,
    // where it was written by hand; a resolved symbol names its own venue once
    // the screener has answered.
    exchange: meta.exchange ?? null,
    // What MMDS serves this code as. `shares` needs no parameter upstream; a rate,
    // index or commodity only answers bar requests that name its class, so every
    // later call has to carry it (see candles.mjs).
    assetClass: meta.assetClass || "shares",
  };
}

/**
 * A tick wide enough to see. A yield trades in thousandths of a percent and an index
 * moves in whole points, so the equity default would render a rate chart as one flat
 * line of rounded numbers. Derived from the series' own magnitude rather than guessed
 * per class: two decimals on something near 5, fewer where prices are large.
 */
function tickSizeFor(assetClass, price) {
  if (assetClass === "shares" || !Number.isFinite(price) || price <= 0) return undefined;
  const digits = price >= 1000 ? 0 : price >= 100 ? 1 : price >= 1 ? 2 : 4;
  return Number((10 ** -digits).toFixed(6));
}

/** How a non-equity is grouped in the watchlist when nothing describes it. */
function categoryFor(assetClass, country) {
  if (assetClass === "shares") return undefined;
  const label = { rates: "Rates", index: "Index", commodity: "Commodity", crypto: "Crypto", fx: "FX", futures: "Futures" };
  return `${country} ${label[assetClass] || assetClass}`;
}

/**
 * Does this code exist as something other than a listed share? Answered by asking
 * for one cached daily bar per class and taking the first that returns rows.
 * `allow_fetch: false` throughout: an existence test must not be able to bill a
 * vendor unit.
 *
 * Sequentially, on purpose. Bar calls share a lane — the service writes one shared
 * store and deadlocks with itself when two pull at once — so six parallel probes
 * would spend the whole lane's capacity, queue behind each other anyway, and delay
 * the chart the user is waiting for. A cached read answers in milliseconds, and this
 * runs only for a ticker `/price` has already refused, which is rare: usually a typo,
 * once, then remembered.
 *
 * Returns null when no class serves it — the same answer `/price` gives for a typo.
 */
async function probeBars(id, country) {
  for (const assetClass of ASSET_CLASSES) {
    try {
      const payload = await getBars([id], country, 2, false, assetClass);
      const rows = payload?.bars?.[id]?.rows;
      if (Array.isArray(rows) && rows.length) return assetClass;
    } catch {
      // Unknown class (400), no provider for it, or an unreachable service. All mean
      // "not this one", never "does not exist" — the last class decides.
    }
  }
  return null;
}

/**
 * A ticker's name and venue, from one screener query per market. The vendor bills
 * this call, so it runs for the seed list in a single batch (all its codes at
 * once) and for a typed symbol on its own — and never again for a code already
 * answered, cached or not: `last_day_data_date` says the row is yesterday's, so
 * there is nothing to refresh within a session.
 */
const descriptions = new Map(); // `${country}:${id}` -> { name, exchange } | null
let seedRequested = new Set();

function rememberRows(country, rows) {
  for (const row of rows ?? []) {
    const id = String(row?.code || "").trim().toUpperCase();
    if (!id) continue;
    descriptions.set(`${country}:${id}`, {
      name: String(row.name || "").trim() || null,
      exchange: String(row.exchange || "").trim() || null,
      // Sector and industry are empty for ETFs on this vendor, so a category is
      // only inferred when there is something to infer it from.
      sector: String(row.sector || row.industry || "").trim() || null,
    });
  }
}

/** Ask the vendor for these codes' descriptions in one call per market. */
async function describe(ids) {
  const byCountry = new Map();
  for (const { id, country } of ids) {
    if (descriptions.has(`${country}:${id}`)) continue;
    if (!byCountry.has(country)) byCountry.set(country, []);
    byCountry.get(country).push(id);
  }
  await Promise.all(
    [...byCountry].map(async ([country, codes]) => {
      // The vendor caps `in` lists; chunk so a big seed file cannot fail whole.
      for (let i = 0; i < codes.length; i += 100) {
        const chunk = codes.slice(i, i + 100);
        try {
          // `in` takes an array of values, not a joined string: MMDS answers
          // `unsupported-filter` for the string form, and a caller that swallowed the
          // error would serve a watchlist of bare tickers forever.
          const rows = await screenerRows(country, [["code", "in", chunk]], Math.min(200, chunk.length * 2));
          rememberRows(country, rows);
        } catch {
          // Names are decoration: a chart without one is still a chart. Mark the
          // chunk answered so a vendor refusal is not re-billed on every request.
          for (const id of chunk) if (!descriptions.has(`${country}:${id}`)) descriptions.set(`${country}:${id}`, null);
        }
      }
    }),
  );
}

/** The description for one resolved ticker, fetched once. Never throws. */
async function describeOne(id, country) {
  if (descriptions.has(`${country}:${id}`)) return descriptions.get(`${country}:${id}`);
  await describe([{ id, country }]);
  return descriptions.get(`${country}:${id}`) ?? null;
}

// ── Resolution ──────────────────────────────────────────────────────────────

const resolved = new Map(); // key -> { record, expires } | null
const inflight = new Map(); // key -> promise
const failures = new Map(); // key -> epoch ms of the last refusal
/**
 * Why a key has no record. `failures` only remembers that a question was asked,
 * which is enough for a chart — but search has to answer for every venue, and an
 * outage in one market is not the same as that market saying "not listed".
 */
const failureReasons = new Map(); // key -> Error

/** A symbol that does not price is retried for a minute, not on every paint. */
const NEGATIVE_TTL_MS = 60_000;

/** A 404 is an answer from the market, not a failure to reach it. */
const isRefusal = (error) => error instanceof MmdsError && error.status === 404;

function seedRecords() {
  return listSymbols().map((s) => record(s.id, s.country, { name: s.displayName, category: s.category, tickSize: s.tickSize, exchange: s.exchange }));
}

/**
 * Resolve one ticker to a symbol record, asking MMDS when it is not already known.
 *
 * Returns null when the market refuses to price it — a typo, or a real ticker in
 * the wrong market. That is the only honest answer available: MMDS has no search
 * by name that would say what was meant.
 */
export async function resolve(input) {
  const parsed = parseSymbol(input);
  if (!parsed) return null;
  const { id, country, key } = parsed;

  const hit = resolved.get(key);
  // An alias is answered with a copy that names what was typed; the cached record
  // itself stays plain, so a direct lookup of the target never inherits the alias.
  if (hit && hit.expires > Date.now()) return parsed.aliasFor ? { ...hit.record, aliasFor: parsed.aliasFor } : hit.record;
  if (!hit && failures.get(key) > Date.now() - NEGATIVE_TTL_MS) return null;

  const pending = inflight.get(key);
  if (pending) return pending;

  const work = (async () => {
    try {
      // One quote is the existence test, and it is deliberately not a metered call:
      // `max_age_seconds: 0` lets MMDS answer from its own store or refuse to fetch,
      // so looking something up — including a typo — cannot cost a unit. The single
      // endpoint rather than the batch because it answers per ticker: a batch reports
      // a miss by leaving the code out, which is indistinguishable from a response
      // whose shape nobody expected.
      const quote = await getPrice(id, country).catch((error) => {
        if (isRefusal(error)) return null;
        throw error;
      });
      const price = Number(quote?.price);
      // A refused price is not yet "does not exist": only listed securities are
      // priced, so a yield or an index has to be asked of the bar endpoint instead.
      const assetClass = Number.isFinite(price) && price > 0 ? "shares" : await probeBars(id, country);
      if (!assetClass) throw new MmdsError("/price", 404, { error: "unpriced" });

      const known = seedRecords().find((r) => r.id === id && r.country === country);
      // Nothing describes a rate series: the screener has no row for it, so asking
      // would bill a unit to learn nothing.
      const about = assetClass === "shares" ? await describeOne(id, country) : null;
      const rec = record(id, country, {
        name: about?.name || known?.displayName,
        category: known?.category ?? (about?.sector ? `${country} ${about.sector}` : categoryFor(assetClass, country)),
        tickSize: known?.tickSize ?? tickSizeFor(assetClass, price),
        exchange: about?.exchange ?? known?.exchange,
        assetClass,
      });
      resolved.set(key, { record: rec, expires: Date.now() + config.symbolResolveTtlMs });
      failures.delete(key);
      failureReasons.delete(key);
      // The target's record is what gets cached and what every downstream layer
      // trades by; the alias travels on the copy that goes back to the caller, so
      // the terminal can say "proxy for XAGUSD" instead of silently charting SLV.
      return parsed.aliasFor ? { ...rec, aliasFor: parsed.aliasFor } : rec;
    } catch (error) {
      failures.set(key, Date.now());
      failureReasons.set(key, error);
      if (config.log && !isRefusal(error)) {
        console.warn(`[registry] ${key} unresolved: ${error?.message}`);
      }
      return null;
    } finally {
      inflight.delete(key);
    }
  })();

  inflight.set(key, work);
  return work;
}

/**
 * Every market's listing of a typed code, default market first.
 *
 * `resolve` names one market because a price request has to. A person typing a
 * code has not named one, and `GDX` is both a US ETF and an ASX one at a different
 * price. Answering with the default listing alone would silently chart the wrong
 * instrument, so this asks every market and returns all that price it. An
 * explicitly suffixed query stays scoped to the market it names.
 *
 * Empty means nowhere prices it — never that the code is merely absent from one
 * market. `null`/`undefined` input is no question at all, also answered empty.
 *
 * A curated spot alias has exactly one venue — the market its entry names — so
 * it is not asked of the others, and the answer carries `aliasFor` back so the
 * terminal can say what was substituted.
 */
export async function searchSymbols(input) {
  const text = String(input || "").trim().toUpperCase();
  const parsed = parseSymbol(text);
  if (!parsed) return [];

  // `.AU` names a market; an unknown suffix such as `BRK.B` is part of the code.
  const scoped = text.endsWith(`.${parsed.country}`);
  const countries = parsed.aliasFor
    ? [parsed.country] // a curated proxy names its market; there is no second venue to offer
    : scoped
      ? [parsed.country]
      : [config.defaultCountry, ...markets().filter((country) => country !== config.defaultCountry)];

  const asked = countries.map((country) => ({
    key: `${parsed.id}@${country}`,
    // A bare spelling means the default market; every other market has to be
    // spelled out or `resolve` would read it as the default too.
    spelling: country === config.defaultCountry ? parsed.id : `${parsed.id}.${country}`,
  }));
  const found = await Promise.all(asked.map(({ spelling }) => resolve(spelling)));

  // A market we could not reach means this is not "every venue": answering with
  // whichever markets replied would look exactly like a complete list.
  const unreachable = asked
    .map(({ key }) => failureReasons.get(key))
    .find((error) => error && !isRefusal(error));
  if (unreachable) throw unreachable;

  // `asked` is rebuilt from the rewritten parse, so what was typed survives only
  // on `parsed.aliasFor` — attach it back, or the proxy would look like the code
  // the user typed.
  const annotated = parsed.aliasFor
    ? found.map((record) => (record ? { ...record, aliasFor: parsed.aliasFor } : record))
    : found;

  const seen = new Set();
  return annotated.filter((record) => {
    if (!record || seen.has(record.name)) return false;
    seen.add(record.name);
    return true;
  });
}

/** Resolved-only view, for code that must not trigger a vendor call. */
export function resolvedRecord(input) {
  const parsed = parseSymbol(input);
  if (!parsed) return null;
  return resolved.get(parsed.key)?.record ?? null;
}

/**
 * The watchlist list: the seed file plus everything resolved since start-up, with
 * names and venues filled in from the vendor where it answers.
 *
 * The seed is enriched in one batched screener call rather than per symbol, which
 * is the difference between two vendor units a session and sixty.
 */
export async function listAll() {
  const seed = seedRecords();
  const missing = seed.filter((s) => !descriptions.has(`${s.country}:${s.id}`) && !seedRequested.has(`${s.country}:${s.id}`));
  if (missing.length) {
    for (const s of missing) seedRequested.add(`${s.country}:${s.id}`);
    await describe(missing.map((s) => ({ id: s.id, country: s.country })));
  }
  const enriched = seed.map((s) => {
    const about = descriptions.get(`${s.country}:${s.id}`);
    if (!about) return s;
    return {
      ...s,
      displayName: about.name || s.displayName,
      exchange: about.exchange || s.exchange,
      category: s.category === `${s.country} Equity` && about.sector ? `${s.country} ${about.sector}` : s.category,
    };
  });

  const seen = new Set(enriched.map((s) => s.name));
  for (const entry of resolved.values()) {
    const rec = entry?.record;
    if (rec && !seen.has(rec.name)) {
      seen.add(rec.name);
      enriched.push(rec);
    }
  }
  return enriched.sort((a, b) => a.name.localeCompare(b.name));
}

export function countryOf(input) {
  return parseSymbol(input)?.country;
}

export function idOf(input) {
  return parseSymbol(input)?.id;
}

export function keyOf(input) {
  return parseSymbol(input)?.key;
}

export function tickSizeOf(input) {
  const parsed = parseSymbol(input);
  if (!parsed) return 0.01;
  return resolved.get(parsed.key)?.record?.tickSize ?? TERMS[parsed.country]?.tickSize ?? 0.01;
}

/**
 * What MMDS has to be told this code is, so a bar request reaches it. `shares` is
 * the service's own default and travels as nothing rather than as a field, which
 * keeps every equity call byte-identical to what it was before rates existed.
 */
export function assetClassOf(input) {
  const parsed = parseSymbol(input);
  if (!parsed) return undefined;
  return assetClassParam(resolved.get(parsed.key)?.record?.assetClass);
}

/** Health diagnostics. */
export function registryStats() {
  return { resolved: resolved.size, defaultCountry: config.defaultCountry, described: descriptions.size };
}

/** Test seam: forget everything learned at runtime. */
export function __resetRegistryForTests() {
  resolved.clear();
  inflight.clear();
  failures.clear();
  failureReasons.clear();
  descriptions.clear();
  seedRequested = new Set();
}
