import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __clearAdapter, setAdapter } from "../../../adapter/registry.ts";
import type { OpenChartsAdapter } from "../../../adapter/types.ts";
import type { Symbol as OcSymbol } from "../../../services/schemas.ts";
import { nearMatches, useSymbolOpen, venueLabel } from "../useSymbolOpen.ts";

/**
 * What happens when a ticker is typed and Enter pressed.
 *
 * The behaviour under test is the one that was missing entirely: an input with no
 * key handler, so nothing was asked and nothing was said. The states below are the
 * outcomes that genuinely differ, and the important pair is `not_found` against
 * `failed` — a market-data service that is not running answers "no" to everything, and
 * reporting that as "this ticker does not exist" sends a trader to the wrong vendor.
 */

const record = (name: string, country?: string): OcSymbol => ({
  id: name.split(".")[0]!,
  name,
  ...(country ? { country } : {}),
  displayName: name,
  category: "Equity",
  contractSize: 1,
  tickSize: 0.01,
  tickValue: 0.01,
  marginPercent: 100,
  maxLeverage: 1,
  commission: 0,
  swapLong: 0,
  swapShort: 0,
  tradingHoursStart: null,
  tradingHoursEnd: null,
  isActive: true,
});

function useSource(
  resolveSymbol: ((s: string) => Promise<OcSymbol | null>) | undefined,
  searchSymbols?: (q: string) => Promise<OcSymbol[]>,
) {
  setAdapter({
    name: "test",
    marketData: {
      getSymbols: async () => [],
      getCandles: async () => [],
      subscribe: () => () => undefined,
      ...(resolveSymbol ? { resolveSymbol } : {}),
      ...(searchSymbols ? { searchSymbols } : {}),
    },
  } as unknown as OpenChartsAdapter);
}

beforeEach(() => __clearAdapter());
afterEach(() => {
  __clearAdapter();
  vi.restoreAllMocks();
});

/**
 * Calls the hook's `open` and lets React flush what it renders.
 *
 * `act` is not ceremony here: state set outside it never reaches `result.current`, so a
 * test written without it reads `idle` forever and looks like the hook does nothing —
 * which is the very bug this file exists to catch.
 */
async function press(result: { current: { open: (s: string) => Promise<void> } }, typed: string) {
  await act(async () => {
    await result.current.open(typed);
  });
}

