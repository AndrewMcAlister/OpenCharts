import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Register the terminal as a Windows service with NSSM, so it comes back after a
 * reboot and after a crash with no console open:
 *
 *   npm run service:install      register, start, print where the logs are
 *   npm run service:status       NSSM state plus GET /api/health
 *   npm run service:remove       stop and unregister
 *
 * The service name defaults to OpenCharts. Register it under another name with
 * `--name=McMarkets` or OPENCHARTS_SERVICE_NAME; logs follow the name unless
 * OPENCHARTS_LOG_DIR is set. Every command accepts the flag, so
 * `npm run service:status -- --name=McMarkets` inspects that service.
 *
 * Also `node scripts/service.mjs start|stop|restart`.
 *
 * Needs an elevated prompt (NSSM writes to the service control manager). Nothing
 * here is edited into `server/`: configuration travels as service environment
 * variables, so a redeploy is "build, then restart".
 *
 * The service account is LocalSystem by default, which reads this working copy
 * and talks to the market-data service on loopback fine. To run as yourself:
 *   nssm set <name> ObjectName .\\YourUser YourPassword
 */

const requestedName = process.argv
  .slice(2)
  .map((arg) => /^--name=(.+)$/.exec(arg)?.[1])
  .find(Boolean);
const SERVICE = (requestedName || process.env.OPENCHARTS_SERVICE_NAME || "OpenCharts").trim();
if (!/^[A-Za-z0-9][A-Za-z0-9_. -]*$/.test(SERVICE)) {
  console.error(`[service] "${SERVICE}" is not a valid Windows service name.`);
  process.exit(2);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = path.join(ROOT, "server", "index.mjs");
const LOG_DIR = process.env.OPENCHARTS_LOG_DIR || path.join(process.env.PROGRAMDATA || ROOT, SERVICE);

/**
 * Every knob `server/config.mjs` reads that is worth carrying from the shell into
 * the service. Matched by prefix so a new MMDS_* setting needs no change here.
 * MMDS_Password is forwarded for MMDS login, but redacted from console output.
 */
const FORWARD_PREFIX = /^(MMDS_|TICK_)/;
const FORWARD_NAMES = ["HOST", "PORT", "STATIC_DIR", "ALLOWED_HOSTS", "LOG"];

function nssm(...args) {
  const res = spawnSync("nssm", args, { encoding: "utf8" });
  if (res.error?.code === "ENOENT") {
    fail(
      "nssm was not found on PATH. Install it with `winget install nssm`, " +
        "then reopen the prompt so PATH is picked up.",
    );
  }
  return {
    code: res.status ?? 1,
    out: (res.stdout || "").trim(),
    err: (res.stderr || "").trim(),
  };
}

function fail(message) {
  console.error(`\n[service] ${message}\n`);
  process.exit(1);
}

/** Run an nssm command, stopping on failure with the reason NSSM gave. */
function must(...args) {
  const res = nssm(...args);
  if (res.code !== 0) {
    const shownArgs = args.map((arg) => (/^MMDS_PASSWORD=/i.test(arg) ? "MMDS_PASSWORD=<redacted>" : arg));
    fail(
      `nssm ${shownArgs.join(" ")} failed (${res.code}).\n${res.err || res.out}` +
        (/(access|denied|elevat)/i.test(res.err + res.out) ? "\n\nRun this from an elevated prompt." : ""),
    );
  }
  return res.out;
}

function isInstalled() {
  return nssm("status", SERVICE).code === 0;
}

/**
 * Environment the service should start with: this shell's values for the settings
 * `server/config.mjs` reads, plus any `--env=KEY=VALUE` override.
 *
 * They travel as `AppEnvironmentExtra` rather than a .env file because the service
 * is built on a developer's box and run as another user, and a copied .env is how
 * a stale PORT ends up baked into a machine.
 */
function environment(extraArgs) {
  const values = new Map();
  for (const [key, value] of Object.entries(process.env)) {
    if (value == null) continue;
    if (FORWARD_PREFIX.test(key) || FORWARD_NAMES.includes(key)) values.set(key, value);
  }
  for (const arg of extraArgs) {
    const match = /^--env=([^=]+)=(.*)$/.exec(arg);
    if (match) values.set(match[1], match[2]);
    else if (/^--env$/.test(arg)) fail("--env needs the value inline: --env=MMDS_BASE=http://127.0.0.1:8003");
  }
  if (!values.has("PORT")) values.set("PORT", "4173"); // what `status` will probe
  return values;
}

/**
 * Where `status` probes. A wildcard bind (`0.0.0.0`, `::`) is where the service
 * listens, not an address to connect to, so the probe goes to loopback.
 */
const healthUrl = (env) => {
  const host = env.get("HOST") || "127.0.0.1";
  const probe = host === "0.0.0.0" || host === "::" || host === "[::]" ? "127.0.0.1" : host;
  return `http://${probe}:${env.get("PORT")}/api/health`;
};

async function reportHealth(env) {
  const url = healthUrl(env);
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
    const body = await res.json();
    console.log(`\n${url} -> ${res.status}`);
    console.log(`  symbols:    ${body.symbols}`);
    console.log(`  market data: ${body.upstream?.base} ${body.upstream?.ok ? "ok" : `DOWN (${body.upstream?.error ?? "unknown"})`}`);
    console.log(`  stream:     ${body.stream?.clients ?? 0} client(s)${body.stream?.running ? ", pump running" : ", pump idle"} on ${(body.stream?.polling ?? []).join(",") || "-"}`);
  } catch (error) {
    console.log(`\n${url} -> not answering (${error?.message}). Give it a second, then: nssm status ${SERVICE}`);
  }
}

