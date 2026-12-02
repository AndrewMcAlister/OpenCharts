import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __clearAdapter, setAdapter } from "../../adapter/registry.ts";
import type { OpenChartsAdapter } from "../../adapter/types.ts";
import { HlWatchlist } from "../ui/HlWatchlist.tsx";
import {
  categoryOf,
  countByFilter,
  filterWatchlist,
  nextTabIndex,
  windowRange,
  type WatchlistItem,
} from "../ui/watchlistModel.ts";
import type { HlMarket } from "../types.ts";

const items: WatchlistItem[] = [
  { name: "BTC", displayName: "BTC", category: "Crypto" },
  { name: "ETH", displayName: "ETH", category: "Crypto" },
  { name: "xyz:TSLA", displayName: "Tesla", category: "Stocks" },
  { name: "xyz:EUR", displayName: "EUR/USD", category: "Forex" },
  { name: "xyz:GOLD", displayName: "Gold", category: "Commodities" },
  { name: "xyz:SPX", displayName: "S&P 500", category: "Indices" },
  { name: "xyz:WEIRD", displayName: "Weird", category: "Whatever" },
  { name: "OLD", displayName: "Delisted", category: "Crypto", isActive: false },
];

describe("watchlist model", () => {
  const none = new Set<string>();

  it("maps unknown categories to Other", () => {
    expect(categoryOf({ name: "x", category: "Whatever" })).toBe("Other");
    expect(categoryOf({ name: "x" })).toBe("Other");
    expect(categoryOf({ name: "x", category: "Stocks" })).toBe("Stocks");
  });

  it("filters by category and hides inactive markets", () => {
    expect(filterWatchlist(items, { query: "", filter: "Crypto", favorites: none }).map((s) => s.name)).toEqual(["BTC", "ETH"]);
    expect(filterWatchlist(items, { query: "", filter: "Other", favorites: none }).map((s) => s.name)).toEqual(["xyz:WEIRD"]);
    expect(filterWatchlist(items, { query: "", filter: "all", favorites: none })).toHaveLength(7);
  });

  it("searches name and display name, case-insensitively", () => {
    expect(filterWatchlist(items, { query: "tesla", filter: "all", favorites: none }).map((s) => s.name)).toEqual(["xyz:TSLA"]);
    expect(filterWatchlist(items, { query: "TSLA", filter: "all", favorites: none }).map((s) => s.name)).toEqual(["xyz:TSLA"]);
    expect(filterWatchlist(items, { query: "s&p", filter: "Indices", favorites: none })).toHaveLength(1);
    expect(filterWatchlist(items, { query: "s&p", filter: "Crypto", favorites: none })).toHaveLength(0);
  });

  it("pins favourites first and supports a favourites-only tab", () => {
    const fav = new Set(["xyz:GOLD"]);
    expect(filterWatchlist(items, { query: "", filter: "all", favorites: fav })[0]?.name).toBe("xyz:GOLD");
    expect(filterWatchlist(items, { query: "", filter: "favorites", favorites: fav }).map((s) => s.name)).toEqual(["xyz:GOLD"]);
  });

  it("counts per tab", () => {
    const c = countByFilter(items, new Set(["BTC"]));
    expect(c).toMatchObject({ all: 7, favorites: 1, Crypto: 2, Stocks: 1, Forex: 1, Commodities: 1, Indices: 1, Other: 1 });
  });

  it("windows a long list to the visible rows plus overscan", () => {
    expect(windowRange({ scrollTop: 0, viewportHeight: 460, rowHeight: 46, count: 349, overscan: 5 })).toEqual({ start: 0, end: 15 });
    expect(windowRange({ scrollTop: 4600, viewportHeight: 460, rowHeight: 46, count: 349, overscan: 5 })).toEqual({ start: 95, end: 115 });
    expect(windowRange({ scrollTop: 99999, viewportHeight: 460, rowHeight: 46, count: 349 }).end).toBe(349);
    expect(windowRange({ scrollTop: 0, viewportHeight: 460, rowHeight: 46, count: 0 })).toEqual({ start: 0, end: 0 });
  });

  it("navigates tabs with arrow keys, wrapping", () => {
    expect(nextTabIndex("ArrowRight", 7, 8)).toBe(0);
    expect(nextTabIndex("ArrowLeft", 0, 8)).toBe(7);
    expect(nextTabIndex("Home", 3, 8)).toBe(0);
    expect(nextTabIndex("End", 3, 8)).toBe(7);
    expect(nextTabIndex("a", 3, 8)).toBeNull();
  });
});

const many = Array.from({ length: 349 }, (_, i) => ({
  name: i < 5 ? ["BTC", "ETH", "SOL", "xyz:TSLA", "xyz:EUR"][i]! : `COIN${String(i).padStart(3, "0")}`,
  displayName: i === 3 ? "Tesla" : null,
  category: i === 3 ? "Stocks" : i === 4 ? "Forex" : "Crypto",
}));

