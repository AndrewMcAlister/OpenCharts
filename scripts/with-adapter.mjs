import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Run vite with a chosen adapter baked in, on any shell.
 *
 *   node scripts/with-adapter.mjs mmds dev
 *   node scripts/with-adapter.mjs mmds build
 *
 * `VITE_ADAPTER` is read at build time by `src/Root.tsx`, so it has to be set
 * before vite starts rather than in the app. Writing `VITE_ADAPTER=mmds npm run
 * build` works in bash and fails in PowerShell, which is the shell on the box
 * this deployment runs on, so the variable is set here instead.
 *
 * In dev the app is on :5173 and the market-data API on the service's :4173, so
 * the vite `/api` proxy is pointed at the service too (`vite.config.ts` reads
 * `API_TARGET`). Run `npm run service` alongside this.
 */

const ADAPTERS = new Set(["demo", "binance", "mmds", "hyperliquid"]);

const [adapter, ...args] = process.argv.slice(2);
if (!adapter || !ADAPTERS.has(adapter) || args.length === 0) {
  console.error(`usage: node scripts/with-adapter.mjs <${[...ADAPTERS].join("|")}> <vite args...>`);
  process.exit(2);
}

const env = { ...process.env, VITE_ADAPTER: adapter };
if (adapter === "mmds" && args[0] !== "build") {
  const port = process.env.PORT || "4173";
  env.API_TARGET = process.env.API_TARGET || `http://127.0.0.1:${port}`;
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const vite = path.join(root, "node_modules", "vite", "bin", "vite.js");
const child = spawn(process.execPath, [vite, ...args], { stdio: "inherit", cwd: root, env });
child.on("exit", (code, signal) => process.exit(signal ? 1 : (code ?? 1)));