describe("useSymbolOpen", () => {
  it("marks the press before anything is awaited, so a swallowed key is visible", async () => {
    // The whole point of the button: without this there is no way to tell "Enter did
    // nothing" from "the request is slow", which is exactly the report that started this.
    let release: () => void = () => undefined;
    useSource(
      undefined,
      () =>
        new Promise((resolve) => {
          release = () => resolve([record("GDX", "US")]);
        }),
    );
    const opened: string[] = [];
    const { result } = renderHook(() => useSymbolOpen((s) => void opened.push(s)));
    let pending: Promise<void> = Promise.resolve();
    act(() => {
      pending = result.current.open("gdx");
    });
    expect(result.current.state.kind).toBe("resolving");
    expect(opened).toEqual([]);
    release();
    await act(async () => {
      await pending;
    });
    expect(result.current.state).toMatchObject({ kind: "resolved", symbol: "GDX" });
  });

  it("selects the resolved record's own spelling, not what was typed", async () => {
    // `gdx.au` and `GDX.AU` are one instrument; selecting the typed case would put a
    // second name in the store and leave the chart subscribed to nothing.
    useSource(async () => record("GDX.AU"));
    const opened: string[] = [];
    const { result } = renderHook(() => useSymbolOpen((s) => void opened.push(s)));
    await press(result, "gdx.au");
    expect(opened).toEqual(["GDX.AU"]);
  });

  it("offers every venue when a code is priced twice, and charts only the pick", async () => {
    // The bug: `gdx` is GDX.US and GDX.AU, two ETFs at different prices. A single
    // answer charted whichever market the server defaulted to without saying so.
    useSource(undefined, async () => [record("GDX", "US"), record("GDX.AU", "AU")]);
    const opened: string[] = [];
    const { result } = renderHook(() => useSymbolOpen((s) => void opened.push(s)));

    await press(result, "gdx");

    if (result.current.state.kind !== "ambiguous") throw new Error("expected two venues");
    expect(result.current.state.matches.map((m) => venueLabel(m))).toEqual(["GDX.US", "GDX.AU"]);
    // Nothing is charted while the question is open: picking one for the user is the
    // failure this test exists for.
    expect(opened).toEqual([]);

    const us = result.current.state.matches[0]!;
    act(() => result.current.openMatch(us));
    expect(opened).toEqual(["GDX"]); // canonical name, not the display label
    expect(result.current.state).toMatchObject({ kind: "resolved", symbol: "GDX.US" });
  });

  it("also charts the ASX venue when that is the one chosen", async () => {
    useSource(undefined, async () => [record("GDX", "US"), record("GDX.AU", "AU")]);
    const opened: string[] = [];
    const { result } = renderHook(() => useSymbolOpen((s) => void opened.push(s)));
    await press(result, "gdx");

    if (result.current.state.kind !== "ambiguous") throw new Error("expected two venues");
    const au = result.current.state.matches.find((m) => m.name === "GDX.AU")!;
    act(() => result.current.openMatch(au));
    expect(opened).toEqual(["GDX.AU"]);
    expect(result.current.state).toMatchObject({ kind: "resolved", symbol: "GDX.AU" });
  });

  it("opens a lone venue directly, so a unique code still behaves like Enter", async () => {
    useSource(undefined, async () => [record("GDX", "US")]);
    const opened: string[] = [];
    const { result } = renderHook(() => useSymbolOpen((s) => void opened.push(s)));
    await press(result, "gdx");
    expect(opened).toEqual(["GDX"]);
    expect(result.current.state).toMatchObject({ kind: "resolved", symbol: "GDX" });
  });

  it("opens a curated proxy and says what it stands in for", async () => {
    // XAGUSD is priced nowhere: the server answers with the fund that tracks silver
    // and marks it `aliasFor`. The chart opens the fund and the label under the box
    // says so — a silent swap is the wrong-instrument failure one layer down.
    useSource(undefined, async () => [{ ...record("SLV", "US"), aliasFor: "XAGUSD" }]);
    const opened: string[] = [];
    const { result } = renderHook(() => useSymbolOpen((s) => void opened.push(s)));
    await press(result, "XAGUSD");
    expect(opened).toEqual(["SLV"]);
    expect(result.current.state).toMatchObject({ kind: "resolved", symbol: "SLV", note: "proxy for XAGUSD" });
  });

  it("labels the proxy on the single-symbol path too", async () => {
    // An adapter with a lookup but no search gets the same labelled answer.
    useSource(async () => ({ ...record("SLV", "US"), aliasFor: "XAGUSD" }));
    const opened: string[] = [];
    const { result } = renderHook(() => useSymbolOpen((s) => void opened.push(s)));
    await press(result, "XAGUSD");
    expect(opened).toEqual(["SLV"]);
    expect(result.current.state).toMatchObject({ kind: "resolved", symbol: "SLV", note: "proxy for XAGUSD" });
  });

  it("asks the multi-venue question before the single-symbol lookup", async () => {
    // The collapse was a single-symbol lookup: it names one market and cannot say
    // there are two. Search must be asked first when the adapter has both.
    const resolveSymbol = vi.fn(async () => record("COLLAPSED"));
    useSource(resolveSymbol, async () => [record("GDX", "US"), record("GDX.AU", "AU")]);
    const { result } = renderHook(() => useSymbolOpen(() => undefined));
    await press(result, "gdx");
    expect(resolveSymbol).not.toHaveBeenCalled();
    expect(result.current.state.kind).toBe("ambiguous");
  });

  it("reports not_found only when no venue prices the code", async () => {
    useSource(undefined, async () => []);
    const opened: string[] = [];
    const { result } = renderHook(() => useSymbolOpen((s) => void opened.push(s)));
    await press(result, "NOPE");
    expect(result.current.state).toMatchObject({ kind: "not_found", symbol: "NOPE" });
    expect(opened).toEqual([]);
  });

  it("reports failed — never not_found — when the search could not be asked", async () => {
    useSource(undefined, async () => {
      throw new Error("ECONNREFUSED 127.0.0.1:4173");
    });
    const { result } = renderHook(() => useSymbolOpen(() => undefined));
    await press(result, "GDX");
    expect(result.current.state.kind).toBe("failed");
    if (result.current.state.kind === "failed") {
      expect(result.current.state.reason).toMatch(/ECONNREFUSED/);
    }
  });

  it("reports not_found when the source answers null", async () => {
    useSource(async () => null);
    const opened: string[] = [];
    const { result } = renderHook(() => useSymbolOpen((s) => void opened.push(s)));
    await press(result, "NOPE");
    expect(result.current.state).toMatchObject({ kind: "not_found", symbol: "NOPE" });
    // Nothing is charted on a refusal: keeping the old chart and saying "not found" is
    // coherent, whereas switching to an empty panel is not.
    expect(opened).toEqual([]);
  });

  it("reports failed — never not_found — when the question could not be asked", async () => {
    useSource(async () => {
      throw new Error("ECONNREFUSED 127.0.0.1:4173");
    });
    const { result } = renderHook(() => useSymbolOpen(() => undefined));
    await press(result, "GDX");
    expect(result.current.state.kind).toBe("failed");
    if (result.current.state.kind === "failed") {
      expect(result.current.state.reason).toMatch(/ECONNREFUSED/);
    }
  });

  it("opens anyway when the adapter cannot check, and says so", async () => {
    // A fixed-universe adapter has no lookup. Inventing a failure there would block the
    // demo outright, so the chart is switched and the answer is labelled unverified.
    useSource(undefined);
    const opened: string[] = [];
    const { result } = renderHook(() => useSymbolOpen((s) => void opened.push(s)));
    await press(result, "AAPL");
    expect(opened).toEqual(["AAPL"]);
    expect(result.current.state).toMatchObject({ kind: "resolved", note: "not verified" });
  });

  it("does nothing on an empty box — no request, no state change", async () => {
    const resolveSymbol = vi.fn(async () => null);
    useSource(resolveSymbol);
    const opened: string[] = [];
    const { result } = renderHook(() => useSymbolOpen((s) => void opened.push(s)));
    await press(result, "   ");
    expect(resolveSymbol).not.toHaveBeenCalled();
    expect(opened).toEqual([]);
    expect(result.current.state.kind).toBe("idle");
  });

  it("the last press wins: a slow answer must not overwrite a newer one", async () => {
    // Typing fast then pressing Enter twice is ordinary behaviour. Without this, the
    // first reply lands second and the panel reports the wrong symbol as opened.
    const delays: Record<string, number> = { FIRST: 40, SECOND: 0 };
    useSource(async (s) => {
      await new Promise((r) => setTimeout(r, delays[s] ?? 0));
      return record(s);
    });
    const opened: string[] = [];
    const { result } = renderHook(() => useSymbolOpen((s) => void opened.push(s)));
    await act(async () => {
      const slow = result.current.open("FIRST");
      const fast = result.current.open("SECOND");
      await Promise.all([slow, fast]);
    });
    expect(opened[opened.length - 1]).toBe("SECOND");
    expect(result.current.state).toMatchObject({ kind: "resolved", symbol: "SECOND" });
  });

  it("clear() drops the message and invalidates an answer in flight", async () => {
    useSource(async () => record("GDX"));
    const opened: string[] = [];
    const { result } = renderHook(() => useSymbolOpen((s) => void opened.push(s)));
    let pending: Promise<void> = Promise.resolve();
    act(() => {
      pending = result.current.open("GDX");
      result.current.clear();
    });
    await act(async () => {
      await pending;
    });
    expect(result.current.state.kind).toBe("idle");
    expect(opened).toEqual([]);
  });

  it("busy tracks the request in flight", async () => {
    useSource(async () => {
      await new Promise((r) => setTimeout(r, 10));
      return record("GDX");
    });
    const { result } = renderHook(() => useSymbolOpen(() => undefined));
    let pending: Promise<void> = Promise.resolve();
    act(() => {
      pending = result.current.open("GDX");
    });
    expect(result.current.busy).toBe(true);
    await act(async () => {
      await pending;
    });
    expect(result.current.busy).toBe(false);
  });
});

