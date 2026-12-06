import { describe, expect, it } from "vitest";
import type { VirtualAccountSnapshot } from "../providers/virtual-account-adapter.js";
import { applyAdapterAccountsToStore } from "./adapter-sync.js";
import type { AuthProfileStore, VirtualAccountCredential } from "./types.js";

// A vendor suspension Arc recorded (`disabledReason: "suspended"`) must lift by itself the moment the router reports
// the account active again: an appeal won, or the operator re-enabled it in the router. No cooldowns.clear.

const KEY_REF = { source: "vault" as const, provider: "player-one" as const, id: "item-cliproxy-client" };
const NOW = Date.parse("2026-12-06T09:40:00Z");
const PROFILE = "google-antigravity:via:cliproxy:a8";
const APPEAL = "https://antigravity.google.com/appeal";

function antigravitySnapshot(display: VirtualAccountSnapshot["display"]): VirtualAccountSnapshot {
  return {
    provider: "google-antigravity",
    accountKind: "subscription",
    ref: "a1b2c3d4e5f60718",
    prefix: "a8",
    servedModels: ["gemini-4-neon-xhigh", "gemini-4-carbon"],
    servedKinds: ["chat"],
    display,
    label: "CLIProxyAPI",
    observedAt: NOW,
  };
}

function storeWithSuspendedD2(
  reason: "suspended" | "auth_permanent" = "suspended",
  lastDisplay: VirtualAccountSnapshot["display"] = { status: "disabled_upstream", suspension: { appealUrl: APPEAL } },
): AuthProfileStore {
  const store: AuthProfileStore = {
    version: 1,
    profiles: { "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF } },
  };
  applyAdapterAccountsToStore(store, {
    adapterId: "cliproxy",
    provider: "cliproxy",
    snapshots: [antigravitySnapshot(lastDisplay)],
    now: NOW,
  });
  store.usageStats = {
    [PROFILE]: {
      errorCount: 1,
      cooldownUntil: NOW + 30_000,
      disabledUntil: NOW + 5 * 60 * 60 * 1000,
      disabledReason: reason,
      failureCounts: { [reason]: 1, rate_limit: 2 },
      usageCooldownUntil: NOW + 60_000,
    },
  };
  return store;
}

describe("adapter-sync: vendor suspension follows the router", () => {
  it("carries the router's suspension and appeal link onto the account while the router has it off", () => {
    const store = storeWithSuspendedD2();
    const cred = store.profiles[PROFILE] as VirtualAccountCredential;
    expect(cred.display?.status).toBe("disabled_upstream");
    expect(cred.display?.suspension).toEqual({ appealUrl: APPEAL });
  });

  it("keeps Arc's suspended disable while the router still reports the account off", () => {
    const store = storeWithSuspendedD2();
    applyAdapterAccountsToStore(store, {
      adapterId: "cliproxy",
      provider: "cliproxy",
      snapshots: [antigravitySnapshot({ status: "disabled_upstream", suspension: { appealUrl: APPEAL } })],
      now: NOW + 60_000,
    });
    expect(store.usageStats?.[PROFILE]?.disabledReason).toBe("suspended");
  });

  it("lifts the suspended disable and drops the appeal link once the router reports the account active", () => {
    const store = storeWithSuspendedD2();
    const res = applyAdapterAccountsToStore(store, {
      adapterId: "cliproxy",
      provider: "cliproxy",
      snapshots: [antigravitySnapshot({ status: "active" })],
      now: NOW + 60_000,
    });
    expect(res.changed).toBe(true);
    const stats = store.usageStats?.[PROFILE];
    expect(stats?.disabledReason).toBeUndefined();
    expect(stats?.disabledUntil).toBeUndefined();
    // Only the suspension's own fields go (#997 review P3-1): other counts, the transient cooldown, the error count
    // and the usage cooldown stay.
    expect(stats?.failureCounts).toEqual({ rate_limit: 2 });
    expect(stats?.cooldownUntil).toBe(NOW + 30_000);
    expect(stats?.errorCount).toBe(1);
    expect(stats?.usageCooldownUntil).toBe(NOW + 60_000);
    expect((store.profiles[PROFILE] as VirtualAccountCredential).display?.suspension).toBeUndefined();
  });

  it("does not lift on a sync that was already active: only the router's change from off to on ends it", () => {
    // A router that never switches a suspended account off would otherwise clear Arc's suspension every sync.
    const store = storeWithSuspendedD2("suspended", { status: "active" });
    applyAdapterAccountsToStore(store, {
      adapterId: "cliproxy",
      provider: "cliproxy",
      snapshots: [antigravitySnapshot({ status: "active" })],
      now: NOW + 60_000,
    });
    expect(store.usageStats?.[PROFILE]?.disabledReason).toBe("suspended");
  });

  it("leaves any other failure disable alone when the router reports the account active", () => {
    const store = storeWithSuspendedD2("auth_permanent");
    applyAdapterAccountsToStore(store, {
      adapterId: "cliproxy",
      provider: "cliproxy",
      snapshots: [antigravitySnapshot({ status: "active" })],
      now: NOW + 60_000,
    });
    expect(store.usageStats?.[PROFILE]?.disabledReason).toBe("auth_permanent");
  });
});
