import type {
  CandleRequest,
  MarketDataSource,
  MarketEvent,
  OpenChartsAdapter,
  Quote,
  Unsubscribe,
} from "../../src/adapter/types.ts";
import type { Candle, Symbol } from "../../src/services/schemas.ts";
import { DEMO_SYMBOLS } from "../../src/services/demo/instruments.ts";

/**
 * Market data from the local McTrader MMDS service, through this repo's server.
 *
 * MMDS is polled REST with no streaming feed, metered per call, and it quotes
 * bare tickers. `server/` speaks that dialect; this file is the thin client the
 * terminal runs:
 *
 *   GET /api/symbols          instrument universe, including paper terms
 *   GET /api/candles          bars, oldest first, requested window honoured
 *   GET /api/quote            one top-of-book
 *   GET /api/stream           Server-Sent Events: ticks for watched symbols
 *
 * A symbol is a bare ticker in its own market (`CBA`, `AAPL`), and that name is
 * what the terminal uses everywhere, so nothing here has to say which country
 * it is trading: the server resolves it, and never sends a US ticker to the ASX
 * or the other way round.
 *
 * SSE rather than a websocket: the app's build-time CSP whitelists http origins
 * in `connect-src` and drops `ws://` (`src/hyperliquid/compliance/csp.ts`), and
 * a same-origin `EventSource` is already covered by `connect-src 'self'`. One
 * shared stream multiplexes every symbol, and the server is told which ones
 * matter, so it never pays the vendor for a quote nobody is looking at.
 *
 * With no override the paths are relative, so the app and the API share one
 * origin — the Windows service on 127.0.0.1:4173. Set `VITE_API_URL` to point
 * the UI at an API somewhere else.
 */
/**
 * Where the bridge lives. An explicit `apiBase` wins over `VITE_API_URL`, so a
 * test or a second deployment can point at another port without a rebuild.
 */
const resolveApi = (override?: string) =>
  (override ?? (import.meta.env?.VITE_API_URL as string | undefined) ?? "").replace(/\/+$/, "") || "/api";

/** Exchange session, as the market-closed banner reads it off the symbol. */
interface SessionHours {
  dayOfWeek: number; // 0 = Sunday
  openTime: string;
  closeTime: string;
}

/** A `/api/symbols` record: `SymbolSchema` plus the extras this deployment adds. */
interface UniverseRecord {
  id: string;
  name: string;
  displayName: string;
  category: string;
  contractSize: number;
  tickSize: number;
  tickValue: number;
  marginPercent: number;
  maxLeverage: number;
  commission: number;
  swapLong: number;
  swapShort: number;
  tradingHoursStart: number | null;
  tradingHoursEnd: number | null;
  isActive: boolean;
  country: string;
  currency: string;
  sessionTimezone: string;
  tradingHours: SessionHours[];
}

interface WireQuote {
  symbol: string;
  bid: number | null;
  ask: number | null;
  last: number | null;
  timestamp: number;
}

/** How many symbols one stream carries. The server caps its own poll anyway. */
const MAX_STREAM_SYMBOLS = 12;

