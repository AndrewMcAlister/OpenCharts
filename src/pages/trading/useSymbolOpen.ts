import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../services/api.ts";
import type { Symbol } from "../../services/schemas.ts";

/**
 * Opening a typed ticker, with the answer shown on the button.
 *
 * Every symbol box in the app used to be a filter over whatever `getSymbols` had
 * already returned, and choosing was only possible by clicking a matched row. Type
 * something not in that list — `GDX`, before it was resolved against the market-data
 * service — and Enter reached an input with no handler at all: no request, no toast,
 * no state change. Perfect silence reads as "the key did nothing", which is exactly
 * what it looked like.
 *
 * So this asks a question and waits for its answer before switching the chart. The
 * states exist because the outcomes genuinely differ:
 *
 *   - `resolved`  — one instrument exists, the chart is on it;
 *   - `ambiguous` — more than one venue prices the code, so nothing is charted until
 *                   the user says which one. `GDX` is a US ETF and an ASX one at a
 *                   different price; opening either by default silently charts an
 *                   instrument nobody chose;
 *   - `not_found` — nothing by that name anywhere, with what was close instead;
 *   - `failed`    — could not ask (service down, no adapter). Not evidence of absence.
 *
 * The last two are the reason for the split. A market-data service that is not
 * running answers "no" to everything, and telling a trader their symbol does not
 * exist because a port was closed sends them to the wrong vendor's website.
 */

/** How long the press highlight holds. Long enough to see, short enough not to linger. */
const FLASH_MS = 450;

export type SymbolOpenState =
  | { kind: "idle" }
  | /** Keypress or click landed. Set synchronously, so a swallowed key is visible. */
    { kind: "pressed" }
  | /** Asking whether the instrument exists. */
    { kind: "resolving"; symbol: string }
  | /** Charted. Holds the name actually opened, which may differ from what was typed. */
    { kind: "resolved"; symbol: string; note?: string }
  | /** Priced on more than one venue. Nothing is charted until `openMatch` is called. */
    { kind: "ambiguous"; symbol: string; matches: Symbol[] }
  | /** Asked properly and there is no such instrument. `candidates` are near misses. */
    { kind: "not_found"; symbol: string; candidates: string[]; hint?: string }
  | /** Could not find out. Says so rather than pretending the ticker is bad. */
    { kind: "failed"; symbol: string; reason: string };

export interface UseSymbolOpen {
  state: SymbolOpenState;
  /** True while a question is in flight — the button shows a spinner, not a flash. */
  busy: boolean;
  /**
   * Open `typed`. Safe to call on every Enter and every click; an empty box or a
   * second press of the same symbol while resolving does nothing.
   */
  open: (typed: string) => Promise<void>;
  /** Chart one of the venues offered by an `ambiguous` answer. */
  openMatch: (match: Symbol) => void;
  /** Drop any message, for when the user starts typing again. */
  clear: () => void;
}

