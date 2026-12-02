import { Star } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { cn } from "../../lib/utils.ts";
import { safeStorage } from "../../lib/safe-storage.ts";
import { MarketRiskBadge } from "../compliance/index.ts";
import { hlCandidates, lookupHlSymbol } from "../lookup.ts";
import { api } from "../../services/api.ts";
import { SymbolOpenButton } from "../../pages/trading/SymbolOpen.tsx";
import { formatPrice } from "./format.ts";
import { getHlRegistry } from "./mode.ts";
import {
  WATCHLIST_CATEGORIES,
  countByFilter,
  filterWatchlist,
  nextTabIndex,
  windowRange,
  type WatchlistFilter,
} from "./watchlistModel.ts";
import type { WatchlistPanelProps } from "../../pages/trading/WatchlistPanel.tsx";

/** Fixed row height: lets a few hundred markets render as a window of ~20 rows. */
const ROW_HEIGHT = 46;
/** Used until the real viewport is measured (and in environments with no layout). */
const FALLBACK_VIEWPORT = 480;
const FAVORITES_KEY = "watchlist_favorites";
/** How long the Open button holds its press highlight. */
const FLASH_MS = 450;

/**
 * The market-data bridge's own question, used when a ticker is not one of
 * Hyperliquid's perps. Same-origin `/api`, which is how the service serves both the
 * app and its API on one port; absent bridge, absent answer — this returns null
 * rather than inventing one, and throws only when the request itself failed.
 */
async function bridgeResolve(symbol: string) {
  const res = await fetch(`/api/resolve?symbols=${encodeURIComponent(symbol)}`);
  if (!res.ok) throw new Error(`market data service answered ${res.status}`);
  const payload = (await res.json()) as { symbols?: Record<string, unknown> };
  const record = payload.symbols?.[symbol];
  return record ? (record as Awaited<ReturnType<typeof api.getSymbols>>[number]) : null;
}

const TABS: ReadonlyArray<{ id: WatchlistFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "favorites", label: "Favorites" },
  ...WATCHLIST_CATEGORIES.map((c) => ({ id: c, label: c })),
];

function loadFavorites(): Set<string> {
  const saved = safeStorage.getJSON<unknown>(FAVORITES_KEY, []);
  return new Set(Array.isArray(saved) ? saved.filter((x): x is string => typeof x === "string") : []);
}

/**
 * What the Open button says after a press, in Hyperliquid mode.
 *
 * `failed` is used for an incomplete market list as well as for a bridge that did not
 * answer: both mean "we could not find out", and neither entitles the panel to tell
 * the trader the ticker does not exist.
 */
type HlOpenState =
  | { kind: "idle" }
  | { kind: "pressed" }
  | { kind: "resolved"; symbol: string; note?: string }
  | { kind: "not_found"; symbol: string; candidates: string[] }
  | { kind: "failed"; symbol: string; reason: string; candidates: string[] };