async function getJson(api: string, path: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const res = await fetch(`${api}${path}`, { signal });
  if (!res.ok) throw new Error(`${api}${path.split("?")[0]} -> HTTP ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

// ── Shared tick stream ──────────────────────────────────────────────────────

/**
 * One `EventSource` for the whole app, opened on the first subscription and
 * shared by every handler.
 *
 * The terminal's interest set arrives through `setSymbolInterest`, which the
 * query cache calls with the symbols it has mounted. That set goes out as the
 * stream's query string, and reopens the stream when it changes while
 * connected, so a symbol opened in a new pane starts ticking within a poll.
 */
class TickBridge {
  private handlers = new Set<(event: MarketEvent) => void>();
  private source: EventSource | null = null;
  private interest: string[] = [];
  private opened: Promise<void> | null = null;

  constructor(private readonly api: string) {}

  on(handler: (event: MarketEvent) => void): Unsubscribe {
    this.handlers.add(handler);
    void this.ensure();
    return () => {
      this.handlers.delete(handler);
      if (this.handlers.size === 0) this.close();
    };
  }

  /** The symbols the terminal wants live right now. */
  setInterest(symbols: string[]): void {
    const next = [...new Set(symbols)].sort();
    if (next.join(",") === this.interest.join(",")) return;
    this.interest = next;
    // Only worth reopening once there is a stream to repoint.
    if (this.opened) void this.open();
  }

  private async ensure(): Promise<void> {
    if (!this.opened) this.opened = this.open();
    await this.opened;
  }

  private async open(): Promise<void> {
    // A host with no EventSource — a Node process running this adapter's tests, an
    // SSR render — has no stream to open. Having no ticks beats throwing here:
    // subscribe() is called from render paths that never expect to reject.
    if (typeof EventSource === "undefined") return;
    const list = this.interest.slice(0, MAX_STREAM_SYMBOLS);
    const path = `/stream?symbols=${encodeURIComponent(list.join(","))}`;
    const previous = this.source;
    if (previous && previous.url === new URL(`${this.api}${path}`, location.href).href) return;
    previous?.close();
    const source = new EventSource(this.api + path);
    this.source = source;
    // The server writes unnamed `data:` frames, so everything arrives as
    // "message" — including the `sync` snapshot, which is not a market event.
    source.addEventListener("message", (event: MessageEvent<string>) => this.dispatch(event.data));
    source.onerror = () => {
      // EventSource reconnects on its own; a stream that stays dead is
      // reported by the terminal's own stale-data watchdog.
    };
  }

  private dispatch(raw: string): void {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    if (payload.type !== "tick") return;
    const symbol = payload.symbol;
    const bid = payload.bid;
    const ask = payload.ask;
    if (typeof symbol !== "string" || typeof bid !== "number" || typeof ask !== "number") return;
    const timestamp = typeof payload.timestamp === "number" ? payload.timestamp : Date.now();
    const event: MarketEvent = { type: "tick", symbol, bid, ask, timestamp };
    for (const handler of this.handlers) handler(event);
  }

  private close(): void {
    this.source?.close();
    this.source = null;
    this.opened = null;
  }
}

// ── Market data ──────────────────────────────────────────────────────────────

export interface MmdsOptions {
  /**
   * Base URL of the bridge, `http://127.0.0.1:4173/api` for the Windows service.
   * Omit it to use same-origin `/api`, which is how the service's own build runs,
   * or set `VITE_API_URL` to bake in another origin.
   */
  apiBase?: string;
}

export function createMmdsMarketData(options: MmdsOptions = {}): MarketDataSource {
  const api = resolveApi(options.apiBase);
  const bridge = new TickBridge(api);
  let symbols: Symbol[] | null = null;
  let loading: Promise<Symbol[]> | null = null;

  return {
    async getSymbols(): Promise<Symbol[]> {
      if (symbols) return symbols;
      if (!loading) {
        loading = getJson(api, "/symbols")
          .then((payload) => {
            symbols = ((payload.symbols as UniverseRecord[] | undefined) ?? []) as unknown as Symbol[];
            return symbols;
          })
          .catch((error) => {
            loading = null; // a transient failure must not poison the universe
            throw error;
          });
      }
      return loading;
    },

    async getCandles(request: CandleRequest): Promise<Candle[]> {
      const params = new URLSearchParams({ symbol: request.symbol, timeframe: request.timeframe });
      if (request.limit) params.set("limit", String(request.limit));
      if (request.fromMs) params.set("from", new Date(request.fromMs).toISOString());
      if (request.toMs) params.set("to", new Date(request.toMs).toISOString());

      const payload = await getJson(api, `/candles?${params}`);
      const rows = (payload.candles as Candle[] | undefined) ?? [];
      return rows;
    },

    async getQuote(symbol: string): Promise<Quote | null> {
      try {
        const payload = await getJson(api, `/quote?symbol=${encodeURIComponent(symbol)}`);
        const wire = payload.quote as WireQuote | undefined;
        if (!wire) return null;
        // MMDS publishes one price with no top of book; the server quotes a
        // tick straddling it, which is enough to mark a position.
        return {
          symbol: wire.symbol,
          bid: wire.bid ?? wire.last ?? 0,
          ask: wire.ask ?? wire.last ?? 0,
          timestamp: wire.timestamp,
        };
      } catch {
        return null;
      }
    },

    subscribe(handler: (event: MarketEvent) => void): Unsubscribe {
      return bridge.on(handler);
    },

    setSymbolInterest(symbols: string[]): void {
      bridge.setInterest(symbols);
    },
  };
}

// ── Composed adapters ────────────────────────────────────────────────────────

/**
 * Live MMDS prices with the bundled paper-trading engine behind them.
 *
 * The engine resolves instruments through `DEMO_SYMBOLS`, an exported mutable
 * array, and rejects an order for anything it does not know. These are US and
 * Australian equities, which it has never heard of, so the universe from
 * `/api/symbols` is registered into it: the terms — currency, tick, one share
 * per contract — come from the server, so they are tuned per market in
 * `server/universe.json` rather than here. Adding to that array is additive: the
 * demo's own instruments stay put, and the demo feed is not started in this
 * composition, so nothing here is replayed synthetically.
 *
 * The engine also has to be told the price, to mark positions and trigger
 * resting orders, so each incoming tick is forwarded to it — the demo feed that
 * would normally do that only knows its own synthetic symbols.
 */
export async function createMmdsPaperAdapter(options: MmdsOptions = {}): Promise<OpenChartsAdapter> {
  const [{ createDemoAdapter }, engine] = await Promise.all([
    import("../../src/adapter/demo.ts"),
    import("../../src/services/demo/engine.ts"),
  ]);

  const marketData = createMmdsMarketData(options);
  const paper = createDemoAdapter();

  const registered = new Set<string>();
  const registerUniverse = () => {
    void marketData
      .getSymbols()
      .then((list) => {
        for (const symbol of list) {
          if (registered.has(symbol.name)) continue;
          registered.add(symbol.name);
          DEMO_SYMBOLS.push(symbol);
        }
      })
      .catch(() => {
        // No universe yet; the next getSymbols() retries.
      });
  };
  registerUniverse();

  marketData.subscribe((event) => {
    if (event.type !== "tick") return;
    engine.mark(event.symbol, (event.bid + event.ask) / 2);
  });

  return {
    name: "mmds-paper",
    marketData: {
      ...marketData,
      getSymbols: () => {
        registerUniverse();
        return marketData.getSymbols();
      },
    },
    trading: paper.trading,
    storage: paper.storage,
  };
}

export default createMmdsPaperAdapter;
