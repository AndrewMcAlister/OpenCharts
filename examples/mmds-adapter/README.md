# Local equities from the McTrader Market Data Service

Real US and Australian prices on a box that owns its market data: a thin
`OpenChartsAdapter` in this folder, plus the Node service in [`server/`](../../server)
it talks to. Nothing in the browser holds a key, and the page talks to nothing but
its own origin.

The McTrader Market Data Service (MMDS) is polled REST on `127.0.0.1:8003`. It is
a good source with a dialect of its own, and the dialect is what `server/` exists
to absorb:

- **Metered.** Every quote and every bar frame the service cannot answer from its
  own cache costs a vendor unit, so the budgets and the caching live on the server
  rather than in whichever pane happens to be open.
- **No push.** Quotes and candles only. Live prices are a pump on the server,
  handed to the browser over Server-Sent Events.
- **Bare tickers.** `CBA`, not `CBA.AU`: requests take either spelling, responses
  are keyed by the bare one, and one ticker means one market here.
- **Wall clock.** A bar's date is the exchange's own, with no offset on it, so a
  Sydney bar parsed as UTC lands eleven hours out.

`examples/mmds-adapter/mmds-adapter.ts` is the browser half: four endpoints, one
shared tick stream, and the paper engine behind it.

## Run it

```bash
npm run build:mmds     # builds dist/ with VITE_ADAPTER=mmds baked in
npm run service        # serves dist/ and /api on http://127.0.0.1:4173
```

Open <http://127.0.0.1:4173>. One process, one port, loopback only: the built
terminal and its API share an origin, so there is nothing to configure and no CORS
to open.

To work on it with hot reload, run the bridge alongside the dev server:

```bash
npm run service        # terminal's API, :4173
npm run dev:mmds       # vite on :5173, /api proxied to :4173
```

`VITE_ADAPTER` is read at build time, so `build:mmds` / `dev:mmds` set it through
`scripts/with-adapter.mjs` — writing `VITE_ADAPTER=mmds npm run build` works in
bash and fails in PowerShell, which is the shell this deployment runs on.

## What it implements

| Contract | How |
| --- | --- |
| `getSymbols()` | `GET /api/symbols` — the curated seed in `server/universe.json` plus anything resolved since, with paper terms per market |
| `getCandles()` | `GET /api/candles`, honouring `limit`, `fromMs` and `toMs` |
| `getQuote()` | `GET /api/quote` — MMDS has no book, so the server quotes a tick straddling the last price |
| `subscribe()` | `GET /api/stream` — one SSE stream multiplexing every symbol the terminal is showing |
| `setSymbolInterest()` | Tells the server which symbols are on screen, so it only polls those |

`createMmdsPaperAdapter()` composes that feed with the bundled paper engine. Two
pieces of glue, both because equities are not what the demo was built for:

- The engine resolves instruments through `DEMO_SYMBOLS` and refuses an order for
  anything it has never heard of, so symbols are pushed into it as they arrive —
  from `/api/symbols`, and from the typed ticker when a chart opens one that was not
  listed. Terms come from the server, which means they are tuned per market in
  `server/registry.mjs` and not in a browser bundle.
- The engine has to be told the price to mark positions and fire resting orders,
  so every tick is forwarded to `engine.mark()`. The demo feed that would normally
  do that only knows its own synthetic crypto symbols.

## The four things that would have gone wrong quietly

**Seconds, not milliseconds.** MMDS stamps bars in wall clock; converting to an
instant gives milliseconds, and `Candle.time` is seconds. The chart tolerates both
(`secOrMsToMs` in `ChartPanel.tsx`), indicators do not — their series are keyed off
`Candle.time` directly. `server/candles.mjs` works in milliseconds and converts
once, on the way out.

**`toMs` is exclusive.** The chart pages with `toMs = oldestBar.time`, so an
inclusive upper edge hands the same bar back forever. See
`src/adapter/conformance.ts`, which asserts exactly this.

**Exchange-local dates.** `AAPL` bars are New York time, `CBA` bars are Sydney
time, and the vendor says neither. `server/registry.mjs` gives each market a
`sessionTimezone`, and `wallToUtc` turns the naive stamp into the right instant
across DST. Get this wrong and the ASX chart is twelve hours off, with prices that
look perfectly plausible. A quote's `as_of` is the opposite convention — naive
looking, always UTC — which `as_of_age_seconds` proves: subtract it from the
service's UTC clock and you land exactly on the stamp.

**Only what is watched is polled.** `setSymbolInterest` rides along as the stream's
query string, and the server tiers its freshness: the symbol in front of you is
polled with a tight `max_age_seconds`, the rest from the service's own cache for
free. Without the tiers, a watchlist of 65 tickers becomes 65 metered quotes every
pass.