export function useSymbolOpen(onSymbolChange: (symbol: string) => void): UseSymbolOpen {
  const [state, setState] = useState<SymbolOpenState>({ kind: "idle" });
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The latest press wins: typing fast then pressing Enter twice must not let an
  // older answer overwrite a newer one.
  const seq = useRef(0);

  const clearTimers = useCallback(() => {
    if (flashTimer.current !== null) {
      clearTimeout(flashTimer.current);
      flashTimer.current = null;
    }
  }, []);

  useEffect(() => clearTimers, [clearTimers]);

  const clear = useCallback(() => {
    seq.current += 1;
    clearTimers();
    setState({ kind: "idle" });
  }, [clearTimers]);

  /**
   * Chart one of the venues an `ambiguous` answer offered. The record's `name` is
   * the identity to open — the server spells it canonically (`GDX`, `GDX.AU`) — while
   * the line under the box uses the market-qualified label, because a bare `GDX` next
   * to `GDX.AU` would otherwise read like the same instrument twice.
   */
  const openMatch = useCallback(
    (match: Symbol) => {
      const name = match.name;
      if (!name) return;
      // A search still in flight must not report a different answer after this choice.
      seq.current += 1;
      clearTimers();
      onSymbolChange(name);
      setState({ kind: "resolved", symbol: venueLabel(match), note: proxyNote(match) });
    },
    [clearTimers, onSymbolChange],
  );

  const open = useCallback(
    async (typed: string) => {
      const symbol = typed.trim().toUpperCase();
      if (!symbol) return;

      const mine = ++seq.current;
      clearTimers();
      // Synchronous, and before anything is awaited: this is the part that proves
      // the keypress reached a handler at all.
      setState({ kind: "pressed" });
      flashTimer.current = setTimeout(() => {
        flashTimer.current = null;
      }, FLASH_MS);

      // Read through `api` rather than destructuring it: callers mock that module, and a
      // captured reference would keep the real implementation for the life of the mount.
      const search = api.searchSymbols;
      const resolve = api.resolveSymbol;
      if (!search && !resolve) {
        // No way to ask. Chart it anyway — a fixed-universe adapter has already said
        // what it has, and inventing a failure here would block the demo entirely.
        onSymbolChange(symbol);
        if (mine === seq.current) setState({ kind: "resolved", symbol, note: "not verified" });
        return;
      }

      setState({ kind: "resolving", symbol });

      // The multi-venue question comes first. A single-symbol lookup names one market,
      // and `GDX` exists in two; asking it first is what used to collapse the answer.
      let found: Symbol[] | false;
      try {
        found = search ? await search(symbol) : false;
      } catch (error) {
        if (mine !== seq.current) return;
        // The question could not be asked. Deliberately not `not_found`.
        setState({
          kind: "failed",
          symbol,
          reason: error instanceof Error ? error.message : "the market-data service did not answer",
        });
        return;
      }

      if (mine !== seq.current) return;

      if (found === false) {
        // No search in this adapter: fall back to the single-symbol lookup. `false`
        // from that one is still not a refusal; opening unverified lets the chart judge.
        if (!resolve) {
          onSymbolChange(symbol);
          setState({ kind: "resolved", symbol, note: "not verified" });
          return;
        }

        let resolved: Symbol | null | false;
        try {
          resolved = await resolve(symbol);
        } catch (error) {
          if (mine !== seq.current) return;
          setState({
            kind: "failed",
            symbol,
            reason: error instanceof Error ? error.message : "the market-data service did not answer",
          });
          return;
        }

        if (mine !== seq.current) return;

        if (resolved === false) {
          // An adapter that cannot check is not a refusal: open it and let the chart be
          // the judge, rather than reporting something unproven as missing.
          onSymbolChange(symbol);
          setState({ kind: "resolved", symbol, note: "not verified" });
          return;
        }

        if (resolved === null) {
          // The source was asked and said no. Switching the chart to a code it does not
          // recognise would replace a working chart with an empty one on evidence that
          // this one is worse than keeping the old — so nothing is opened here.
          setState({ kind: "not_found", symbol, candidates: [] });
          return;
        }

        // The record's own name wins: `gdx.au` resolves to `GDX.AU`, and selecting the
        // typed spelling would leave a second, differently-cased instrument in the store.
        const name = resolved.name || symbol;
        onSymbolChange(name);
        setState({ kind: "resolved", symbol: name, note: proxyNote(resolved) });
        return;
      }

      if (found.length === 0) {
        setState({ kind: "not_found", symbol, candidates: [] });
        return;
      }

      if (found.length === 1) {
        // One venue is not a choice. Open its canonical spelling directly, so a typed
        // `gdx` with only one listing still behaves like a single-symbol lookup.
        const only = found[0]!;
        const name = only.name || symbol;
        onSymbolChange(name);
        setState({ kind: "resolved", symbol: name, note: proxyNote(only) });
        return;
      }

      // Two listings, two instruments, two prices. Show both and wait for a pick.
      setState({ kind: "ambiguous", symbol, matches: found });
    },
    [clearTimers, onSymbolChange],
  );

  return { state, busy: state.kind === "resolving", open, openMatch, clear };
}

