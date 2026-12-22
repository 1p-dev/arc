import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCliProxyVirtualAccountAdapter } from "../../../extensions/cliproxy/src/virtual-account-adapter.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../providers/virtual-account-adapter.js";
import {
  accountUnusableNowReason,
  resolveAuthProfileOrder,
  resolveAuthProfileOrderForUse,
  resolveUsableAuthProfileOrder,
} from "./order.js";
import {
  partitionRoutableProfiles,
  planCoverage,
  profileRoutabilityOfKind,
  providerRoutability,
  resolveProviderAccountRoutability,
} from "./routability.js";
import type { AuthProfileStore } from "./types.js";

// Use in Arc (T-1206, 03 rows 1, 3, 10, 11): an account off in Arc leaves every account choice, named or pinned or
// not, through the one decider the order and the place readers ask.

const OFF = { allowed: false, by: "operator", at: "2026-12-06T17:00:00.000Z" };

function store(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "groq:off": { type: "api_key", provider: "groq", key: "test-off" }, // secret-scan-ok
      "groq:on": { type: "api_key", provider: "groq", key: "test-on" }, // secret-scan-ok
    },
    order: { groq: ["groq:off", "groq:on"] },
    arcUse: { "groq:off": OFF },
  };
}

describe("an account off in Arc leaves every order", () => {
  it("the plain order, a preferred account and a named pin", () => {
    const held = store();
    expect(resolveAuthProfileOrder({ store: held, provider: "groq" })).toEqual(["groq:on"]);
    expect(resolveAuthProfileOrder({ store: held, provider: "groq", preferredProfile: "groq:off" })).toEqual([
      "groq:on",
    ]);
    expect(
      resolveAuthProfileOrderForUse({ store: held, provider: "groq", routableFor: "chat", named: ["groq:off"] }).order,
    ).toEqual(["groq:on"]);
  });

  it("a harness's own list and a payer-affinity allowlist", () => {
    const held = store();
    expect(resolveAuthProfileOrder({ store: held, provider: "groq", listed: ["groq:off", "groq:on"] })).toEqual([
      "groq:on",
    ]);
    expect(resolveAuthProfileOrder({ store: held, provider: "groq", allowedProfiles: ["groq:off"] })).toEqual([]);
  });

  it("the partition drops it even when named", () => {
    const held = store();
    const partition = partitionRoutableProfiles({
      store: held,
      provider: "groq",
      kind: "image-description",
      order: ["groq:off", "groq:on"],
      named: ["groq:off"],
    });
    expect(partition.routable).toEqual(["groq:on"]);
  });

  it("a provider whose every account is off is no provider with nothing to judge", () => {
    const held: AuthProfileStore = { ...store(), arcUse: { "groq:off": OFF, "groq:on": OFF } };
    const answer = providerRoutability({ store: held, provider: "groq", kind: "chat" });
    expect(answer).toMatchObject({ routable: false, notUsedInArc: true, canBill: true });
    expect(profileRoutabilityOfKind({ store: held, profileId: "groq:off", kind: "chat" })).toMatchObject({
      routable: false,
      notUsedInArc: true,
    });
    expect(resolveAuthProfileOrder({ store: held, provider: "groq" })).toEqual([]);
  });

  it("an account switched back on returns", () => {
    const held: AuthProfileStore = {
      ...store(),
      arcUse: { "groq:off": { ...OFF, allowed: true } },
    };
    expect(resolveAuthProfileOrder({ store: held, provider: "groq" })).toEqual(["groq:off", "groq:on"]);
  });
});

function routerCopy(prefix: string, status?: "active" | "disabled_upstream"): AuthProfileStore["profiles"][string] {
  return {
    type: "api_key",
    provider: "anthropic",
    key: "router-client-key", // secret-scan-ok: inert fixture
    accountKind: "subscription",
    servedModels: ["claude-opus-5-5"],
    servedKinds: ["chat"],
    ...(status ? { display: { status } } : {}),
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix,
      ref: `claude-${prefix}.json`,
      label: "CLIProxyAPI",
    },
  };
}

