import { afterEach, describe, expect, it } from "vitest";
import {
  AVAILABILITY_REASON_CODES,
  type AvailabilityAccountInput,
  type AvailabilityEvaluationInput,
  type AvailabilityReasonCode,
  decideAvailabilityVerdict,
  explanationWithoutAccountName,
  formatAvailabilityExplanation,
  registerAvailabilityFaultHook,
} from "./availability-verdict.js";
import { ROUTING_KINDS, type RoutingKind } from "./routing-kinds.js";

const NOW = Date.parse("2026-12-04T00:00:00Z");

function baseAccount(overrides: Partial<AvailabilityAccountInput> = {}): AvailabilityAccountInput {
  return {
    profileId: "anthropic:via:cliproxy:a1",
    provider: "anthropic",
    inPool: true,
    credentialState: "ok",
    servesKind: true,
    servesModel: true,
    accountKind: "subscription",
    ...overrides,
  };
}

function baseInput(overrides: Partial<AvailabilityEvaluationInput> = {}): AvailabilityEvaluationInput {
  return {
    query: {
      kind: "chat",
      modelRef: { provider: "anthropic", model: "claude-opus-5-5" },
      caller: "automatic",
      now: NOW,
    },
    modelKey: "anthropic/claude-opus-5-5",
    modelLabel: "Claude Opus 5.5",
    poolName: "Default Pool",
    providerDisabled: false,
    poolCapabilityDisabled: false,
    modelIgnored: false,
    accounts: [baseAccount()],
    now: NOW,
    ...overrides,
  };
}

