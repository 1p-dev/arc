// The 6 Dec 2026 outage, in a store (T-1206): a router refused Arc's key (401) for two accounts behind it, a third
// account behind the same router was on its weekly limit, and a direct account was cooling after errors. The old
// sentence said "All 2 Claude accounts (…) hit their usage limit" and named only the limited one(s). Each account is
// now named once, by its plain name, under its real state.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AdapterConnectionHealth,
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../providers/virtual-account-adapter.js";
import { runInTurnUseScope } from "../turn-use-scope.js";
import type { AuthProfileStore, VirtualAccountCredential } from "./types.js";
import { describeUnavailableAccounts } from "./unavailable-accounts.js";

// 2023-11-14 22:13:20 UTC. Every reader below is given this clock, so the fixture cannot expire.
const NOW = 1_700_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let health: AdapterConnectionHealth = { healthy: true };

function routerAccount(prefix: string, name: string): VirtualAccountCredential {
  return {
    type: "api_key",
    provider: "anthropic",
    key: "router-client-key", // secret-scan-ok: inert fixture
    accountKind: "subscription",
    servedModels: ["claude-opus-5-5"],
    servedKinds: ["chat"],
    metadata: { displayName: name },
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix,
      ref: `idx-${prefix}`,
      label: "CLIProxyAPI",
    },
  };
}

function outageStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:via:cliproxy:a3": routerAccount("a3", "D1"),
      "anthropic:via:cliproxy:a5": routerAccount("a5", "Studio"),
      "anthropic:via:cliproxy:a7": routerAccount("a7", "Home"),
      "anthropic:work": { type: "api_key", provider: "anthropic", key: "k", metadata: { displayName: "Work" } }, // secret-scan-ok: inert fixture
    },
    usageStats: {
      "anthropic:via:cliproxy:a3": { usageCooldownUntil: NOW + 2 * HOUR, usageCooldownReason: "weekly-limit" },
      "anthropic:work": { cooldownUntil: NOW + 5 * MINUTE, failureCounts: { overloaded: 1 } },
    },
  };
}

const ALL = ["anthropic:via:cliproxy:a3", "anthropic:via:cliproxy:a5", "anthropic:via:cliproxy:a7", "anthropic:work"];

beforeEach(() => {
  clearVirtualAccountAdaptersForTests();
  registerVirtualAccountAdapter({
    id: "cliproxy",
    listAccounts: async () => [],
    nameAccounts: async () => ({ ok: true, results: [] }),
    prepareRequest: () => null,
    fetchAccountUsage: async () => ({ provider: "anthropic", displayName: "Claude", windows: [] }),
    classifyError: () => ({
      kind: "upstream_error",
      retryable: false,
      reason: "test",
      trace: { connectionProfileId: "cliproxy:default" },
    }),
    connectionHealth: () => health,
  });
});

afterEach(() => {
  health = { healthy: true };
  clearVirtualAccountAdaptersForTests();
});

describe("describeUnavailableAccounts", () => {
  it("names the router's 401 first, then the limited and the cooling account, each by its plain name", () => {
    health = {
      healthy: false,
      reason: "connection_unreachable",
      until: NOW + 20_000,
      detail: "router_client_key_rejected",
      clientKeyRejected: { status: 401 },
    };
    const result = describeUnavailableAccounts({
      store: outageStore(),
      profileIds: ALL,
      providerLabel: "Claude",
      modelId: "claude-opus-5-5",
      now: NOW,
    });
    expect(result.message).toBe(
      "CLIProxyAPI rejected Arc's key (401), so 2 Claude accounts (Studio · via CLIProxyAPI, Home · via CLIProxyAPI) " +
        "fail auth through it until the key is fixed under Admin → Accounts; waiting will not help. " +
        "Your Claude account (D1 · via CLIProxyAPI) hit its weekly usage limit; it is usable again in about 2 hours (00:13 UTC). " +
        "Your Claude account (Work) is cooling down after failed requests until 22:18 UTC.",
    );
    expect(result.keyRejectedRouters).toEqual(["CLIProxyAPI"]);
    // No ids reach the person, and the limited account is not "All" of them.
    expect(result.message).not.toMatch(/anthropic:|\ba[357]\b|All /);
  });

  // T-1207 Done Gate: these sentences name the operator's accounts, routers and Admin → Accounts, so an outsider's turn
  // gets none of them (the caller keeps its generic copy); the operator's own turn keeps every word.
  it("gives an outsider's turn no sentence and no router, passed or held by the run; the operator's turn keeps them", async () => {
    health = {
      healthy: false,
      reason: "connection_unreachable",
      until: NOW + 20_000,
      detail: "router_client_key_rejected",
      clientKeyRejected: { status: 401 },
    };
    const ask = (turn?: { outside: boolean; unattended: boolean }) =>
      describeUnavailableAccounts({
        store: outageStore(),
        profileIds: ALL,
        providerLabel: "Claude",
        modelId: "claude-opus-5-5",
        now: NOW,
        ...(turn ? { turn } : {}),
      });
    expect(ask({ outside: true, unattended: false })).toEqual({ message: null, keyRejectedRouters: [] });
    await runInTurnUseScope({ outside: true, unattended: false }, async () => {
      expect(ask()).toEqual({ message: null, keyRejectedRouters: [] });
    });
    const operators = ask({ outside: false, unattended: false });
    expect(operators.message).toMatch(/Your Claude account \(Work\)/);
    expect(operators.keyRejectedRouters).toEqual(["CLIProxyAPI"]);
  });

  it("says the router could not be reached, and when Arc tries again, when it did not answer at all", () => {
    health = { healthy: false, reason: "connection_unreachable", until: NOW + 20_000, detail: "transport_error" };
    const result = describeUnavailableAccounts({
      store: outageStore(),
      profileIds: ["anthropic:via:cliproxy:a5"],
      providerLabel: "Claude",
      now: NOW,
    });
    expect(result.message).toBe(
      "CLIProxyAPI could not be reached for your Claude account (Studio · via CLIProxyAPI); Arc tries again after 22:13 UTC.",
    );
    expect(result.keyRejectedRouters).toEqual([]);
  });

  it("keeps the old sentence, with All, when every account is only limited", () => {
    const store = outageStore();
    store.usageStats = {
      "anthropic:via:cliproxy:a3": { usageCooldownUntil: NOW + 2 * HOUR, usageCooldownReason: "weekly-limit" },
      "anthropic:via:cliproxy:a5": { usageCooldownUntil: NOW + 3 * HOUR, usageCooldownReason: "weekly-limit" },
    };
    const result = describeUnavailableAccounts({
      store,
      profileIds: ["anthropic:via:cliproxy:a3", "anthropic:via:cliproxy:a5"],
      providerLabel: "Claude",
      now: NOW,
    });
    expect(result.message).toBe(
      "All 2 Claude accounts (D1 · via CLIProxyAPI, Studio · via CLIProxyAPI) hit their usage limits; " +
        "the first is usable again in about 2 hours (00:13 UTC).",
    );
  });

  it("returns null when no account holds a state it can name", () => {
    expect(
      describeUnavailableAccounts({
        store: outageStore(),
        profileIds: ["anthropic:via:cliproxy:a5"],
        providerLabel: "Claude",
        now: NOW,
      }).message,
    ).toBeNull();
  });
});
