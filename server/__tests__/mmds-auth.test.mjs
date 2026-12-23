import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.LOG = "0";
  process.env.MMDS_Password = "test-password";
  process.env.MMDS_RETRIES = "0";
  process.env.MMDS_FETCH_GAP_MS = "0";
});

const reply = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => JSON.stringify(body),
});

beforeEach(() => {
  // Each test gets a fresh token cache and configuration snapshot.
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("MMDS authentication", () => {
  it("logs in once and sends the bearer on every data call", async () => {
    const calls = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, init) => {
        const { pathname } = new URL(String(url));
        calls.push({ pathname, init });
        if (pathname === "/auth/login") {
          return reply(200, { token: "token-one", token_type: "bearer", expires_in: 43_200 });
        }
        return reply(200, { quotes: {} });
      }),
    );
    const { getPrices } = await import("../mmds.mjs");

    await getPrices(["AAPL"], "US", 15);
    await getPrices(["CBA"], "AU");

    const logins = calls.filter((call) => call.pathname === "/auth/login");
    expect(logins).toHaveLength(1);
    expect(JSON.parse(logins[0].init.body)).toEqual({ password: "test-password" });
    expect(logins[0].init.headers.authorization).toBeUndefined();

    const dataCalls = calls.filter((call) => call.pathname === "/prices");
    expect(dataCalls).toHaveLength(2);
    for (const call of dataCalls) expect(call.init.headers.authorization).toBe("Bearer token-one");
  });

  it("refreshes a forgotten token once and retries the call", async () => {
    let logins = 0;
    const authorizations = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, init) => {
        const { pathname } = new URL(String(url));
        if (pathname === "/auth/login") {
          logins += 1;
          return reply(200, { token: `token-${logins}`, token_type: "bearer", expires_in: 43_200 });
        }
        authorizations.push(init.headers.authorization);
        if (authorizations.length === 1) return reply(401, { error: "unauthorised" });
        return reply(200, { quotes: {} });
      }),
    );
    const { getPrices } = await import("../mmds.mjs");

    await getPrices(["AAPL"], "US", 15);

    expect(logins).toBe(2);
    expect(authorizations).toEqual(["Bearer token-1", "Bearer token-2"]);
  });

  it("keeps working without a token when MMDS has no password configured", async () => {
    let logins = 0;
    const authorizations = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, init) => {
        const { pathname } = new URL(String(url));
        if (pathname === "/auth/login") {
          logins += 1;
          return reply(503, { error: "password-not-configured" });
        }
        authorizations.push(init.headers.authorization);
        return reply(200, { quotes: {} });
      }),
    );
    const { getPrices } = await import("../mmds.mjs");

    await getPrices(["AAPL"], "US", 15);
    await getPrices(["CBA"], "AU");

    expect(logins).toBe(1);
    expect(authorizations).toEqual([undefined, undefined]);
  });
});
