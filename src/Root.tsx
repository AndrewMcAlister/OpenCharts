import { lazy, Suspense, useEffect, useState } from "react";
import { createDemoAdapter } from "./adapter/demo.ts";
import { OpenChartsProvider } from "./adapter/provider.tsx";
import type { OpenChartsAdapter } from "./adapter/types.ts";
import { chooseAdapter } from "./adapterChoice.ts";
import { Terminal } from "./terminal/Terminal.tsx";

/**
 * The hosted app's root.
 *
 * Deliberately what an integrator would write: install an adapter, render the
 * terminal. Everything else — query cache, market-data stream, notifications,
 * error boundary — comes from `<OpenChartsProvider>`.
 *
 * Which backend runs is chosen at build time:
 *  - `VITE_ADAPTER=hyperliquid`, or no `VITE_ADAPTER` with `VITE_HL_BUILDER_ADDRESS`
 *    set: the Hyperliquid broker (live markets, real wallet, real orders).
 *  - `VITE_ADAPTER=binance`: the live-market-data example from examples/binance-adapter.
 *  - `VITE_ADAPTER=mmds`: the local market-data bridge in `server/`, from
 *    examples/mmds-adapter. This is what the Windows service is built with.
 *  - `VITE_ADAPTER=demo`, or nothing configured: the bundled demo data.
 *
 * The Hyperliquid and paper-backend code is loaded lazily, so none of it reaches
 * the default (demo) bundle.
 */

const choice = chooseAdapter(import.meta.env);

const HyperliquidApp = lazy(() => import("./hyperliquid/ui/HyperliquidApp.tsx"));

function Loading() {
  return (
    <div className="flex h-full w-full items-center justify-center text-xs text-muted-foreground">
      Loading…
    </div>
  );
}

/**
 * The paper backends: live prices from someone else's feed, demo trading.
 * Lazy, so neither reaches the default bundle.
 */
const PAPER_ADAPTERS = {
  binance: () =>
    import("../examples/binance-adapter/binance-adapter.ts").then((m) => m.createBinancePaperAdapter()),
  mmds: () => import("../examples/mmds-adapter/mmds-adapter.ts").then((m) => m.createMmdsPaperAdapter()),
};

function PaperOrDemo({ paper }: { paper: "binance" | "mmds" | null }) {
  const [adapter, setAdapter] = useState<OpenChartsAdapter | null>(() =>
    paper ? null : createDemoAdapter(),
  );

  useEffect(() => {
    if (!paper) return;
    PAPER_ADAPTERS[paper]()
      .then(setAdapter)
      .catch((err: unknown) => {
        console.error(`[opencharts] failed to load the ${paper} adapter; using the demo`, err);
        setAdapter(createDemoAdapter());
      });
  }, [paper]);

  if (!adapter) return null;
  return (
    <OpenChartsProvider adapter={adapter}>
      <Terminal />
    </OpenChartsProvider>
  );
}

export function Root() {
  if (choice === "hyperliquid") {
    return (
      <Suspense fallback={<Loading />}>
        <HyperliquidApp />
      </Suspense>
    );
  }
  return <PaperOrDemo paper={choice === "binance" || choice === "mmds" ? choice : null} />;
}
