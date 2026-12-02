import { useEffect, useRef } from "react";
import { ArrowRight, Loader2 } from "lucide-react";
import { cn } from "../../lib/utils.ts";
import type { Symbol } from "../../services/schemas.ts";
import { venueLabel, type SymbolOpenState } from "./useSymbolOpen.ts";

/**
 * The button beside a symbol box, and the line that says what happened.
 *
 * It exists because pressing Enter used to produce nothing at all — not an error,
 * just an input with no handler — and "nothing" is indistinguishable from "I never
 * pressed it". Two things follow from that, and both are deliberate:
 *
 *  - the button reacts synchronously on press, before any request; and
 *  - it then reports the outcome rather than only the keypress. A light that blinks
 *    while the wrong chart stays on screen would be worse than no light, because it
 *    claims a success nobody checked.
 *
 * `markets` renders US/AU choices when they exist: `GDX` and `GDX.AU` are different
 * ETFs at different prices, so guessing which one a bare code means is not something
 * to leave to a default the user cannot see.
 */

export interface SymbolOpenButtonProps {
  state: SymbolOpenState;
  /** Disabled with nothing typed — there is no question to ask. */
  disabled?: boolean;
  onPress: () => void;
  className?: string;
}

export function SymbolOpenButton({ state, disabled, onPress, className }: SymbolOpenButtonProps) {
  const ref = useRef<HTMLButtonElement>(null);
  const pressed = state.kind === "pressed";

  // The flash is one-shot, and CSS will not replay a class that was never removed —
  // so pressing twice in a row would light once. `press` counts presses instead of
  // watching the boolean, and the animation is applied imperatively at the moment of
  // the press rather than through an effect, which is what lets a second press restart
  // it. The parent's own key on this element is the alternative; this keeps it local.
  const press = useRef(0);
  useEffect(() => {
    if (!pressed) return;
    press.current += 1;
    const el = ref.current;
    if (!el) return;
    const token = press.current;
    el.classList.remove("symbol-open-flash");
    // Reading a layout property is what makes the removal take before the re-add.
    void el.offsetWidth;
    el.classList.add("symbol-open-flash");
    return () => {
      // Cleared on unmount only; the animation removes itself visually after 450ms.
      if (token === press.current) el.classList.remove("symbol-open-flash");
    };
  }, [pressed]);

  const label =
    state.kind === "resolving"
      ? "Checking"
      : state.kind === "resolved"
        ? "Opened"
        : state.kind === "ambiguous"
          ? "Choose"
          : state.kind === "not_found"
            ? "Not found"
            : state.kind === "failed"
              ? "No answer"
              : "Open";

  return (
    <button
      ref={ref}
      type="button"
      data-testid="symbol-open"
      data-state={state.kind}
      onClick={onPress}
      disabled={disabled}
      title={
        disabled
          ? "Type a ticker first"
          : state.kind === "ambiguous"
            ? "Choose a market below"
            : `Open ${label === "Open" ? "" : label.toLowerCase()} — Enter`
      }
      aria-label="Open symbol"
      className={cn(
        "flex shrink-0 items-center gap-1 rounded px-2 py-1 text-[11px] font-medium transition-colors",
        "disabled:cursor-not-allowed disabled:opacity-40",
        state.kind === "resolved" && "bg-emerald-600/25 text-emerald-300",
        state.kind === "ambiguous" && "bg-amber-600/25 text-amber-300",
        state.kind === "not_found" && "bg-amber-600/25 text-amber-300",
        state.kind === "failed" && "bg-red-600/25 text-red-300",
        (state.kind === "idle" || state.kind === "pressed") && "bg-secondary text-foreground hover:bg-primary/20",
        pressed && "ring-1 ring-primary",
        className,
      )}
    >
      {state.kind === "resolving" ? <Loader2 className="h-3 w-3 animate-spin" /> : <ArrowRight className="h-3 w-3" />}
      <span>{label}</span>
    </button>
  );
}

export interface SymbolOpenStatusProps {
  state: SymbolOpenState;
  /** Nearest codes, for a `not_found` with nothing else to offer. */
  candidates?: string[];
  /** US/AU choices — pass only where market suffixes mean something. */
  onPickMarket?: (suffix: string) => void;
  onPickCandidate?: (symbol: string) => void;
  /** Venue choices for an `ambiguous` answer. Without it they are shown, not clickable. */
  onPickMatch?: (symbol: Symbol) => void;
}

/**
 * One line under the input explaining a result. Inline rather than a toast: the
 * failure is about the text still sitting in the box, and a toast expires while it
 * is being read.
 */
export function SymbolOpenStatus({
  state,
  candidates = [],
  onPickMarket,
  onPickCandidate,
  onPickMatch,
}: SymbolOpenStatusProps) {
  if (state.kind === "idle" || state.kind === "pressed" || state.kind === "resolving") return null;

  if (state.kind === "resolved") {
    return (
      <p data-testid="symbol-open-status" className="px-1 pt-1 text-[10px] text-emerald-400">
        {state.symbol}
        {state.note ? ` — ${state.note}` : ""}
      </p>
    );
  }

  if (state.kind === "ambiguous") {
    return (
      <div data-testid="symbol-open-status" className="px-1 pt-1 text-[10px] leading-snug text-muted-foreground">
        <p>
          &ldquo;{state.symbol}&rdquo; is priced on more than one venue. Pick the one to chart:
        </p>
        <p className="mt-1 flex flex-wrap items-center gap-1">
          {state.matches.map((match) => (
            <button
              key={match.name}
              type="button"
              data-testid={`symbol-match-${match.name}`}
              onClick={() => onPickMatch?.(match)}
              disabled={!onPickMatch}
              className="rounded bg-secondary px-1.5 py-0.5 text-foreground hover:bg-primary/20 disabled:cursor-default disabled:hover:bg-secondary"
            >
              {venueLabel(match)}
            </button>
          ))}
        </p>
      </div>
    );
  }

  if (state.kind === "failed") {
    return (
      <p data-testid="symbol-open-status" className="px-1 pt-1 text-[10px] leading-snug text-red-400">
        Could not check &ldquo;{state.symbol}&rdquo;: {state.reason}. This is not the ticker being wrong — it is the
        question going unanswered.
      </p>
    );
  }

  const names = state.candidates.length ? state.candidates : candidates;
  return (
    <div data-testid="symbol-open-status" className="px-1 pt-1 text-[10px] leading-snug text-muted-foreground">
      <p>
        No instrument named &ldquo;{state.symbol}&rdquo;.
        {state.hint ? ` ${state.hint}` : ""}
      </p>
      {names.length > 0 && onPickCandidate && (
        <p className="mt-1 flex flex-wrap items-center gap-1">
          <span>Closest:</span>
          {names.map((name) => (
            <button
              key={name}
              type="button"
              onClick={() => onPickCandidate(name)}
              className="rounded bg-secondary px-1.5 py-0.5 text-foreground hover:bg-primary/20"
            >
              {name}
            </button>
          ))}
        </p>
      )}
      {onPickMarket && (
        <p className="mt-1 flex flex-wrap items-center gap-1">
          <span>Or try it in:</span>
          {["US", "AU"].map((suffix) => (
            <button
              key={suffix}
              type="button"
              data-testid={`symbol-market-${suffix}`}
              onClick={() => onPickMarket(suffix)}
              className="rounded bg-secondary px-1.5 py-0.5 text-foreground hover:bg-primary/20"
            >
              {state.symbol.replace(/\.[A-Z]+$/, "")}.{suffix}
            </button>
          ))}
        </p>
      )}
    </div>
  );
}