const tsla: HlMarket = {
  symbol: "xyz:TSLA",
  coin: "xyz:TSLA",
  dex: "xyz",
  dexIndex: 1,
  indexInMeta: 0,
  assetId: 110000,
  szDecimals: 2,
  maxLeverage: 10,
  onlyIsolated: true,
  category: "Stocks",
  displayName: "Tesla",
};

function renderList(onSelect: (s: string) => void = () => undefined) {
  return render(
    <HlWatchlist symbols={many} ticks={{}} selectedSymbol="BTC" onSelect={onSelect} />,
  );
}

beforeEach(() => {
  window.localStorage.clear();
  setAdapter({
    name: "hyperliquid",
    marketData: {
      registry: { load: () => Promise.resolve(), markets: () => [tsla], bySymbol: (s: string) => (s === tsla.symbol ? tsla : undefined) },
    },
  } as unknown as OpenChartsAdapter);
});
afterEach(() => __clearAdapter());

describe("HlWatchlist", () => {
  it("does not render all 349 rows", () => {
    renderList();
    const rendered = screen.getAllByRole("listitem").length;
    expect(rendered).toBeGreaterThan(5);
    expect(rendered).toBeLessThan(60);
    expect(screen.getByRole("list", { name: "Markets" })).toHaveStyle({ height: `${349 * 46}px` });
  });

  it("filters by category tab and shows counts", async () => {
    renderList();
    expect(screen.getByRole("tab", { name: /^All\s*349$/ })).toHaveAttribute("aria-selected", "true");
    await userEvent.click(screen.getByRole("tab", { name: /^Stocks/ }));
    const rows = screen.getAllByRole("listitem");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("Tesla");
  });

  it("searches", async () => {
    renderList();
    await userEvent.type(screen.getByRole("searchbox", { name: /search markets/i }), "tesla");
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    await userEvent.clear(screen.getByRole("searchbox"));
    await userEvent.type(screen.getByRole("searchbox"), "zzzz");
    expect(screen.getByTestId("watchlist-empty")).toBeInTheDocument();
  });

  it("shows the leverage cap and a HIP-3 badge for third-party markets only", async () => {
    renderList();
    await userEvent.click(screen.getByRole("tab", { name: /^Stocks/ }));
    const row = screen.getByRole("listitem");
    expect(row).toHaveTextContent("up to 10x");
    expect(within(row).getByText("HIP-3")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: /^Forex/ }));
    expect(within(screen.getByRole("listitem")).queryByText("HIP-3")).toBeNull();
  });

  it("is keyboard accessible: arrow keys move between tabs, Enter selects a market", async () => {
    const picked: string[] = [];
    renderList((s: string) => void picked.push(s));
    screen.getByRole("tab", { name: /^All/ }).focus();
    await userEvent.keyboard("{ArrowRight}{ArrowRight}");
    expect(screen.getByRole("tab", { name: /^Crypto/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: /^Crypto/ })).toHaveFocus();
    await userEvent.tab(); // first row's favourite star
    await userEvent.tab(); // first row's market button
    await userEvent.keyboard("{Enter}");
    expect(picked.length).toBe(1);
  });

  it("persists favourites on the device and pins them under Favorites", async () => {
    const { unmount } = renderList();
    await userEvent.click(screen.getAllByRole("button", { name: /add .* to favorites/i })[1]!);
    expect(JSON.parse(window.localStorage.getItem("watchlist_favorites") ?? "[]")).toHaveLength(1);
    unmount();
    renderList();
    await userEvent.click(screen.getByRole("tab", { name: /^Favorites/ }));
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
  });
});

/**
 * Typing a ticker that is not one of Hyperliquid's markets.
 *
 * The universe here is `xyz:TSLA` and nothing else, which is enough to be the real
 * shape of the bug: `GDX` matches no row, Enter reached an input with no handler, and
 * the app said nothing at all. What these assert is which of three answers the panel
 * gives — a perp it has, something the market-data service prices instead, or nothing —
 * and that "I could not ask" never arrives dressed up as "does not exist".
 */