describe("canon/availability-verdict", () => {
  afterEach(() => {
    registerAvailabilityFaultHook(null);
  });

  it("covers all 13 canon RoutingKinds", () => {
    expect(ROUTING_KINDS).toHaveLength(13);
    for (const kind of ROUTING_KINDS) {
      const verdict = decideAvailabilityVerdict(
        baseInput({
          query: {
            kind,
            modelRef: { provider: "openai", model: "gpt-6-sol" },
            caller: "automatic",
            now: NOW,
          },
          modelKey: "openai/gpt-6-sol",
          modelLabel: "GPT-6 Sol",
          accounts: [baseAccount({ profileId: "openai:default", provider: "openai", accountKind: "subscription" })],
        }),
      );
      expect(verdict.reason).toBe("ready");
      expect(verdict.automatic).toBe(true);
      expect(verdict.pickable).toBe(true);
      expect(verdict.enabled).toBe(true);
      expect(verdict.canBill).toBe(false);
      expect(verdict.billingPhrase).toBe("in_your_plan");
      expect(verdict.readyProfiles).toEqual(["openai:default"]);
    }
  });

  it("defines and produces all 20 AvailabilityReasonCodes with truthful flags", () => {
    expect(AVAILABILITY_REASON_CODES).toHaveLength(20);

    const cases: Array<{
      reason: AvailabilityReasonCode;
      input: AvailabilityEvaluationInput;
      expected: {
        automatic: boolean;
        pickable: boolean;
        enabled: boolean;
        canBill: boolean;
        hasRetryAt?: boolean;
      };
    }> = [
      {
        reason: "ready",
        input: baseInput(),
        expected: { automatic: true, pickable: true, enabled: true, canBill: false },
      },
      {
        reason: "only_when_picked_account",
        input: baseInput({
          accounts: [baseAccount({ accountPlace: "not_routable", accountKind: "subscription" })],
        }),
        expected: { automatic: false, pickable: true, enabled: true, canBill: false },
      },
      {
        reason: "only_when_picked_model",
        input: baseInput({ modelSwitch: "never" }),
        expected: { automatic: false, pickable: true, enabled: true, canBill: false },
      },
      {
        reason: "disabled_provider",
        input: baseInput({ providerDisabled: true }),
        expected: { automatic: false, pickable: false, enabled: false, canBill: false },
      },
      {
        reason: "disabled_account",
        input: baseInput({
          accounts: [baseAccount({ operatorDisable: { setAt: NOW - 1000 } })],
        }),
        expected: { automatic: false, pickable: false, enabled: false, canBill: false },
      },
      {
        reason: "disabled_upstream",
        input: baseInput({
          accounts: [baseAccount({ upstreamStatus: "disabled_upstream" })],
        }),
        expected: { automatic: false, pickable: false, enabled: false, canBill: false },
      },
      {
        reason: "disabled_model_for_kind",
        input: baseInput({ modelSwitch: "off" }),
        expected: { automatic: false, pickable: false, enabled: false, canBill: false },
      },
      {
        reason: "disabled_capability_for_pool",
        input: baseInput({ poolCapabilityDisabled: true, poolName: "Studio Pool" }),
        expected: { automatic: false, pickable: false, enabled: false, canBill: false },
      },
      {
        reason: "not_in_pool",
        input: baseInput({
          accounts: [baseAccount({ inPool: false })],
          poolName: "Studio Pool",
        }),
        expected: { automatic: false, pickable: false, enabled: false, canBill: false },
      },
      {
        reason: "model_not_served_by_account",
        input: baseInput({
          accounts: [baseAccount({ servesModel: false })],
        }),
        expected: { automatic: false, pickable: false, enabled: false, canBill: false },
      },
      {
        reason: "billing_hold",
        input: baseInput({
          accounts: [baseAccount({ accountKind: "api", accountPlace: "not_routable", billingHold: true })],
        }),
        expected: { automatic: false, pickable: false, enabled: true, canBill: true },
      },
      {
        reason: "cooldown_account_model",
        input: baseInput({
          accounts: [baseAccount({ modelCooldownUntil: NOW + 60_000 })],
        }),
        expected: { automatic: false, pickable: false, enabled: true, canBill: false, hasRetryAt: true },
      },
      {
        reason: "cooldown_account",
        input: baseInput({
          accounts: [baseAccount({ stats: { usageCooldownUntil: NOW + 300_000, usageCooldownReason: "5h-limit" } })],
        }),
        expected: { automatic: false, pickable: false, enabled: true, canBill: false, hasRetryAt: true },
      },
      {
        reason: "connection_unreachable",
        input: baseInput({
          accounts: [baseAccount({ connectionHealth: { healthy: false, until: NOW + 20_000 } })],
        }),
        expected: { automatic: false, pickable: false, enabled: true, canBill: false, hasRetryAt: true },
      },
      {
        reason: "auth_expired",
        input: baseInput({
          accounts: [baseAccount({ credentialState: "expired" })],
        }),
        expected: { automatic: false, pickable: false, enabled: true, canBill: false },
      },
      {
        reason: "extension_not_installed",
        input: baseInput({
          accounts: [
            baseAccount({
              extensionInstalled: false,
              extensionHint: 'the "anthropic" sign-in extension is not installed',
            }),
          ],
        }),
        expected: { automatic: false, pickable: false, enabled: false, canBill: false },
      },
      {
        reason: "not_connected",
        input: baseInput({ accounts: [] }),
        expected: { automatic: false, pickable: false, enabled: false, canBill: false },
      },
      {
        reason: "not_used_in_arc",
        input: baseInput({ accounts: [baseAccount({ useRefusal: "not_used_in_arc" })] }),
        expected: { automatic: false, pickable: false, enabled: false, canBill: false },
      },
      {
        reason: "not_for_unattended",
        input: baseInput({ accounts: [baseAccount({ useRefusal: "not_for_unattended" })] }),
        expected: { automatic: false, pickable: false, enabled: false, canBill: false },
      },
      {
        reason: "not_for_others",
        input: baseInput({ accounts: [baseAccount({ useRefusal: "not_for_others" })] }),
        expected: { automatic: false, pickable: false, enabled: false, canBill: false },
      },
    ];

    const seen = new Set<AvailabilityReasonCode>();
    for (const testCase of cases) {
      const verdict = decideAvailabilityVerdict(testCase.input);
      seen.add(verdict.reason);
      expect(verdict.reason).toBe(testCase.reason);
      expect(verdict.automatic).toBe(testCase.expected.automatic);
      expect(verdict.pickable).toBe(testCase.expected.pickable);
      expect(verdict.enabled).toBe(testCase.expected.enabled);
      expect(verdict.canBill).toBe(testCase.expected.canBill);
      if (testCase.expected.hasRetryAt) {
        expect(verdict.retryAt).toBeGreaterThan(NOW);
      }
      expect(verdict.explanation.length).toBeGreaterThan(0);
    }
    expect([...seen].toSorted()).toEqual([...AVAILABILITY_REASON_CODES].toSorted());
  });

  it("an account off in Arc is refused before every other account reason, for every caller and kind", () => {
    for (const caller of ["operator", "agent", "automatic"] as const) {
      for (const kind of ROUTING_KINDS) {
        const verdict = decideAvailabilityVerdict(
          baseInput({
            query: { kind, modelRef: { provider: "anthropic", model: "claude-opus-5-5" }, caller, now: NOW },
            accounts: [
              baseAccount({
                useRefusal: "not_used_in_arc",
                accountName: "D1",
                accountPlace: "not_routable",
                credentialState: "expired",
                inPool: false,
              }),
            ],
          }),
        );
        expect(verdict.reason).toBe("not_used_in_arc");
        expect(verdict.pickable).toBe(false);
        expect(verdict.automatic).toBe(false);
        expect(verdict.enabled).toBe(false);
        expect(verdict.readyProfiles).toEqual([]);
        expect(verdict.explanation).toBe("D1 is not used in Arc. Turn it on in its account window.");
      }
    }
  });

  it("an account off in Arc leaves the others in the pool to serve", () => {
    const verdict = decideAvailabilityVerdict(
      baseInput({
        accounts: [
          baseAccount({ profileId: "a:off", useRefusal: "not_used_in_arc" }),
          baseAccount({ profileId: "a:on" }),
        ],
      }),
    );
    expect(verdict.reason).toBe("ready");
    expect(verdict.readyProfiles).toEqual(["a:on"]);
  });

  it("never claims an in-plan model switched off for chat may bill per use", () => {
    const verdict = decideAvailabilityVerdict(
      baseInput({
        modelSwitch: "off",
        accounts: [baseAccount({ accountKind: "subscription" })],
      }),
    );
    expect(verdict.reason).toBe("disabled_model_for_kind");
    expect(verdict.enabled).toBe(false);
    expect(verdict.canBill).toBe(false);
    expect(verdict.billingPhrase).toBe("in_your_plan");
    expect(verdict.explanation.toLowerCase()).not.toContain("bill");
    expect(verdict.explanation.toLowerCase()).not.toContain("pay per use");
    expect(verdict.explanation).toContain("Claude Opus 5.5");
    expect(verdict.explanation).toContain("Chat");
  });

  it("allows operator explicit picks on billing_hold and only_when_picked accounts, but blocks automatic/agent", () => {
    const apiHeld = baseAccount({
      profileId: "openai:key1",
      provider: "openai",
      accountKind: "api",
      accountPlace: "not_routable",
      billingHold: true,
    });

    const autoVerdict = decideAvailabilityVerdict(
      baseInput({
        query: { kind: "chat", modelRef: { provider: "openai", model: "gpt-6-sol" }, caller: "automatic", now: NOW },
        modelKey: "openai/gpt-6-sol",
        accounts: [apiHeld],
      }),
    );
    expect(autoVerdict.reason).toBe("billing_hold");
    expect(autoVerdict.automatic).toBe(false);
    expect(autoVerdict.pickable).toBe(false);
    expect(autoVerdict.canBill).toBe(true);
    expect(autoVerdict.readyProfiles).toEqual([]);

    const agentVerdict = decideAvailabilityVerdict(
      baseInput({
        query: { kind: "chat", modelRef: { provider: "openai", model: "gpt-6-sol" }, caller: "agent", now: NOW },
        modelKey: "openai/gpt-6-sol",
        accounts: [apiHeld],
      }),
    );
    expect(agentVerdict.reason).toBe("billing_hold");
    expect(agentVerdict.pickable).toBe(false);
    expect(agentVerdict.readyProfiles).toEqual([]);

    const operatorVerdict = decideAvailabilityVerdict(
      baseInput({
        query: { kind: "chat", modelRef: { provider: "openai", model: "gpt-6-sol" }, caller: "operator", now: NOW },
        modelKey: "openai/gpt-6-sol",
        accounts: [apiHeld],
      }),
    );
    expect(operatorVerdict.reason).toBe("billing_hold");
    expect(operatorVerdict.pickable).toBe(true);
    expect(operatorVerdict.readyProfiles).toEqual(["openai:key1"]);
  });

  it("preserves registerAvailabilityFaultHook for Class-P drills while keeping operator disable supreme", () => {
    registerAvailabilityFaultHook(({ profileId }) =>
      profileId === "anthropic:a1" ? { state: "cooled", kind: "transient", until: NOW + 90_000 } : null,
    );

    const injected = decideAvailabilityVerdict(
      baseInput({
        accounts: [baseAccount({ profileId: "anthropic:a1" })],
      }),
    );
    expect(injected.reason).toBe("cooldown_account");
    expect(injected.retryAt).toBe(NOW + 90_000);
    expect(injected.enabled).toBe(true);

    // W5 coexistence rule 1: operator disable ALWAYS outranks an injected Class-P fault.
    const operatorDisabled = decideAvailabilityVerdict(
      baseInput({
        accounts: [baseAccount({ profileId: "anthropic:a1", operatorDisable: { setAt: NOW - 5_000 } })],
      }),
    );
    expect(operatorDisabled.reason).toBe("disabled_account");
    expect(operatorDisabled.enabled).toBe(false);
  });

  it("picks earliest retryAt among temporarily unavailable accounts and preserves ready sibling failover", () => {
    const cooledBoth = decideAvailabilityVerdict(
      baseInput({
        accounts: [
          baseAccount({ profileId: "anthropic:via:cliproxy:a1", modelCooldownUntil: NOW + 120_000 }),
          baseAccount({
            profileId: "anthropic:via:cliproxy:a2",
            connectionHealth: { healthy: false, until: NOW + 20_000 },
          }),
        ],
      }),
    );
    expect(cooledBoth.reason).toBe("connection_unreachable");
    expect(cooledBoth.retryAt).toBe(NOW + 20_000);
    expect(cooledBoth.enabled).toBe(true);
    expect(cooledBoth.readyProfiles).toEqual([]);

    const withHealthySibling = decideAvailabilityVerdict(
      baseInput({
        accounts: [
          baseAccount({
            profileId: "anthropic:via:cliproxy:a1",
            connectionHealth: { healthy: false, until: NOW + 20_000 },
          }),
          baseAccount({ profileId: "anthropic:direct" }),
        ],
      }),
    );
    expect(withHealthySibling.reason).toBe("ready");
    expect(withHealthySibling.readyProfiles).toEqual(["anthropic:direct"]);
    expect(withHealthySibling.accounts).toEqual([
      {
        profileId: "anthropic:via:cliproxy:a1",
        status: "connection_unreachable",
        retryAt: NOW + 20_000,
        canBill: false,
      },
      {
        profileId: "anthropic:direct",
        status: "ready",
        canBill: false,
      },
    ]);
  });

  it("formats non-empty explanations for every reason code without false billing copy", () => {
    const kind: RoutingKind = "image-generation";
    for (const reason of AVAILABILITY_REASON_CODES) {
      const text = formatAvailabilityExplanation({
        reason,
        kind,
        provider: "openai-codex",
        modelLabel: "gpt-image-2",
        poolName: "Studio Pool",
      });
      expect(text.length).toBeGreaterThan(5);
      if (reason !== "billing_hold") {
        expect(text.toLowerCase()).not.toContain("bill");
      }
    }
  });
});

describe("explanationWithoutAccountName", () => {
  it("gives a use switch's refusal as its reason only, and changes no other explanation", () => {
    for (const reason of AVAILABILITY_REASON_CODES) {
      const words = (reader: { accountName?: string; outside?: boolean }) =>
        formatAvailabilityExplanation({
          reason,
          kind: "chat",
          provider: "anthropic",
          modelLabel: "Opus",
          poolName: "Default Pool",
          ...reader,
        });
      const named = words({ accountName: "Claude (Pat Work)" });
      const given = explanationWithoutAccountName({ reason, explanation: named });
      expect(given, reason).toBe(words({ outside: true }));
      expect(given, reason).not.toMatch(/Pat|Turn it on/u);
    }
  });
});