## What the frames actually are

| Asked | Served |
| --- | --- |
| `5m` `15m` `30m` `1h` `4h` | The vendor's intraday tape, 500 buckets deep — the deepest request it accepts, with no way to ask for an older window |
| `1d` | Up to 100 sessions, from the local cache unless `MMDS_HISTORY_ALLOW_FETCH=1` |
| `1w` | Aggregated here from daily bars, split on the exchange's own Mondays |
| `1m` | Nothing, and it says so: `meta.reason = "no_source"`. Set `MMDS_TIMEFRAME_FALLBACK=5m` to answer with 5m and report it in `meta.substitute` |

Every response carries `meta` with `returned`, `available`, `oldestOwnedSec` and
`newestOwnedSec`, so "this frame cannot go back further" is distinguishable from
"no data today". That is the difference between a chart that stops scrolling and one
that spins.

## Instruments

Any ticker the market-data service prices can be charted, listed or not. That is
`server/registry.mjs`: it resolves a typed symbol with one cached quote read in the
market its suffix names, and adds the result to what `/api/symbols` serves. Before
this, `server/universe.json` was an allow-list, and a real ticker missing from it
did nothing at all when you pressed Enter — no error, because nothing had been
asked.

The file is now only curation: 41 US and 24 Australian tickers as of writing, each
`{ id, country, name?, category?, tickSize? }`, deciding what the watchlist shows
before the service has been reached once, plus the names and tick sizes chosen by
hand. It may be absent or empty; an empty watchlist is a terminal where every symbol
is typed, not a broken one. Currency, tick, session and trading hours come from the
per-market `TERMS` map in `server/registry.mjs`: one share per contract, no leverage,
no commission, because this is a paper terminal. Add a market by adding a `TERMS`
entry.

**The market comes from the spelling.** A bare ticker means `MMDS_DEFAULT_COUNTRY`
(`US` unless configured); `.AU` / `.US` overrides it. So `GDX` and `GDX.AU` are two
instruments — an ETF in New York and a different one in Sydney, at different prices —
and the record's `name` carries the suffix outside its own market so no map above can
collapse them. A suffix that is not a listed market stays part of the code: `BRK.B`
is one ticker, not BRK in country B.

Two rules remain from the file's old authority:

- An id that appears twice — even in two different markets — refuses to load, because
  the vendor keys its batch responses by the bare code. Resolved symbols are keyed
  `CODE@COUNTRY` and have no such problem.
- The seed is read once at start, so restart after editing it. Resolution itself is
  live, with a TTL (`MMDS_SYMBOL_TTL_MS`, six hours by default):

```bash
nssm restart OpenCharts    # or: npm run service:restart
```

(A foreground `npm run service` is Ctrl-C and start again — the seed file is not
re-read while it runs.)

Names and venues come from `/screener`, which the vendor bills, so it is asked once
per market for the whole seed (`code in [...]` — an array, not a joined string, which
the service rejects) and cached permanently: rows are stamped with yesterday's date,
so there is nothing to refresh within a session. A description that fails never costs
the chart; the ticker just keeps its bare name.

## As a Windows service

NSSM keeps it up across reboots and crashes, with no console open:

```bash
npm run service:install    # elevated prompt: registers, starts, prints where logs are
npm run service:status     # NSSM state + GET /api/health
npm run service:remove
```

The service name defaults to `OpenCharts`. Register it under another name with
`--name=McMarkets` (or `OPENCHARTS_SERVICE_NAME`), and pass the same flag to the
other commands:

```bash
npm run service:install -- --name=McMarkets
npm run service:status -- --name=McMarkets
```

Configuration travels as service environment variables (`AppEnvironmentExtra`),
which `service:install` fills from the shell it was run in — so set `MMDS_*` first,
then install, rather than editing anything into `server/`. There is no `.env` in
this deployment, which is how a stale `PORT` ends up baked into a machine.

Logs go to `%PROGRAMDATA%\<service name>\<service name>.log` — by default
`%PROGRAMDATA%\OpenCharts\OpenCharts.log` (override the directory with
`OPENCHARTS_LOG_DIR`); NSSM rotates the file at 10 MB. The incident entry in
[docs/OPERATIONS.md](../../docs/OPERATIONS.md) is where to look when it stops serving.

Redeploying is two commands: `npm run build:mmds`, then
`nssm restart OpenCharts` (or the name you registered).

## Reaching it from another machine