describe("HlWatchlist opening a typed ticker", () => {
  /** Records what the panel asked the bridge, and answers with `bridgeAnswer`. */
  let resolveCalls: string[];
  let bridgeAnswer: unknown;
  let bridgeFails: boolean;

  /** A registry over `markets`, optionally incomplete the way a failed dex load is. */
  function useRegistry(markets: HlMarket[], partial = false) {
    setAdapter({
      name: "hyperliquid",
      marketData: {
        registry: {
          load: () => Promise.resolve(),
          markets: () => markets,
          bySymbol: (s: string) => markets.find((m) => m.symbol === s),
          // Absent here means `isPartial()` throws inside the panel, which is caught
          // and reported as "no answer" — so a fake that omitted it would report every
          // miss as unproven and never let the absence case be tested at all.
          isPartial: () => partial,
        },
      },
    } as unknown as OpenChartsAdapter);
  }

  beforeEach(() => {
    resolveCalls = [];
    bridgeAnswer = null;
    bridgeFails = false;
    // The default registry for this file: the perp list with every market present and
    // complete, which is what a healthy load looks like.
    useRegistry([tsla]);
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const url = String(input);
      // The code the app actually asked for, decoded: this is what the assertions read
      // back, so keep it as one definite value rather than an index that may be absent.
      const asked = decodeURIComponent(url.split("symbols=")[1] ?? "");
      resolveCalls.push(asked);
      if (bridgeFails) return { ok: false, status: 503, json: async () => ({}) } as unknown as Response;
      return {
        ok: true,
        status: 200,
        json: async () => ({ symbols: { [asked]: bridgeAnswer } }),
      } as unknown as Response;
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("opens a perp it already has without asking anywhere else", async () => {
    // This suite's registry knows one market, which is enough to be the real shape of
    // the case: the answer is in memory and nothing should be spent asking for it.
    useRegistry([tsla]);
    const picked: string[] = [];
    renderList((s) => void picked.push(s));
    await userEvent.type(screen.getByRole("searchbox", { name: /search markets/i }), "xyz:tsla");
    await userEvent.keyboard("{Enter}");
    // The record is awaited before selecting, so the answer has to be flushed.
    expect(await screen.findByTestId("symbol-open")).toHaveAttribute("data-state", "resolved");
    expect(picked).toEqual(["xyz:TSLA"]);
    // A hit in the universe must not spend a request, or every keystroke-Enter on a
    // known coin would query the bridge for something already in memory.
    expect(resolveCalls).toEqual([]);
  });

  it("asks the market-data service about a code that is not a perp", async () => {
    const picked: string[] = [];
    bridgeAnswer = { name: "GDX", displayName: "VanEck Gold Miners ETF", category: "US ETFs" };
    renderList((s) => void picked.push(s));
    await userEvent.type(screen.getByRole("searchbox", { name: /search markets/i }), "gdx");
    await userEvent.keyboard("{Enter}");
    expect(resolveCalls).toEqual(["GDX"]);
    // Opened, and labelled for what it is: a chart that quietly switched feeds without
    // saying so would leave a trader sizing a perp position against an ETF's price.
    expect(picked).toEqual(["GDX"]);
    expect(screen.getByTestId("symbol-open")).toHaveAttribute("data-state", "resolved");
  });

  it("says no Hyperliquid market by that name, and offers what is close", async () => {
    bridgeAnswer = null;
    renderList();
    await userEvent.type(screen.getByRole("searchbox", { name: /search markets/i }), "xyz:TSL");
    await userEvent.keyboard("{Enter}");
    const status = screen.getByTestId("hl-open-status");
    expect(status).toHaveTextContent(/no hyperliquid market named/i);
    // `xyz:TSLA` is one character away, which is the answer rather than a dead end.
    expect(within(status).getByRole("button", { name: "xyz:TSLA" })).toBeInTheDocument();
  });

  it("does not claim absence while the market list is incomplete", async () => {
    // A builder dex failed to load, so `bySymbol` cannot see its coins. Reporting
    // "does not exist" here sends the trader away from a market that does exist.
    useRegistry([tsla], true);
    bridgeAnswer = null;
    renderList();
    await userEvent.type(screen.getByRole("searchbox", { name: /search markets/i }), "xyz:EUR");
    await userEvent.keyboard("{Enter}");
    const status = screen.getByTestId("hl-open-status");
    expect(status).toHaveTextContent(/incomplete/i);
    expect(status.textContent).not.toMatch(/does not exist/);
  });

  it("reports a bridge that refused as no answer, not a bad ticker", async () => {
    bridgeFails = true;
    renderList();
    await userEvent.type(screen.getByRole("searchbox", { name: /search markets/i }), "GDX");
    await userEvent.keyboard("{Enter}");
    expect(screen.getByTestId("hl-open-status")).toHaveTextContent(/503/);
  });

  it("opens nothing when Enter is pressed on an empty box", async () => {
    const picked: string[] = [];
    renderList((s) => void picked.push(s));
    await userEvent.keyboard("{Enter}");
    expect(picked).toEqual([]);
    expect(resolveCalls).toEqual([]);
  });

  it("the Open button asks the same question as Enter", async () => {
    const picked: string[] = [];
    bridgeAnswer = { name: "US10Y", displayName: "US 10Y Yield", category: "US Rates" };
    renderList((s) => void picked.push(s));
    const box = screen.getByRole("searchbox", { name: /search markets/i });
    await userEvent.type(box, "us10y");
    await userEvent.click(screen.getByTestId("symbol-open"));
    expect(resolveCalls).toEqual(["US10Y"]);
    expect(picked).toEqual(["US10Y"]);
  });

  it("disables the button until something is typed", () => {
    renderList();
    expect(screen.getByTestId("symbol-open")).toBeDisabled();
  });
});
