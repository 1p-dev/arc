import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCliProxyVirtualAccountAdapter } from "../../../extensions/cliproxy/src/virtual-account-adapter.js";
import { clearCliProxyConnectionHealth } from "../../../extensions/cliproxy/src/virtual-account-errors.js";
import { resetRouterManagementHoldsForTests } from "../../gateway/router-panel/management-hold.js";
import { isProfileUnavailableForModel, isVirtualConnectionUnreachable } from "../auth-profiles/order.js";
import type { AuthProfileStore, VirtualAccountCredential } from "../auth-profiles/types.js";
import { resolveOutboundTransport } from "./outbound-transport.js";
import {
  clearVirtualAccountAdaptersForTests,
  getVirtualAccountAdapter,
  registerVirtualAccountAdapter,
  type AdapterConnectionContext,
} from "./virtual-account-adapter.js";

/**
 * T-1209 (Example Org, 9 Dec 2026): one 401 on a management read, with a wrong management key, held the whole router
 * connection for 24 h, and every chat and Test through its accounts failed inside Arc with "Router connection
 * cliproxy:default is temporarily unavailable (management_held)", though chat goes out with the client key, which
 * worked. Linking the right key, Sync and an in-process restart did not clear it. The router-accounts plan keeps the
 * management hold to management reads only (plan 01, "Memory and traps").
 */

const ROUTER_BASE_URL = "http://127.0.0.1:8317/v1";
const CLIENT_KEY = "cpa-client-fixture-key-0001"; // secret-scan-ok: unit test fixture
const WRONG_MANAGEMENT_KEY = "management-fixture-wrong"; // secret-scan-ok: unit test fixture
const RIGHT_MANAGEMENT_KEY = "management-fixture-right"; // secret-scan-ok: unit test fixture
const T0 = 1_765_000_000_000;
const A6 = "anthropic:via:cliproxy:a6";

function store(): AuthProfileStore {
  const a6: VirtualAccountCredential = {
    type: "api_key",
    key: CLIENT_KEY,
    provider: "anthropic",
    accountKind: "subscription",
    servedModels: ["claude-haiku-5-5"],
    servedKinds: ["chat"],
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: "a6",
      ref: "ref-a6",
      label: "CLIProxyAPI",
    },
  };
  return {
    version: 1,
    profiles: {
      "cliproxy:default": { type: "api_key", provider: "cliproxy", key: CLIENT_KEY },
      [A6]: a6,
    },
  };
}

function managementConn(managementToken: string, fetchFn: typeof fetch, now: number): AdapterConnectionContext {
  return {
    connectionProfileId: "cliproxy:default",
    providerId: "cliproxy",
    baseUrl: ROUTER_BASE_URL,
    managementRoot: "http://127.0.0.1:8317",
    clientToken: CLIENT_KEY,
    managementToken,
    fetchFn,
    now: () => now,
  };
}

/** The router refuses the wrong management key, and answers the right one with an empty account list. */
function routerFetch(): typeof fetch {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const auth = headers.get("authorization") ?? "";
    if (auth.includes(WRONG_MANAGEMENT_KEY)) {
      return new Response("invalid management key", { status: 401 });
    }
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/v8/management/credentials")) {
      return new Response(JSON.stringify({ files: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
}

function chatThroughA6(now: number) {
  return resolveOutboundTransport(store(), A6, "anthropic/claude-haiku-5-5", "chat", {
    baseUrl: ROUTER_BASE_URL,
    clientToken: CLIENT_KEY,
    now: () => now,
  });
}

describe("a refused management key never blocks chat or Test through the client key (T-1209)", () => {
  beforeEach(() => {
    clearVirtualAccountAdaptersForTests();
    clearCliProxyConnectionHealth();
    resetRouterManagementHoldsForTests();
    registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
  });

  afterEach(() => {
    clearVirtualAccountAdaptersForTests();
    clearCliProxyConnectionHealth();
    resetRouterManagementHoldsForTests();
  });

  it("holds management reads after a 401, and chat through a via account still goes out", async () => {
    const adapter = getVirtualAccountAdapter("cliproxy")!;
    const fetchFn = routerFetch();

    await expect(adapter.listAccounts(managementConn(WRONG_MANAGEMENT_KEY, fetchFn, T0))).rejects.toThrow(/401/);
    // The refused key is held: a second read sends nothing (the router's lock-out guard is untouched).
    await expect(adapter.listAccounts(managementConn(WRONG_MANAGEMENT_KEY, fetchFn, T0 + 1_000))).rejects.toThrow(
      /401/,
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // Example Org's failure: chat through the client key refused inside Arc with "(management_held)".
    const chat = chatThroughA6(T0 + 2_000);
    expect(chat.ok ? "sent" : chat.message).toBe("sent");
    if (chat.ok && chat.mode === "virtual") {
      expect(chat.wireModelId).toBe("a6/claude-haiku-5-5");
    }

    // The hold is reported, for the card, and is not the connection's health.
    expect(adapter.connectionHealth("cliproxy:default", T0 + 1_000)).toEqual({ healthy: true });
    expect(adapter.managementHold?.("cliproxy:default", T0 + 1_000)?.until).toBeGreaterThan(T0 + 60 * 60 * 1000);

    // Account choice and the fallback ladder do not count the account as unreachable either.
    const s = store();
    expect(isVirtualConnectionUnreachable(s, A6, T0 + 2_000).unreachable).toBe(false);
    expect(isProfileUnavailableForModel(s, A6, "claude-haiku-5-5", T0 + 2_000)).toBe(false);
  });

  it("clears the connection's hold once the right key reads, with no restart and no disconnect", async () => {
    const adapter = getVirtualAccountAdapter("cliproxy")!;
    const fetchFn = routerFetch();

    await expect(adapter.listAccounts(managementConn(WRONG_MANAGEMENT_KEY, fetchFn, T0))).rejects.toThrow(/401/);

    // The operator links the right key; the next read (sync or usage) gets a 200. Nothing is restarted or
    // disconnected: the module-level state is exactly what an in-process restart (SIGUSR1) keeps.
    await expect(adapter.listAccounts(managementConn(RIGHT_MANAGEMENT_KEY, fetchFn, T0 + 60_000))).resolves.toEqual([]);

    expect(adapter.managementHold?.("cliproxy:default", T0 + 60_000)).toBeUndefined();
    expect(adapter.connectionHealth("cliproxy:default", T0 + 60_000)).toEqual({ healthy: true });
    expect(chatThroughA6(T0 + 61_000).ok).toBe(true);
  });

  it("still fails closed while the router itself is unreachable", () => {
    const first = chatThroughA6(T0);
    expect(first.ok).toBe(true);
    if (first.ok && first.mode === "virtual") {
      expect(
        first.classifyError({ networkError: true, message: "connect ECONNREFUSED 127.0.0.1:8317", now: T0 }).kind,
      ).toBe("connection_unreachable");
    }
    const during = chatThroughA6(T0 + 5_000);
    expect(during.ok).toBe(false);
    if (!during.ok) {
      expect(during.reason).toBe("connection_unhealthy");
    }
  });
});
