import { afterAll, beforeAll, describe, it } from "vitest";
import { runAdapterConformance } from "@/adapter/conformance";
import { createMmdsPaperAdapter } from "../../examples/mmds-adapter/mmds-adapter";

/**
 * Runs the conformance suite against a running local service
 * (`npm run build:mmds && npm run service`), so the contract is checked through
 * HTTP and the vendor, not just against fakes.
 *
 * Opt-in: `VITE_LIVE_TESTS=1 npm run test`. CI has no market-data service, and the
 * vendor meters its calls, so nobody's pull request should depend on either.
 *
 * Checks candles, the paging window and the second-precision unit end to end.
 * The 1-hour frame is used because the vendor has no 1-minute bars, and the tick
 * wait is long: the pump polls on its own beat, and a closed market legitimately
 * stays quiet (the suite then skips the stream shape checks rather than lying).
 *
 *   $env:VITE_LIVE_TESTS = "1"; npm run test
 *   # against a bridge that is not on 4173: $env:VITE_MMDS_API = "http://127.0.0.1:8080/api"
 */

const LIVE = import.meta.env?.OC_LIVE_TESTS === "1" || import.meta.env?.VITE_LIVE_TESTS === "1";
const API_BASE = (import.meta.env?.VITE_MMDS_API as string | undefined) || "http://127.0.0.1:4173/api";

/**
 * jsdom has no EventSource, so the stream check would silently go untested.
 * Server-Sent Events over `fetch` is enough here: read the response body, split
 * on the blank line, hand each `data:` payload to the "message" listeners.
 * Reconnection is the real EventSource's job and is not what is under test.
 */
class FetchEventSource {
  readonly url: string;
  onerror: ((event: unknown) => void) | null = null;
  private closed = false;
  private abort = new AbortController();
  private handlers = new Map<string, ((event: MessageEvent<string>) => void)[]>();

  constructor(url: string) {
    this.url = new URL(url, location.href).href;
    void this.read();
  }

  addEventListener(type: string, handler: (event: MessageEvent<string>) => void): void {
    const list = this.handlers.get(type) ?? [];
    list.push(handler);
    this.handlers.set(type, list);
  }

  close(): void {
    this.closed = true;
    this.abort.abort();
  }

  private async read(): Promise<void> {
    try {
      const response = await fetch(this.url, {
        signal: this.abort.signal,
        headers: { accept: "text/event-stream" },
      });
      if (!response.ok || !response.body) throw new Error(`stream -> HTTP ${response.status}`);

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!this.closed) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (let edge = buffer.indexOf("\n\n"); edge >= 0; edge = buffer.indexOf("\n\n")) {
          const frame = buffer.slice(0, edge);
          buffer = buffer.slice(edge + 2);
          // One `data:` line per frame as server/stream.mjs writes them; a comment
          // line (": keep-alive") carries nothing and is dropped by the filter.
          const data = frame
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .join("");
          if (!data) continue;
          for (const handler of this.handlers.get("message") ?? []) {
            handler({ data } as MessageEvent<string>);
          }
        }
      }
    } catch (error) {
      if (!this.closed) this.onerror?.(error);
    }
  }
}

if (LIVE) {
  let installed: typeof EventSource | undefined;

  beforeAll(() => {
    installed = globalThis.EventSource;
    globalThis.EventSource = FetchEventSource as unknown as typeof EventSource;
  });

  afterAll(() => {
    if (installed) globalThis.EventSource = installed;
  });

  runAdapterConformance("mmds (live)", () => createMmdsPaperAdapter({ apiBase: API_BASE }), {
    timeframe: "1h",
    tickTimeoutMs: 30_000,
    allowTrading: false,
  });
} else {
  describe("adapter conformance: mmds (live)", () => {
    it.skip("set OC_LIVE_TESTS=1 with the local service running to exercise the real feed", () => {});
  });
}
