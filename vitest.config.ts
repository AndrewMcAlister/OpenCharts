/// <reference types="vitest" />
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import path from "path";

export default defineConfig({
  plugins: [react()],
  test: {
    globals: true,
    environment: "jsdom",
    setupFiles: ["./src/__tests__/setup.ts"],
    include: ["src/**/*.test.{ts,tsx}", "server/**/*.test.mjs"],
    // The opt-in live suites (`src/__tests__/*-live.test.ts`) wait on a real feed,
    // and the local bridge's first request for an intraday frame costs a full tape
    // read from the vendor — well past the 5s default. Only a run that asked for
    // live tests gets the extra room.
    testTimeout: process.env.VITE_LIVE_TESTS === "1" ? 120_000 : 5_000,
    css: false,
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
});