describe("venueLabel", () => {
  it("qualifies a bare default-market record and leaves a suffixed one alone", () => {
    expect(venueLabel(record("GDX", "US"))).toBe("GDX.US");
    expect(venueLabel(record("GDX.AU", "AU"))).toBe("GDX.AU");
    expect(venueLabel(record("AAPL"))).toBe("AAPL");
  });
});

describe("nearMatches", () => {
  const names = ["GDX", "GDX.AU", "GDAXI", "MSFT", "AAPL"];

  it("offers the codes that explain what was typed, shortest first", () => {
    // All three begin with `GD`, so all are offered; the shorter ticker leads because a
    // market suffix does not count as extra distance: `GDX`, then `GDX.AU`, then `GDAXI`.
    expect(nearMatches("GD", names)).toEqual(["GDX", "GDX.AU", "GDAXI"]);
  });

  it("stops at two shared characters, where a prefix would match half the watchlist", () => {
    // `GDA` is three deep. GDAXI agrees on all of it; GDX and GDX.AU only agree on `GD`,
    // which is not evidence of anything — so they are correctly refused here rather than
    // filling the hint row with codes that diverge before the typed text ends.
    expect(nearMatches("GDA", names)).toEqual(["GDAXI"]);
  });

  it("prefers a shorter real ticker over one that keeps going", () => {
    // The case that matters at the desk: someone who typed `GDX` and got refused wants
    // the ASX listing offered, not five unrelated codes.
    expect(nearMatches("GDX", names)).toEqual(["GDX.AU"]);
    expect(nearMatches("GDXA", ["GDX", "GDX.AU", "GDAXI"])).toEqual(["GDX", "GDX.AU"]);
  });

  it("offers what shares the start when neither contains the other", () => {
    // `AAPX` is a mistyped tail: three characters still line up, which is the weakest
    // hint worth showing. Two is not — that would let `ABXY` offer AAPL.
    expect(nearMatches("AAPX", ["AAPL", "MSFT", "GDX"])).toEqual(["AAPL"]);
    expect(nearMatches("ABXY", ["AAPL", "MSFT", "GDX"])).toEqual([]);
  });

  it("never lists the exact match — that is not a near miss", () => {
    expect(nearMatches("GDX", names)).not.toContain("GDX");
    // and does offer the suffixed sibling, which is the ASX version of the same code
    expect(nearMatches("GDX", names)).toContain("GDX.AU");
  });

  it("answers nothing for input too short to mean anything", () => {
    expect(nearMatches("", names)).toEqual([]);
    // Two characters would match half a watchlist; a wall of unrelated codes is worse
    // than no hint at all.
    expect(nearMatches("G", names)).toEqual([]);
  });

  it("caps the list", () => {
    const wide = Array.from({ length: 50 }, (_, i) => `SYM${i}`);
    expect(nearMatches("SYM", wide, 4)).toHaveLength(4);
  });
});