export function HlWatchlist({ symbols, ticks, selectedSymbol, onSelect }: WatchlistPanelProps) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<WatchlistFilter>("all");
  // Favourites are a device preference, deliberately not routed through the account storage driver.
  const [favorites, setFavorites] = useState<Set<string>>(loadFavorites);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(FALLBACK_VIEWPORT);
  const scroller = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [open, setOpen] = useState<HlOpenState>({ kind: "idle" });

  /** Same highlight the mmds panels use, so a press looks the same everywhere. */
  const flashPress = useCallback(() => {
    setOpen({ kind: "pressed" });
    window.setTimeout(() => setOpen((s) => (s.kind === "pressed" ? { kind: "idle" } : s)), FLASH_MS);
  }, []);

  const toggleFavorite = useCallback((name: string) => {
    setFavorites((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      safeStorage.setJSON(FAVORITES_KEY, [...next]);
      return next;
    });
  }, []);

  const counts = useMemo(() => countByFilter(symbols, favorites), [symbols, favorites]);
  const rows = useMemo(() => filterWatchlist(symbols, { query, filter, favorites }), [symbols, query, filter, favorites]);

  // Track the scroller's height so the window matches what is on screen.
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (el.clientHeight > 0) setViewport(el.clientHeight);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // A new filter or search starts from the top.
  useEffect(() => {
    // The scroll event this fires keeps `scrollTop` state in step.
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [query, filter]);

  const { start, end } = windowRange({ scrollTop, viewportHeight: viewport, rowHeight: ROW_HEIGHT, count: rows.length });
  const registry = getHlRegistry();

  // Enter means "open this". The list below is a filter over Hyperliquid's own
  // universe, so a code outside it matched nothing and Enter had no handler to reach —
  // the box looked dead. This asks the registry, then the market-data bridge for the
  // same ticker, because `GDX` or `US10Y` may be listed there rather than as a perp.
  const openTyped = useCallback(
    async (typed: string) => {
      const text = typed.trim();
      if (!text) return;
      flashPress();
      if (!registry) {
        // No registry means Hyperliquid mode never finished composing; selecting is
        // still the honest attempt, and there is nothing to claim about the result.
        onSelect(text);
        setOpen({ kind: "resolved", symbol: text, note: "market list not loaded" });
        return;
      }
      try {
        const found = await lookupHlSymbol(text, registry, bridgeResolve);
        if (found.kind === "here") {
          onSelect(found.market.symbol);
          setOpen({ kind: "resolved", symbol: found.market.symbol });
          return;
        }
        if (found.kind === "there") {
          onSelect(found.symbol.name);
          setOpen({ kind: "resolved", symbol: found.symbol.name, note: `not a perp — ${found.source}` });
          return;
        }
        // Absence, unless the list is incomplete. Saying "does not exist" while a
        // builder dex failed to load would be a lie with a confident face.
        setOpen({
          kind: found.partial ? "failed" : "not_found",
          symbol: text,
          reason: "the market list is incomplete right now, so this may still exist",
          candidates: found.candidates,
        });
      } catch (error) {
        setOpen({
          kind: "failed",
          symbol: text,
          reason: error instanceof Error ? error.message : "neither feed answered",
          candidates: hlCandidates(text, registry),
        });
      }
    },
    [flashPress, onSelect, registry],
  );

  const onTabKey = (e: KeyboardEvent, index: number) => {
    const next = nextTabIndex(e.key, index, TABS.length);
    if (next === null) return;
    e.preventDefault();
    const tab = TABS[next];
    if (tab) setFilter(tab.id);
    tabRefs.current[next]?.focus();
  };

  return (
    <div className="flex h-full flex-col" data-testid="hl-watchlist">
      <div className="border-b border-border bg-secondary px-3 py-2">
        <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">Markets</h3>
        <div className="flex items-center gap-1">
          <input
            type="search"
            aria-label="Search markets"
            placeholder="Search, or type a ticker and press Enter"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setOpen({ kind: "idle" });
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void openTyped(query);
              }
            }}
            className="min-w-0 flex-1 text-xs"
          />
          <SymbolOpenButton state={open} disabled={!query.trim()} onPress={() => void openTyped(query)} />
        </div>
        {open.kind === "not_found" || open.kind === "failed" ? (
          <div data-testid="hl-open-status" className="pt-1 text-[10px] leading-snug text-muted-foreground">
            <p>
              No Hyperliquid market named &ldquo;{open.symbol}&rdquo;
              {open.kind === "failed" && open.reason ? ` — ${open.reason}` : "."}
            </p>
            {open.candidates.length > 0 && (
              <p className="mt-1 flex flex-wrap items-center gap-1">
                <span>Closest:</span>
                {open.candidates.map((name) => (
                  <button
                    key={name}
                    type="button"
                    onClick={() => void openTyped(name)}
                    className="rounded bg-card px-1.5 py-0.5 text-foreground hover:bg-primary/20"
                  >
                    {name}
                  </button>
                ))}
              </p>
            )}
          </div>
        ) : null}
      </div>

      <div role="tablist" aria-label="Market categories" className="flex gap-1 overflow-x-auto border-b border-border px-2 py-1 text-[10px]">
        {TABS.map((t, i) => {
          const selected = filter === t.id;
          return (
            <button
              key={t.id}
              ref={(el) => {
                tabRefs.current[i] = el;
              }}
              type="button"
              role="tab"
              aria-selected={selected}
              tabIndex={selected ? 0 : -1}
              onClick={() => setFilter(t.id)}
              onKeyDown={(e) => onTabKey(e, i)}
              className={cn(
                "flex items-center gap-1 whitespace-nowrap rounded px-2 py-0.5",
                selected ? "bg-primary text-primary-foreground" : "hover:bg-secondary",
              )}
            >
              {t.id === "favorites" && <Star className="h-2.5 w-2.5" fill="currentColor" aria-hidden />}
              {t.label}
              <span className="opacity-60">{counts[t.id]}</span>
            </button>
          );
        })}
      </div>

      <div
        ref={scroller}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        className="flex-1 overflow-y-auto"
        role="tabpanel"
        aria-label="Markets"
      >
        {rows.length === 0 ? (
          <div className="p-4 text-center text-xs text-muted-foreground" data-testid="watchlist-empty">
            {filter === "favorites" ? "Star a market to pin it here." : "No markets match."}
          </div>
        ) : (
          <ul className="relative" style={{ height: rows.length * ROW_HEIGHT }} aria-label="Markets">
            {rows.slice(start, end).map((s, i) => {
              const index = start + i;
              const t = ticks[s.name];
              const isFav = favorites.has(s.name);
              const market = registry?.bySymbol(s.name);
              const lev = market?.maxLeverage ?? (s as { maxLeverage?: number }).maxLeverage;
              return (
                <li
                  key={s.name}
                  aria-setsize={rows.length}
                  aria-posinset={index + 1}
                  style={{ position: "absolute", top: index * ROW_HEIGHT, height: ROW_HEIGHT, left: 0, right: 0 }}
                  className={cn(
                    "flex items-center justify-between border-b border-border/30 px-3 text-xs hover:bg-secondary",
                    s.name === selectedSymbol && "bg-secondary",
                  )}
                >
                  <button
                    type="button"
                    aria-label={isFav ? `Remove ${s.name} from favorites` : `Add ${s.name} to favorites`}
                    aria-pressed={isFav}
                    onClick={() => toggleFavorite(s.name)}
                    className={cn("mr-1 shrink-0", isFav ? "text-yellow-400" : "text-muted-foreground/30 hover:text-yellow-400/60")}
                  >
                    <Star className="h-3 w-3" fill={isFav ? "currentColor" : "none"} />
                  </button>
                  <button
                    type="button"
                    onClick={() => onSelect(s.name)}
                    aria-current={s.name === selectedSymbol ? "true" : undefined}
                    className="min-w-0 flex-1 text-left"
                  >
                    <div className="flex items-center gap-1 truncate font-semibold">
                      <span className="truncate">{s.displayName || s.name}</span>
                      {market && <MarketRiskBadge market={market} />}
                    </div>
                    <div className="truncate text-[10px] text-muted-foreground">
                      {s.name !== (s.displayName || s.name) ? `${s.name} · ` : ""}
                      {categoryLabel(s.category)}
                      {lev ? ` · up to ${lev}x` : ""}
                    </div>
                  </button>
                  {t ? (
                    <div className="text-right font-mono">
                      {t.bid === t.ask ? (
                        // Mid-only ticks (allMids) have no spread: one price, not two identical lines.
                        <div>{formatPrice(t.bid)}</div>
                      ) : (
                        <>
                          <div className="text-buy">{formatPrice(t.bid)}</div>
                          <div className="text-sell">{formatPrice(t.ask)}</div>
                        </>
                      )}
                    </div>
                  ) : (
                    <span className="text-muted-foreground">--</span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

const categoryLabel = (c: string | undefined): string => c || "Other";
