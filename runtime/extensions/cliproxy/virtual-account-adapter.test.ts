import type { AdapterConnectionContext, VirtualAccountVia } from "player-one/plugin-sdk/virtual-account-adapter";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetRouterManagementHoldsForTests } from "../../src/gateway/router-panel/management-hold.js";
import { createCliProxyVirtualAccountAdapter } from "./src/virtual-account-adapter.js";
import { clearCliProxyConnectionHealth } from "./src/virtual-account-errors.js";

const NOW = Date.parse("2026-12-04T06:00:00Z");
const FUTURE_ISO = "2026-12-04T08:00:00.000Z";
const MANAGEMENT_KEY = "test-cliproxy-mgmt-key"; // secret-scan-ok: inert unit fixture

const ACCOUNT: VirtualAccountVia = {
  adapter: "cliproxy",
  connectionProfileId: "cliproxy:default",
  prefix: "a1",
  ref: "idx-a1",
  label: "CLIProxyAPI",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function makeConn(overrides: Partial<AdapterConnectionContext> = {}): AdapterConnectionContext {
  return {
    providerId: "cliproxy",
    connectionProfileId: "cliproxy:default",
    baseUrl: "http://127.0.0.1:8317/v1",
    managementToken: MANAGEMENT_KEY,
    managementRoot: "http://127.0.0.1:8317",
    upstreamProvider: "anthropic",
    accountKind: "subscription",
    now: () => NOW,
    ...overrides,
  };
}

afterEach(() => {
  resetRouterManagementHoldsForTests();
  clearCliProxyConnectionHealth("cliproxy:default");
});

describe("CLIProxyAPI VirtualAccountAdapter: API-key probe skip & clearCooldown", () => {
  it("skips vendor OAuth quota probes for accountKind: api virtual accounts", async () => {
    const adapter = createCliProxyVirtualAccountAdapter();
    const paths: string[] = [];
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      paths.push(url.pathname);
      if (url.pathname === "/v8/management/credentials") {
        return json({
          files: [
            {
              auth_index: "idx-a1",
              provider: "anthropic",
              account_type: "api_key",
              status: "active",
            },
          ],
        });
      }
      throw new Error(`Unexpected path: ${url.pathname}`);
    }) as unknown as typeof fetch;

    const snap = await adapter.fetchAccountUsage(
      makeConn({ accountKind: "api", accountTypeHint: "claude", fetchFn }),
      ACCOUNT,
    );

    expect(paths).toEqual(["/v8/management/credentials"]);
    expect(paths).not.toContain("/v8/management/requests/api-call");
    expect(snap).toMatchObject({
      provider: "anthropic",
      viaLabel: "CLIProxyAPI",
      status: "active",
    });
  });

  it("clears a local CLIProxyAPI 8.1.14 cooldown by toggling disabled true -> false", async () => {
    const adapter = createCliProxyVirtualAccountAdapter();
    const requests: Array<{ method: string; path: string; body?: unknown }> = [];
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ method: init?.method ?? "GET", path: url.pathname, body });
      if (url.pathname === "/v0/management/auth-files") {
        return json({
          files: [
            {
              auth_index: "idx-a1",
              name: "claude-a1.json",
              disabled: false,
              unavailable: true,
              next_retry_after: FUTURE_ISO,
            },
          ],
        });
      }
      if (url.pathname === "/v0/management/auth-files/status") {
        return json({ ok: true });
      }
      return json({ error: "not found" }, 404);
    }) as unknown as typeof fetch;

    const result = await adapter.clearCooldown!(makeConn({ fetchFn }), ACCOUNT);

    expect(result).toEqual({ cleared: true, routerStillHolding: false });
    expect(requests).toEqual([
      { method: "GET", path: "/v0/management/auth-files", body: undefined },
      { method: "PATCH", path: "/v0/management/auth-files/status", body: { name: "claude-a1.json", disabled: true } },
      { method: "PATCH", path: "/v0/management/auth-files/status", body: { name: "claude-a1.json", disabled: false } },
    ]);
  });

  it("requires confirmation on a remote/shared router before toggling disabled, then clears once confirmed", async () => {
    const adapter = createCliProxyVirtualAccountAdapter();
    const patches: unknown[] = [];
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/v0/management/auth-files") {
        return json({
          files: [
            {
              auth_index: "idx-a1",
              name: "claude-a1.json",
              disabled: false,
              unavailable: true,
              next_retry_after: FUTURE_ISO,
            },
          ],
        });
      }
      patches.push(JSON.parse(String(init?.body)));
      return json({ ok: true });
    }) as unknown as typeof fetch;

    const remoteConn = makeConn({
      baseUrl: "https://shared-router.example.test/v1",
      managementRoot: "https://shared-router.example.test",
      fetchFn,
    });

    const unconfirmed = await adapter.clearCooldown!(remoteConn, ACCOUNT);
    expect(unconfirmed).toMatchObject({
      cleared: false,
      routerStillHolding: true,
      requiresConfirm: true,
      retryAt: Date.parse(FUTURE_ISO),
    });
    expect(patches).toEqual([]);

    const confirmed = await adapter.clearCooldown!(remoteConn, ACCOUNT, { confirmSharedRouter: true });
    expect(confirmed).toEqual({ cleared: true, routerStillHolding: false });
    expect(patches).toEqual([
      { name: "claude-a1.json", disabled: true },
      { name: "claude-a1.json", disabled: false },
    ]);
  });

  it("reads whether the router rests an account without changing it", async () => {
    const adapter = createCliProxyVirtualAccountAdapter();
    const asked = async (entry: Record<string, unknown> | undefined, status = 200) => {
      const methods: string[] = [];
      const fetchFn = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        methods.push(init?.method ?? "GET");
        return json({ files: entry ? [{ auth_index: "idx-a1", name: "claude-a1.json", ...entry }] : [] }, status);
      }) as unknown as typeof fetch;
      const held = await adapter.holdsCooldown!(makeConn({ fetchFn }), ACCOUNT);
      expect(methods).toEqual(["GET"]);
      return held;
    };
    expect(await asked({ disabled: false })).toBe(false);
    expect(await asked({ disabled: false, unavailable: true })).toBe(true);
    expect(await asked({ disabled: false, next_retry_after: FUTURE_ISO })).toBe(true);
    // Not settled: switched off there, not found, or no answer.
    expect(await asked({ disabled: true })).toBeUndefined();
    expect(await asked(undefined)).toBeUndefined();
    expect(await asked({ disabled: false }, 500)).toBeUndefined();
  });

  it("never re-enables an account that was already disabled upstream in CLIProxyAPI", async () => {
    const adapter = createCliProxyVirtualAccountAdapter();
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/v0/management/auth-files") {
        return json({
          files: [{ auth_index: "idx-a1", name: "claude-a1.json", disabled: true, unavailable: true }],
        });
      }
      throw new Error(`Must not PATCH an already-disabled account (${url.pathname})`);
    }) as unknown as typeof fetch;

    const result = await adapter.clearCooldown!(makeConn({ fetchFn }), ACCOUNT);
    expect(result.cleared).toBe(false);
    expect(result.routerStillHolding).toBe(true);
    expect(result.note).toMatch(/disabled in CLIProxyAPI/u);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("makes zero retries on 401/403 management errors and reports routerStillHolding", async () => {
    const adapter = createCliProxyVirtualAccountAdapter();
    const fetchFn = vi.fn(async () => json({ error: "unauthorized" }, 401)) as unknown as typeof fetch;
    const conn = makeConn({ fetchFn });

    const first = await adapter.clearCooldown!(conn, ACCOUNT);
    expect(first.cleared).toBe(false);
    expect(first.routerStillHolding).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // Second call while held must not even hit the network.
    const second = await adapter.clearCooldown!(conn, ACCOUNT);
    expect(second.cleared).toBe(false);
    expect(second.routerStillHolding).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

describe("CLIProxyAPI VirtualAccountAdapter: pause in the router (Use in Arc 03 row 15)", () => {
  function router(disabled: boolean, statusCode = 200) {
    const requests: Array<{ method: string; path: string; body?: unknown }> = [];
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ method: init?.method ?? "GET", path: url.pathname, body });
      if (url.pathname === "/v0/management/auth-files") {
        return json({ files: [{ auth_index: "idx-a1", name: "claude-a1.json", disabled }] });
      }
      if (url.pathname === "/v0/management/auth-files/status") {
        return json({ ok: statusCode === 200 }, statusCode);
      }
      return json({ error: "not found" }, 404);
    }) as unknown as typeof fetch;
    return { requests, fetchFn };
  }

  it("sets the account's auth file disabled through authFileStatus, and back", async () => {
    const adapter = createCliProxyVirtualAccountAdapter();
    const on = router(false);
    expect(await adapter.setPausedInRouter!(makeConn({ fetchFn: on.fetchFn }), ACCOUNT, true)).toEqual({
      ok: true,
      pausedInRouter: true,
    });
    expect(on.requests).toEqual([
      { method: "GET", path: "/v0/management/auth-files", body: undefined },
      { method: "PATCH", path: "/v0/management/auth-files/status", body: { name: "claude-a1.json", disabled: true } },
    ]);

    const off = router(true);
    expect(await adapter.setPausedInRouter!(makeConn({ fetchFn: off.fetchFn }), ACCOUNT, false)).toEqual({
      ok: true,
      pausedInRouter: false,
    });
    expect(off.requests.at(-1)).toEqual({
      method: "PATCH",
      path: "/v0/management/auth-files/status",
      body: { name: "claude-a1.json", disabled: false },
    });
  });

  it("leaves an account already as asked untouched", async () => {
    const adapter = createCliProxyVirtualAccountAdapter();
    const paused = router(true);
    expect(await adapter.setPausedInRouter!(makeConn({ fetchFn: paused.fetchFn }), ACCOUNT, true)).toEqual({
      ok: true,
      pausedInRouter: true,
    });
    expect(paused.requests.map((r) => r.method)).toEqual(["GET"]);
  });

  it("reports a refused change, and makes no call at all while a refused key is held", async () => {
    const adapter = createCliProxyVirtualAccountAdapter();
    const refused = router(false, 500);
    expect(await adapter.setPausedInRouter!(makeConn({ fetchFn: refused.fetchFn }), ACCOUNT, true)).toMatchObject({
      ok: false,
      pausedInRouter: false,
    });

    const banned = vi.fn(async () => json({ error: "unauthorized" }, 401)) as unknown as typeof fetch;
    const conn = makeConn({ fetchFn: banned });
    expect((await adapter.setPausedInRouter!(conn, ACCOUNT, true)).ok).toBe(false);
    expect((await adapter.setPausedInRouter!(conn, ACCOUNT, true)).ok).toBe(false);
    expect(banned).toHaveBeenCalledTimes(1);
  });

  it("answers fixed words when the router cannot be reached, never the error's own text", async () => {
    const adapter = createCliProxyVirtualAccountAdapter();
    const throwing = vi.fn(async () => {
      throw new Error("MARKER-http://user:pass@router.example.test:8317"); // secret-scan-ok: inert fixture marker
    }) as unknown as typeof fetch;
    const result = await adapter.setPausedInRouter!(makeConn({ fetchFn: throwing }), ACCOUNT, true);
    expect(result).toEqual({ ok: false, note: "CLIProxyAPI could not be reached." });
    expect(JSON.stringify(result)).not.toContain("MARKER");
  });
});