function logsOnDisk() {
  return path.join(LOG_DIR, `${SERVICE}.log`);
}

function install(rest) {
  if (!fs.existsSync(ENTRY)) fail(`${ENTRY} is missing.`);
  if (!fs.existsSync(path.join(ROOT, "dist", "index.html")) && !rest.includes("--allow-no-build")) {
    fail("dist/index.html is missing — the service serves the built terminal.\n\n  npm run build:mmds\n");
  }

  const env = environment(rest);
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const log = logsOnDisk();
  // NSSM appends; make sure the file exists so a first-start failure is never
  // blamed on a missing directory.
  for (const file of [log, path.join(LOG_DIR, `${SERVICE}.err.log`)]) {
    if (!fs.existsSync(file)) fs.writeFileSync(file, "");
  }

  const installed = isInstalled();
  if (installed) {
    console.log(`${SERVICE} is already installed — reconfiguring it.`);
  } else {
    must("install", SERVICE, process.execPath, ENTRY);
  }

  // Values are passed through unquoted: spawnSync builds the command line itself,
  // and quoting by hand is how NSSM ends up storing `"D:\Program Files\..."`.
  const set = (key, ...values) => must("set", SERVICE, key, ...values);

  set("AppDirectory", ROOT);
  set("DisplayName", `${SERVICE} terminal`);
  set("Description", "OpenCharts trading terminal with the local McTrader market-data bridge (server/index.mjs).");
  set("Start", "SERVICE_AUTO_START");

  set("AppStdout", log);
  set("AppStderr", path.join(LOG_DIR, `${SERVICE}.err.log`));
  // 4 = OPEN_APPEND, and rotate at 10 MB so an always-on log cannot fill the disk.
  set("AppStdoutCreationDisposition", "4");
  set("AppStderrCreationDisposition", "4");
  set("AppRotateFiles", "1");
  set("AppRotateBytes", "10000000");

  // The bridge survives an MMDS restart, so the only crash worth restarting for
  // is our own; restart quickly but not in a tight loop.
  set("AppExit", "Default", "Restart");
  set("AppRestartDelay", "5000");
  set("AppThrottle", "10000");

  if (env.size) must("set", SERVICE, "AppEnvironmentExtra", ...[...env].map(([key, value]) => `${key}=${value}`));

  console.log(`\nConfigured ${SERVICE}:`);
  console.log(`  node:     ${process.execPath}`);
  console.log(`  entry:    ${ENTRY}`);
  console.log(`  root:     ${path.join(ROOT, "dist")}`);
  console.log(`  log:      ${log}`);
  const shownEnv = [...env].map(([key, value]) =>
    /^MMDS_PASSWORD$/i.test(key) ? `${key}=<redacted>` : `${key}=${value}`,
  );
  console.log(`  env:      ${shownEnv.length ? shownEnv.join(" ") : "(defaults)"}`);

  // `nssm start` refuses a service that is already running, and a reconfigure
  // only takes effect on restart: stop-start it when it is up, start it when not.
  if (installed && nssm("status", SERVICE).out === "SERVICE_RUNNING") {
    must("restart", SERVICE);
  } else {
    must("start", SERVICE);
  }
  return reportHealth(env);
}

async function status() {
  const state = isInstalled() ? must("status", SERVICE) : "Not installed";
  console.log(`${SERVICE}: ${state}`);
  const port = process.env.PORT || "4173";
  await reportHealth(new Map([["HOST", process.env.HOST || "127.0.0.1"], ["PORT", port]]));
  console.log(`\nlogs: ${logsOnDisk()}`);
}

function remove() {
  if (!isInstalled()) {
    console.log(`${SERVICE} is not installed.`);
    return;
  }
  must("stop", SERVICE);
  must("remove", SERVICE, "confirm");
  console.log(`${SERVICE} removed. The logs in ${LOG_DIR} were left behind.`);
}

const [, , command = "status", ...rest] = process.argv;
const actions = {
  install,
  start: () => must("start", SERVICE),
  stop: () => must("stop", SERVICE),
  restart: () => must("restart", SERVICE),
  remove,
  status,
};
const action = actions[command];
if (!action) {
  console.error(`usage: node scripts/service.mjs <${Object.keys(actions).join("|")}> [install options]`);
  console.error("options: --name=NAME, --env=KEY=VALUE (repeatable, install only), --allow-no-build (install only)");
  process.exit(2);
}
Promise.resolve(action(rest)).catch((error) => fail(error?.stack || String(error)));
