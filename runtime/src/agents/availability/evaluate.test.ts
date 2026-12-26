import { afterEach, describe, expect, it } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import {
  AVAILABILITY_REASON_CODES,
  type AvailabilityReasonCode,
  registerAvailabilityFaultHook,
} from "../../canon/availability-verdict.js";
import { clearModelAccountRefusals, noteModelRefusedByAccount } from "../../canon/model-account-refusal.js";
import { ROUTING_KINDS, type RoutingKind } from "../../canon/routing-kinds.js";
import type { AuthProfileStore, VirtualAccountCredential } from "../auth-profiles/types.js";
import type { AccountPool } from "../routing/pools-store.js";
import { evaluateAvailability, type EvaluateAvailabilityDeps } from "./evaluate.js";

const NOW = Date.parse("2026-12-04T00:00:00Z");

function makeVirtualCred(overrides: Partial<VirtualAccountCredential> = {}): VirtualAccountCredential {
  return {
    type: "api_key",
    provider: "anthropic",
    key: "test-router-client-key", // secret-scan-ok: inert fixture
    accountKind: "subscription",
    servedModels: ["claude-opus-5-5", "claude-sonnet-5-5"],
    servedKinds: ["chat", "image-description", "pdf-reading"],
    display: { plan: "max", status: "active" },
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: "a1",
      ref: "auth_1",
      label: "CLIProxyAPI",
    },
    ...overrides,
  };
}

function makePool(overrides: Partial<AccountPool> = {}): AccountPool {
  return {
    id: "default",
    name: "Default Pool",
    isDefault: true,
    accountOrder: [],
    strategy: { kind: "inherit" },
    ...overrides,
  };
}

function emptyDeps(overrides: Partial<EvaluateAvailabilityDeps> = {}): EvaluateAvailabilityDeps {
  return {
    providers: [],
    readPool: () => undefined,
    readLegacyProviderOrder: () => [],
    ignoredModelKeys: new Set(),
    modelSwitches: { allowed: [], blocked: [], off: [] },
    getAdapter: () => ({ connectionHealth: () => ({ healthy: true }) }),
    now: () => NOW,
    ...overrides,
  };
}