/**
 * The line under the box when the record is a curated proxy — a spot code the
 * data service cannot price at all (XAGUSD), answered with the listed fund that
 * stands in for it (SLV). The substitution is the whole point of the label:
 * charting SLV for a typed XAGUSD without saying so would be the
 * silent-wrong-instrument failure this hook exists to prevent, one layer down.
 */
function proxyNote(symbol: Pick<Symbol, "aliasFor">): string | undefined {
  return symbol.aliasFor ? `proxy for ${symbol.aliasFor}` : undefined;
}

/**
 * A record's market-qualified label for a list of venues: `GDX` in the US and
 * `GDX.AU` on the ASX become `GDX.US` and `GDX.AU`, so the two rows are visibly
 * different instruments. The record's `name` remains the identity to open; this is
 * only what the user reads.
 */
export function venueLabel(symbol: Pick<Symbol, "name" | "country">): string {
  const name = symbol.name || "";
  const country = (symbol.country || "").trim().toUpperCase();
  if (!country) return name;
  return name.toUpperCase().endsWith(`.${country}`) ? name : `${name}.${country}`;
}

/**
 * Near misses for a code that does not exist, from the list already in memory.
 *
 * "NO SYMBOL MATCHED" is true and useless. `NOVO` next to `NOPE` is usually the
 * answer, and it costs nothing: this runs on the rows the panel already holds.
 *
 * The tiers, strongest first:
 *  1. what was typed begins with it — `GDX` for `GDX.AU`, a shorter real ticker;
 *  2. it begins with what was typed — `GDAXI` for `GDAX`, a mistyped tail. Two characters
 *     of agreement are enough here because the whole of what was typed still matches;
 *  3. they share at least three characters from the start, which catches a wrong ending
 *     (`AAPL` for `AAPX`) without admitting anything unrelated. Two is not enough: at
 *     that length a prefix covers half a watchlist, and a wall of unrelated codes is
 *     worse than no hint. A single character never matches at all.
 *
 * Inside a tier the code closest in length leads, counting the ticker but not its market
 * suffix: `GD` offers `GDX`, then `GDX.AU`, then `GDAXI` — the order a trader reads them.
 */
export function nearMatches(needle: string, names: Iterable<string>, limit = 4): string[] {
  const want = needle.trim().toUpperCase();
  if (want.length < 2) return [];
  const scored: Array<{ name: string; score: number }> = [];
  for (const name of names) {
    const have = name.toUpperCase();
    if (have === want) continue; // an exact match is not a near miss — that is the lookup's job
    let tier: number;
    if (want.startsWith(have)) tier = 0;
    else if (have.startsWith(want)) tier = 1;
    else if (commonPrefixLength(want, have) >= 3) tier = 2;
    else continue;
    // Ordered by tier, then by how far the candidate runs past what was typed — ignoring
    // a market suffix, so `GDX.AU` counts as three characters, not six. Total length is
    // the wrong ruler here: it would rank `GDAXI` ahead of the ASX listing of the code
    // actually typed. A locale collation cannot be the tiebreak either — ICU reads "A"
    // as coming before nothing at all, which puts GDAXI ahead of GDX.
    scored.push({ name, score: tier * 100 + stemLength(name) });
  }
  return scored
    .sort((a, b) => a.score - b.score || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, limit)
    .map((s) => s.name);
}

/** The code without its market suffix: `GDX.AU` -> `GDX`, but `BRK.B` stays whole. */
function stemLength(name: string): number {
  const dot = name.lastIndexOf(".");
  const suffix = name.slice(dot + 1);
  return dot > 0 && /^[A-Z]{1,3}$/.test(suffix) ? dot : name.length;
}

function commonPrefixLength(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i += 1;
  return i;
}