By default the bridge binds `127.0.0.1` and answers only to loopback `Host`
headers, so it is reachable from the box it runs on and nowhere else. Two knobs
change that, and the usual question is which one you need:

| Situation | What to set |
| --- | --- |
| Tunnel or reverse proxy **on this box** (cloudflared, ngrok, Caddy) | Nothing but `ALLOWED_HOSTS`. The tunnel connects to `127.0.0.1:4173` itself, so `HOST` stays put. |
| Another machine on the LAN, straight to this port | `HOST=0.0.0.0` plus that machine's name or address in `ALLOWED_HOSTS`, and an inbound rule on the Windows firewall. |
| Public internet with no proxy in front | `HOST=0.0.0.0`, your hostname in `ALLOWED_HOSTS` — and TLS somewhere, because this process serves plain HTTP. |

The tunnel case is the one that surprises people. A tunnel rewrites nothing about
the URL the browser used, so the request arrives carrying the public hostname, and
a name that is not listed is refused:

```json
{ "error": "bad_host", "detail": "\"charts.example.com\" is not an allowed Host. ..." }
```

That is the DNS-rebinding guard doing its job, not a broken tunnel. List the name:

```bash
npm run service:install -- --env=ALLOWED_HOSTS=charts.example.com
nssm restart OpenCharts
```

`ALLOWED_HOSTS` takes a comma-separated list; `*` matches one label
(`*.example.com` covers any subdomain, `charts.example.com.evil.net` is not
covered), and a bare `*` switches the guard off entirely. Loopback names are always
accepted, so `service:status` keeps probing `127.0.0.1` regardless.

Worth knowing before you publish it: every visitor spends **your** metered units,
and there is no authentication and no rate limit — the guard above is a rebinding
check, not access control. An instance that is merely unguessable is not a private
one; `MMDS_INTRADAY_ALLOW_FETCH=false` is the setting that turns a stranger's chart
from a purchase into a cache read.

## Cost

`GET /api/health` answers this directly:

```json
{ "policy":   { "historyAllowFetch": false, "intradayAllowFetch": true },
  "stream":   { "clients": 1, "polling": ["AAPL"], "lastPaid": ["AAPL"] },
  "cache":    { "entries": 4, "inflight": 0 } }
```

`lastPaid` is what the last pass cost vendor units; an empty array means the
service answered everything from its own cache. Bars are cached for two minutes
(`MMDS_CANDLE_TTL_MS`), because a frame the service has let go costs tens of seconds
and real units to re-pull — measured 38s for one symbol's 1-hour tape — while the
live edge of the chart comes from the tick pump anyway. Rough worst case with the
defaults: about three paid quotes a minute, for one symbol.

## Tests

```bash
npx vitest run server                              # routes over a socket, and the vendor dialect beneath them
npx vitest run src/__tests__/mmds-adapter.test.ts  # browser half, offline against fetch/EventSource fakes
VITE_LIVE_TESTS=1 npx vitest run mmds-live         # conformance against a running service
```

`server/__tests__/routes.test.mjs` is the one that talks HTTP: it binds the bridge
to a port of its own with the market-data service faked, so a route reaching for a
helper it never imported, a `Host` header that should not be answered, or a
`CBA.AU` that never becomes the `CBA` the pump polls, fails there rather than in a
browser at 4pm on a Friday.

The live run needs `npm run service` up and pays for one intraday tape read on the
first request, which is why it is opt-in. With both markets closed it says so and
skips the stream checks rather than inventing a tick.

## Before you rely on it

- **Intraday history is 500 buckets, then it stops.** For 1h that is about six
  weeks. Scroll-back beyond that is a gap by construction, not a bug — and
  `meta.oldestOwnedSec` is where the chart is told so.
- **Daily history is cache-only by default.** A symbol nobody has pulled answers
  `1d` empty until you set `MMDS_HISTORY_ALLOW_FETCH=1` and pay for it once.
- **Quotes are one price, not a book.** The server puts a bid and an ask one tick
  either side of it, snapped to the instrument's grid, so nothing offers a price
  the exchange could not print. Positions mark correctly; the DOM ladder stays the
  simulation it is in every other adapter. The latency the terminal reports is the
  age of the **last trade** (`as_of_age_seconds`), not of the fetch — the vendor's
  `age_seconds` is a clock comparison between two machines and has been negative.
- **`1m` does not exist.** Either leave it empty or serve `5m` and say so; both are
  honest, silently relabelling is not.
- **Loopback only.** `HOST` stays on `127.0.0.1`, and a `Host` header from anywhere
  else is rejected. If you want this reachable from another machine, put it behind a
  reverse proxy with authentication rather than changing `HOST`.