describe("a router copy paused in its router (disabled_upstream) leaves every shared order and routability path", () => {
  beforeEach(() => {
    registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
  });

  afterEach(() => {
    clearVirtualAccountAdaptersForTests();
  });

  const A1 = "anthropic:via:cliproxy:a1";
  const A4 = "anthropic:via:cliproxy:a4";

  function routerStore(a4Status: "active" | "disabled_upstream" = "disabled_upstream"): AuthProfileStore {
    return {
      version: 1,
      profiles: {
        [A4]: routerCopy("a4", a4Status),
        [A1]: routerCopy("a1", "active"),
      },
      order: { anthropic: [A4, A1] },
    };
  }

  it("drops disabled_upstream from plain order, preferredProfile, named pin, listed, and allowedProfiles", () => {
    const held = routerStore("disabled_upstream");
    expect(resolveAuthProfileOrder({ store: held, provider: "anthropic" })).toEqual([A1]);
    expect(resolveAuthProfileOrder({ store: held, provider: "anthropic", preferredProfile: A4 })).toEqual([A1]);
    expect(
      resolveAuthProfileOrderForUse({ store: held, provider: "anthropic", routableFor: "chat", named: [A4] }).order,
    ).toEqual([A1]);
    expect(resolveAuthProfileOrder({ store: held, provider: "anthropic", listed: [A4, A1] })).toEqual([A1]);
    expect(resolveAuthProfileOrder({ store: held, provider: "anthropic", allowedProfiles: [A4] })).toEqual([]);
  });

  it("drops disabled_upstream from resolveProviderAccountRoutability, partitionRoutableProfiles, profileRoutabilityOfKind, and planCoverage", () => {
    const held = routerStore("disabled_upstream");
    const verdicts = resolveProviderAccountRoutability({ store: held, provider: "anthropic", kind: "chat" });
    expect([...verdicts.keys()]).toEqual([A1]);

    const partition = partitionRoutableProfiles({
      store: held,
      provider: "anthropic",
      kind: "chat",
      order: [A4, A1],
      named: [A4],
    });
    expect(partition.routable).toEqual([A1]);

    expect(profileRoutabilityOfKind({ store: held, profileId: A4, kind: "chat" })).toMatchObject({
      routable: false,
      reason: "placed_not_routable",
    });
    expect(profileRoutabilityOfKind({ store: held, profileId: A4, kind: "chat" })?.notUsedInArc).toBeUndefined();

    const coverage = planCoverage({ store: held });
    expect(coverage.get("chat")).toEqual([A1]);
  });

  it("fails closed in providerRoutability when every account of the provider is paused in its router", () => {
    const held: AuthProfileStore = {
      version: 1,
      profiles: { [A4]: routerCopy("a4", "disabled_upstream") },
    };
    const answer = providerRoutability({ store: held, provider: "anthropic", kind: "chat" });
    expect(answer).toEqual({
      routable: false,
      reason: "placed_not_routable",
      keptOut: [],
      canBill: true,
    });
  });

  it("returns to every path once resumed in the router", () => {
    const held = routerStore("active");
    expect(resolveAuthProfileOrder({ store: held, provider: "anthropic" })).toEqual([A4, A1]);
  });

  it("resolveUsableAuthProfileOrder and accountUnusableNowReason classify every stop consistently", () => {
    const now = Date.now();
    const future = now + 60 * 60_000;
    const held: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:off-arc": { type: "api_key", provider: "anthropic", key: "k1" }, // secret-scan-ok
        [A4]: routerCopy("a4", "disabled_upstream"),
        "anthropic:op-off": { type: "api_key", provider: "anthropic", key: "k2" }, // secret-scan-ok
        "anthropic:suspended": { type: "api_key", provider: "anthropic", key: "k3" }, // secret-scan-ok
        "anthropic:cooling": { type: "api_key", provider: "anthropic", key: "k4" }, // secret-scan-ok
        "anthropic:model-cooled": { type: "api_key", provider: "anthropic", key: "k5" }, // secret-scan-ok
        [A1]: routerCopy("a1", "active"),
      },
      order: {
        anthropic: [
          "anthropic:off-arc",
          A4,
          "anthropic:op-off",
          "anthropic:suspended",
          "anthropic:cooling",
          "anthropic:model-cooled",
          A1,
        ],
      },
      arcUse: { "anthropic:off-arc": OFF },
      operatorDisabled: { "anthropic:op-off": { setAt: now - 1_000 } },
      usageStats: {
        "anthropic:suspended": { disabledReason: "suspended", disabledUntil: future, errorCount: 1 },
        "anthropic:cooling": { usageCooldownUntil: future, usageCooldownReason: "5h-limit", errorCount: 1 },
        "anthropic:model-cooled": {
          modelCooldowns: { "claude-opus-5-5": { until: future, reason: "model_cooldown" } },
        },
      },
    };
    expect(accountUnusableNowReason(held, "anthropic:off-arc", now)).toBe("not_used_in_arc");
    expect(accountUnusableNowReason(held, A4, now)).toBe("paused_in_router");
    expect(accountUnusableNowReason(held, "anthropic:op-off", now)).toBe("turned_off");
    expect(accountUnusableNowReason(held, "anthropic:suspended", now)).toBe("suspended");
    expect(accountUnusableNowReason(held, "anthropic:cooling", now)).toBe("cooling_down");
    expect(accountUnusableNowReason(held, "anthropic:model-cooled", now)).toBeUndefined();
    expect(accountUnusableNowReason(held, A1, now)).toBeUndefined();

    expect(resolveUsableAuthProfileOrder({ store: held, provider: "anthropic", ignorePoolFence: true, now })).toEqual([
      "anthropic:model-cooled",
      A1,
    ]);
  });
});