describe("agents/availability/evaluateAvailability", () => {
  afterEach(() => {
    registerAvailabilityFaultHook(null);
    clearModelAccountRefusals();
  });

  it("evaluates all 13 canon RoutingKinds, including call-listening and realtime mapping onto live-voice use", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:via:cliproxy:a1": makeVirtualCred({
          provider: "openai",
          accountKind: "subscription",
          servedModels: ["omni-model"],
          servedKinds: [...ROUTING_KINDS],
        }),
      },
    };
    for (const kind of ROUTING_KINDS) {
      const verdict = evaluateAvailability(
        {
          kind,
          modelRef: { provider: "openai", model: "omni-model" },
          caller: "automatic",
          now: NOW,
        },
        emptyDeps({ store }),
      );
      expect(verdict.reason).toBe("ready");
      expect(verdict.automatic).toBe(true);
      expect(verdict.readyProfiles).toEqual(["openai:via:cliproxy:a1"]);
    }

    // Account placed not_routable for `live-voice` governs both `call-listening` and `realtime` via `accountUseOf`.
    const voiceHeldStore: AuthProfileStore = {
      version: 1,
      profiles: store.profiles,
      accountKindPlaces: {
        "openai:via:cliproxy:a1": {
          places: { "live-voice": "not_routable" },
        },
      },
    };
    for (const callKind of ["live-voice", "call-listening", "realtime"] as const) {
      const verdict = evaluateAvailability(
        {
          kind: callKind,
          modelRef: { provider: "openai", model: "omni-model" },
          caller: "automatic",
          now: NOW,
        },
        emptyDeps({ store: voiceHeldStore }),
      );
      expect(verdict.reason).toBe("only_when_picked_account");
      expect(verdict.automatic).toBe(false);
      expect(verdict.pickable).toBe(true);
      expect(verdict.canBill).toBe(false);
    }
  });

  it("reproduces every AvailabilityReasonCode end to end through evaluateAvailability", () => {
    const seen = new Set<AvailabilityReasonCode>();
    const record = (code: AvailabilityReasonCode, expected: AvailabilityReasonCode) => {
      expect(code).toBe(expected);
      seen.add(code);
    };

    const baseStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:via:cliproxy:a1": makeVirtualCred(),
      },
    };

    // 1. ready
    record(
      evaluateAvailability(
        { kind: "chat", modelRef: { provider: "anthropic", model: "claude-opus-5-5" }, caller: "automatic", now: NOW },
        emptyDeps({ store: baseStore }),
      ).reason,
      "ready",
    );

    // 2. only_when_picked_account
    record(
      evaluateAvailability(
        { kind: "chat", modelRef: { provider: "anthropic", model: "claude-opus-5-5" }, caller: "automatic", now: NOW },
        emptyDeps({
          store: { ...baseStore, accountPlace: { "anthropic:via:cliproxy:a1": "not_routable" } },
        }),
      ).reason,
      "only_when_picked_account",
    );

    // 3. only_when_picked_model
    record(
      evaluateAvailability(
        { kind: "chat", modelRef: { provider: "anthropic", model: "claude-opus-5-5" }, caller: "automatic", now: NOW },
        emptyDeps({
          store: baseStore,
          modelSwitches: { allowed: [], blocked: ["anthropic/claude-opus-5-5"], off: [] },
        }),
      ).reason,
      "only_when_picked_model",
    );

    // 4. disabled_provider
    record(
      evaluateAvailability(
        { kind: "chat", modelRef: { provider: "anthropic", model: "claude-opus-5-5" }, caller: "automatic", now: NOW },
        emptyDeps({ store: baseStore, providers: [{ id: "anthropic", enabled: false }] }),
      ).reason,
      "disabled_provider",
    );

    // 5. disabled_account
    record(
      evaluateAvailability(
        { kind: "chat", modelRef: { provider: "anthropic", model: "claude-opus-5-5" }, caller: "automatic", now: NOW },
        emptyDeps({
          store: {
            ...baseStore,
            operatorDisabled: { "anthropic:via:cliproxy:a1": { setAt: NOW - 10_000 } },
          },
        }),
      ).reason,
      "disabled_account",
    );

    // 6. disabled_upstream
    record(
      evaluateAvailability(
        { kind: "chat", modelRef: { provider: "anthropic", model: "claude-opus-5-5" }, caller: "automatic", now: NOW },
        emptyDeps({
          store: {
            version: 1,
            profiles: {
              "anthropic:via:cliproxy:a1": makeVirtualCred({
                display: { plan: "max", status: "disabled_upstream" },
              }),
            },
          },
        }),
      ).reason,
      "disabled_upstream",
    );

    // 7. disabled_model_for_kind (also verifies in-plan switched-off canBill === false)
    const modelOff = evaluateAvailability(
      { kind: "chat", modelRef: { provider: "anthropic", model: "claude-opus-5-5" }, caller: "agent", now: NOW },
      emptyDeps({
        store: baseStore,
        modelSwitches: { allowed: [], blocked: [], off: ["anthropic/claude-opus-5-5"] },
        modelLabel: "Claude Opus 5.5",
      }),
    );
    record(modelOff.reason, "disabled_model_for_kind");
    expect(modelOff.canBill).toBe(false);
    expect(modelOff.billingPhrase).toBe("in_your_plan");
    expect(modelOff.explanation.toLowerCase()).not.toContain("bill");
    expect(modelOff.explanation.toLowerCase()).not.toContain("pay per use");

    // 8. disabled_capability_for_pool
    const studioPool = makePool({
      id: "studio",
      name: "Studio Pool",
      isDefault: false,
      accountOrder: ["anthropic:via:cliproxy:a1"],
      disabledKinds: { "image-description": true },
    });
    record(
      evaluateAvailability(
        {
          kind: "image-description",
          modelRef: { provider: "anthropic", model: "claude-opus-5-5" },
          poolId: "studio",
          caller: "automatic",
          now: NOW,
        },
        emptyDeps({
          store: baseStore,
          readPool: (id) => (id === "studio" ? studioPool : makePool()),
        }),
      ).reason,
      "disabled_capability_for_pool",
    );

    // 9. not_in_pool
    const otherPool = makePool({
      id: "client-x",
      name: "Client X",
      isDefault: false,
      accountOrder: ["openai:other"],
    });
    record(
      evaluateAvailability(
        {
          kind: "chat",
          modelRef: { provider: "anthropic", model: "claude-opus-5-5" },
          poolId: "client-x",
          caller: "automatic",
          now: NOW,
        },
        emptyDeps({
          store: baseStore,
          readPool: (id) => (id === "client-x" ? otherPool : makePool()),
        }),
      ).reason,
      "not_in_pool",
    );

    // 10. model_not_served_by_account
    record(
      evaluateAvailability(
        { kind: "chat", modelRef: { provider: "anthropic", model: "claude-haiku-5-5" }, caller: "automatic", now: NOW },
        emptyDeps({ store: baseStore }),
      ).reason,
      "model_not_served_by_account",
    );

    // 11. billing_hold (API key with stepOpenAt held for operator consent)
    const heldApiStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:via:cliproxy:a2": makeVirtualCred({
          accountKind: "api",
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a2",
            ref: "auth_2",
            label: "CLIProxyAPI",
          },
        }),
      },
      accountPlace: { "anthropic:via:cliproxy:a2": "not_routable" },
      accountKindPlaces: { "anthropic:via:cliproxy:a2": { stepOpenAt: NOW - 1_000 } },
    };
    const billingHold = evaluateAvailability(
      { kind: "chat", modelRef: { provider: "anthropic", model: "claude-opus-5-5" }, caller: "automatic", now: NOW },
      emptyDeps({ store: heldApiStore }),
    );
    record(billingHold.reason, "billing_hold");
    expect(billingHold.canBill).toBe(true);
    expect(billingHold.billingPhrase).toBe("pay_per_use");

    // 12. cooldown_account_model
    const modelCooldownStore: AuthProfileStore = {
      ...baseStore,
      usageStats: {
        "anthropic:via:cliproxy:a1": {
          modelCooldowns: {
            "claude-opus-5-5": { until: NOW + 45_000, reason: "account_model_cooldown" },
          },
        },
      },
    };
    record(
      evaluateAvailability(
        { kind: "chat", modelRef: { provider: "anthropic", model: "claude-opus-5-5" }, caller: "automatic", now: NOW },
        emptyDeps({ store: modelCooldownStore }),
      ).reason,
      "cooldown_account_model",
    );

    // 13. cooldown_account
    const accountCooldownStore: AuthProfileStore = {
      ...baseStore,
      usageStats: {
        "anthropic:via:cliproxy:a1": {
          usageCooldownUntil: NOW + 300_000,
          usageCooldownReason: "5h-limit",
        },
      },
    };
    record(
      evaluateAvailability(
        { kind: "chat", modelRef: { provider: "anthropic", model: "claude-opus-5-5" }, caller: "automatic", now: NOW },
        emptyDeps({ store: accountCooldownStore }),
      ).reason,
      "cooldown_account",
    );

    // 14. connection_unreachable (20 s connection hold)
    record(
      evaluateAvailability(
        { kind: "chat", modelRef: { provider: "anthropic", model: "claude-opus-5-5" }, caller: "automatic", now: NOW },
        emptyDeps({
          store: baseStore,
          getAdapter: (id) =>
            id === "cliproxy"
              ? {
                  connectionHealth: () => ({
                    healthy: false,
                    reason: "connection_unreachable",
                    until: NOW + 20_000,
                  }),
                }
              : undefined,
        }),
      ).reason,
      "connection_unreachable",
    );

    // 15. auth_expired
    record(
      evaluateAvailability(
        { kind: "chat", modelRef: { provider: "anthropic", model: "claude-opus-5-5" }, caller: "automatic", now: NOW },
        emptyDeps({
          store: {
            version: 1,
            profiles: {
              "anthropic:via:cliproxy:a1": makeVirtualCred({
                display: { plan: "max", status: "sign_in_failed" },
              }),
            },
          },
        }),
      ).reason,
      "auth_expired",
    );

    // 16. extension_not_installed (adapter or direct extension absent)
    record(
      evaluateAvailability(
        { kind: "chat", modelRef: { provider: "anthropic", model: "claude-opus-5-5" }, caller: "automatic", now: NOW },
        emptyDeps({ store: baseStore, getAdapter: () => undefined, isExtensionInstalled: () => false }),
      ).reason,
      "extension_not_installed",
    );

    // 17. not_connected
    record(
      evaluateAvailability(
        { kind: "chat", modelRef: { provider: "anthropic", model: "claude-opus-5-5" }, caller: "automatic", now: NOW },
        emptyDeps({ store: { version: 1, profiles: {} } }),
      ).reason,
      "not_connected",
    );

    // 18. not_used_in_arc: the account's "Use in Arc" is off (T-1206), for every caller, the operator's pick included.
    for (const caller of ["automatic", "agent", "operator"] as const) {
      const verdict = evaluateAvailability(
        { kind: "chat", modelRef: { provider: "anthropic", model: "claude-opus-5-5" }, caller, now: NOW },
        emptyDeps({
          store: {
            ...baseStore,
            arcUse: { "anthropic:via:cliproxy:a1": { allowed: false, by: "operator", at: "2026-12-06T17:00:00.000Z" } },
          },
        }),
      );
      expect(verdict.pickable).toBe(false);
      expect(verdict.readyProfiles).toEqual([]);
      record(verdict.reason, "not_used_in_arc");
    }

    // not_for_unattended and not_for_others are answered by the decider once step 7 of Use in Arc fills them.
    const notYetDecided = new Set<AvailabilityReasonCode>(["not_for_unattended", "not_for_others"]);
    expect([...seen].toSorted()).toEqual(
      [...AVAILABILITY_REASON_CODES].filter((code) => !notYetDecided.has(code)).toSorted(),
    );
  });

  it("enforces per-model cooldowns only for the cooled model and recovers automatically at expiry", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:via:cliproxy:a1": makeVirtualCred(),
      },
      usageStats: {
        "anthropic:via:cliproxy:a1": {
          modelCooldowns: {
            "claude-opus-5-5": { until: NOW + 60_000, reason: "account_model_cooldown" },
          },
        },
      },
    };

    // Opus is cooling at NOW
    const opusBefore = evaluateAvailability(
      { kind: "chat", modelRef: { provider: "anthropic", model: "claude-opus-5-5" }, caller: "automatic", now: NOW },
      emptyDeps({ store }),
    );
    expect(opusBefore.reason).toBe("cooldown_account_model");
    expect(opusBefore.enabled).toBe(true);
    expect(opusBefore.retryAt).toBe(NOW + 60_000);

    // Sonnet on the exact same account is unaffected and ready right now!
    const sonnetNow = evaluateAvailability(
      { kind: "chat", modelRef: { provider: "anthropic", model: "claude-sonnet-5-5" }, caller: "automatic", now: NOW },
      emptyDeps({ store }),
    );
    expect(sonnetNow.reason).toBe("ready");
    expect(sonnetNow.readyProfiles).toEqual(["anthropic:via:cliproxy:a1"]);

    // Opus recovers immediately once NOW reaches/passes retryAt
    const opusAfter = evaluateAvailability(
      {
        kind: "chat",
        modelRef: { provider: "anthropic", model: "claude-opus-5-5" },
        caller: "automatic",
        now: NOW + 60_000,
      },
      emptyDeps({ store }),
    );
    expect(opusAfter.reason).toBe("ready");
    expect(opusAfter.readyProfiles).toEqual(["anthropic:via:cliproxy:a1"]);
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "honors 20 s router connection hold without cooling sibling direct accounts, preserving flat pool order",
    () => {
      const store: AuthProfileStore = {
        version: 1,
        profiles: {
          "anthropic:via:cliproxy:a1": makeVirtualCred(),
          "anthropic:via:cliproxy:a2": makeVirtualCred({
            via: {
              adapter: "cliproxy",
              connectionProfileId: "cliproxy:default",
              prefix: "a2",
              ref: "auth_2",
              label: "CLIProxyAPI",
            },
          }),
          "anthropic:direct": {
            type: "oauth",
            provider: "anthropic",
            access: "test-oauth-access", // secret-scan-ok: inert fixture
            refresh: "test-oauth-refresh", // secret-scan-ok: inert fixture
            expires: NOW + 3_600_000,
          },
        },
      };

      const pool = makePool({
        accountOrder: ["anthropic:via:cliproxy:a2", "anthropic:direct", "anthropic:via:cliproxy:a1"],
      });

      // While healthy, readyProfiles strictly obeys the pool's flat interleaved order.
      const healthyVerdict = evaluateAvailability(
        { kind: "chat", modelRef: { provider: "anthropic", model: "claude-opus-5-5" }, caller: "automatic", now: NOW },
        emptyDeps({
          store,
          readPool: () => pool,
          getAdapter: () => ({ connectionHealth: () => ({ healthy: true }) }),
        }),
      );
      expect(healthyVerdict.reason).toBe("ready");
      expect(healthyVerdict.readyProfiles).toEqual([
        "anthropic:via:cliproxy:a2",
        "anthropic:direct",
        "anthropic:via:cliproxy:a1",
      ]);

      // When the router connection is in its 20 s hold, both virtual accounts report connection_unreachable
      // and the healthy direct account stays ready.
      const downVerdict = evaluateAvailability(
        { kind: "chat", modelRef: { provider: "anthropic", model: "claude-opus-5-5" }, caller: "automatic", now: NOW },
        emptyDeps({
          store,
          readPool: () => pool,
          getAdapter: (id) =>
            id === "cliproxy"
              ? {
                  connectionHealth: (_connId, ts) =>
                    (ts ?? NOW) < NOW + 20_000
                      ? { healthy: false, reason: "connection_unreachable", until: NOW + 20_000 }
                      : { healthy: true },
                }
              : undefined,
        }),
      );
      expect(downVerdict.reason).toBe("ready");
      expect(downVerdict.readyProfiles).toEqual(["anthropic:direct"]);
      expect(downVerdict.accounts).toEqual([
        {
          profileId: "anthropic:via:cliproxy:a2",
          status: "connection_unreachable",
          retryAt: NOW + 20_000,
          canBill: false,
        },
        { profileId: "anthropic:direct", status: "ready", canBill: false },
        {
          profileId: "anthropic:via:cliproxy:a1",
          status: "connection_unreachable",
          retryAt: NOW + 20_000,
          canBill: false,
        },
      ]);
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "falls back cleanly to Default Pool / legacy seeded order when account_pools is unseeded",
    () => {
      const store: AuthProfileStore = {
        version: 1,
        profiles: {
          "anthropic:first": {
            type: "oauth",
            provider: "anthropic",
            access: "test-access-1", // secret-scan-ok: inert fixture
            refresh: "test-refresh-1", // secret-scan-ok: inert fixture
            expires: NOW + 3_600_000,
          },
          "anthropic:second": {
            type: "oauth",
            provider: "anthropic",
            access: "test-access-2", // secret-scan-ok: inert fixture
            refresh: "test-refresh-2", // secret-scan-ok: inert fixture
            expires: NOW + 3_600_000,
          },
        },
        order: { anthropic: ["anthropic:second", "anthropic:first"] },
      };

      const verdict = evaluateAvailability(
        { kind: "chat", modelRef: { provider: "anthropic", model: "claude-opus-5-5" }, caller: "automatic", now: NOW },
        emptyDeps({
          store,
          readPool: () => undefined,
          readLegacyProviderOrder: () => ["anthropic"],
        }),
      );
      expect(verdict.reason).toBe("ready");
      expect(verdict.readyProfiles).toEqual(["anthropic:second", "anthropic:first"]);
    },
  );

  it("composes over canon/model-account-refusal and Class-P registerAvailabilityFaultHook", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai-codex:default": {
          type: "oauth",
          provider: "openai-codex",
          access: "test-access", // secret-scan-ok: inert fixture
          refresh: "test-refresh", // secret-scan-ok: inert fixture
          expires: NOW + 3_600_000,
        },
      },
    };

    noteModelRefusedByAccount({
      provider: "openai-codex",
      modelId: "gpt-6-pro",
      profileId: "openai-codex:default",
      now: NOW,
    });
    const refused = evaluateAvailability(
      { kind: "chat", modelRef: { provider: "openai-codex", model: "gpt-6-pro" }, caller: "automatic", now: NOW },
      emptyDeps({ store }),
    );
    expect(refused.reason).toBe("model_not_served_by_account");
    expect(refused.enabled).toBe(false);

    registerAvailabilityFaultHook(({ profileId }) =>
      profileId === "openai-codex:default" ? { state: "cooled", kind: "usage", until: NOW + 180_000 } : null,
    );
    const drilled = evaluateAvailability(
      { kind: "chat", modelRef: { provider: "openai-codex", model: "gpt-6-sol" }, caller: "automatic", now: NOW },
      emptyDeps({ store }),
    );
    expect(drilled.reason).toBe("cooldown_account");
    expect(drilled.retryAt).toBe(NOW + 180_000);
    expect(drilled.enabled).toBe(true);
  });

  it("treats operator-ignored in-plan models as disabled_model_for_kind with canBill: false", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:default": {
          type: "oauth",
          provider: "anthropic",
          access: "test-access", // secret-scan-ok: inert fixture
          refresh: "test-refresh", // secret-scan-ok: inert fixture
          expires: NOW + 3_600_000,
        },
      },
    };
    const verdict = evaluateAvailability(
      { kind: "chat", modelRef: { provider: "anthropic", model: "claude-opus-5-5" }, caller: "agent", now: NOW },
      emptyDeps({
        store,
        ignoredModelKeys: new Set(["anthropic/claude-opus-5-5"]),
        modelLabel: "Claude Opus 5.5",
      }),
    );
    expect(verdict.reason).toBe("disabled_model_for_kind");
    expect(verdict.enabled).toBe(false);
    expect(verdict.canBill).toBe(false);
    expect(verdict.billingPhrase).toBe("in_your_plan");
    expect(verdict.explanation.toLowerCase()).not.toContain("bill");
  });

  it("evaluates a single profileId point query cleanly including pool membership", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:via:cliproxy:a1": makeVirtualCred(),
        "anthropic:via:cliproxy:a2": makeVirtualCred({
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a2",
            ref: "auth_2",
            label: "CLIProxyAPI",
          },
        }),
      },
    };
    const studioPool = makePool({
      id: "studio",
      name: "Studio Pool",
      isDefault: false,
      accountOrder: ["anthropic:via:cliproxy:a1"],
    });

    const outOfPool = evaluateAvailability(
      {
        kind: "chat",
        modelRef: { provider: "anthropic", model: "claude-opus-5-5" },
        profileId: "anthropic:via:cliproxy:a2",
        poolId: "studio",
        caller: "automatic",
        now: NOW,
      },
      emptyDeps({ store, readPool: (id) => (id === "studio" ? studioPool : makePool()) }),
    );
    expect(outOfPool.reason).toBe("not_in_pool");
    expect(outOfPool.accounts).toEqual([
      { profileId: "anthropic:via:cliproxy:a2", status: "not_in_pool", canBill: false },
    ]);

    const inPool = evaluateAvailability(
      {
        kind: "chat",
        modelRef: { provider: "anthropic", model: "claude-opus-5-5" },
        profileId: "anthropic:via:cliproxy:a1",
        poolId: "studio",
        caller: "automatic",
        now: NOW,
      },
      emptyDeps({ store, readPool: (id) => (id === "studio" ? studioPool : makePool()) }),
    );
    expect(inPool.reason).toBe("ready");
    expect(inPool.readyProfiles).toEqual(["anthropic:via:cliproxy:a1"]);
  });

  it("evaluates non-chat kinds via servedKinds on virtual accounts", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai-codex:via:cliproxy:a6": makeVirtualCred({
          provider: "openai-codex",
          accountKind: "subscription",
          servedModels: ["gpt-image-2", "gpt-6-sol"],
          servedKinds: ["chat", "image-description", "pdf-reading", "image-generation"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a6",
            ref: "auth_6",
            label: "CLIProxyAPI",
          },
        }),
      },
    };

    const imageGen = evaluateAvailability(
      {
        kind: "image-generation" satisfies RoutingKind,
        modelRef: { provider: "openai-codex", model: "gpt-image-2" },
        caller: "automatic",
        now: NOW,
      },
      emptyDeps({ store }),
    );
    expect(imageGen.reason).toBe("ready");
    expect(imageGen.canBill).toBe(false);
    expect(imageGen.billingPhrase).toBe("in_your_plan");

    const embedding = evaluateAvailability(
      {
        kind: "embedding",
        modelRef: { provider: "openai-codex", model: "gpt-image-2" },
        caller: "automatic",
        now: NOW,
      },
      emptyDeps({ store }),
    );
    expect(embedding.reason).toBe("model_not_served_by_account");
    expect(embedding.enabled).toBe(false);
  });

  it("fails closed to not_in_pool when an explicit non-default poolId is missing or unreadable", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:via:cliproxy:a1": makeVirtualCred(),
      },
    };

    const unseeded = evaluateAvailability(
      {
        kind: "chat",
        modelRef: { provider: "anthropic", model: "claude-opus-5-5" },
        poolId: "client-x",
        caller: "automatic",
        now: NOW,
      },
      emptyDeps({ store, readPool: () => undefined }),
    );
    expect(unseeded.reason).toBe("not_in_pool");
    expect(unseeded.enabled).toBe(false);
    expect(unseeded.readyProfiles).toEqual([]);
    expect(unseeded.accounts).toEqual([
      { profileId: "anthropic:via:cliproxy:a1", status: "not_in_pool", canBill: false },
    ]);

    const throwing = evaluateAvailability(
      {
        kind: "chat",
        modelRef: { provider: "anthropic", model: "claude-opus-5-5" },
        poolId: "client-x",
        caller: "automatic",
        now: NOW,
      },
      emptyDeps({
        store,
        readPool: () => {
          throw new Error("sqlite busy");
        },
      }),
    );
    expect(throwing.reason).toBe("not_in_pool");
    expect(throwing.enabled).toBe(false);
    expect(throwing.readyProfiles).toEqual([]);
  });

  it("reports billing_hold for a gained non-chat billable kind even when accountYesSince is unset", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:via:cliproxy:a2": makeVirtualCred({
          provider: "openai",
          accountKind: "api",
          servedModels: ["gpt-image-2"],
          servedKinds: ["chat", "image-description", "image-generation"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a2",
            ref: "auth_2",
            label: "CLIProxyAPI",
          },
        }),
      },
      // Stored places exist for another non-chat kind, while `image-generation` was gained later
      // and `accountYesSince` is unset; `placeOfUnstoredKind` holds it for billing consent.
      accountKindPlaces: {
        "openai:via:cliproxy:a2": {
          places: { "image-description": "routable" },
        },
      },
    };

    const agentVerdict = evaluateAvailability(
      {
        kind: "image-generation",
        modelRef: { provider: "openai", model: "gpt-image-2" },
        caller: "agent",
        now: NOW,
      },
      emptyDeps({ store }),
    );
    expect(agentVerdict.reason).toBe("billing_hold");
    expect(agentVerdict.canBill).toBe(true);
    expect(agentVerdict.automatic).toBe(false);
    expect(agentVerdict.pickable).toBe(false);
    expect(agentVerdict.readyProfiles).toEqual([]);

    const operatorVerdict = evaluateAvailability(
      {
        kind: "image-generation",
        modelRef: { provider: "openai", model: "gpt-image-2" },
        caller: "operator",
        now: NOW,
      },
      emptyDeps({ store }),
    );
    expect(operatorVerdict.reason).toBe("billing_hold");
    expect(operatorVerdict.pickable).toBe(true);
    expect(operatorVerdict.readyProfiles).toEqual(["openai:via:cliproxy:a2"]);
  });
});
