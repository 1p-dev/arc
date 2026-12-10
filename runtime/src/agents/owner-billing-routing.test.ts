import { describe, expect, it } from "vitest";
import type { RoutableKind } from "../canon/account-routability.js";
import { phraseCanBill } from "../canon/billing-phrase.js";
import { OWNER_BILLING_BY_OPERATOR } from "../canon/owner-billing.js";
import { accountServesOnPlan, applyAccountPlanCost } from "./account-plan-cost.js";
import {
  accountKindOfStoredProfile,
  billingPhraseOfStoredProfile,
  planCoverage,
  providerRoutability,
  readAccountPlace,
  storedProfileCanBill,
} from "./auth-profiles/routability.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { providerAccessDepsForStore, providerAccessStatus, rowUse } from "./providers/provider-access.js";
import { chatAccountFactsFromStore, chatRowJudge } from "./routing/chat-row-routability.js";
import { kindAccountFacts } from "./routing/kind-sources.js";
import { isSubscriptionServedByStore } from "./subscription-served.js";
import { billingRowsPutAhead } from "./tools/routing-chain-order.js";

const AT = "2026-11-30T08:00:00.000Z";

function makeStore(overrides: Partial<AuthProfileStore> = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "1p-provider:default": { type: "api_key", provider: "1p-provider", key: "sk-router" },
    },
    accountYesSince: 1700000000000,
    ...overrides,
  };
}

describe("owner-billing routing, billing holds, chain leading, and cost zeroing (D-1130)", () => {
  it("treats unset custom/router connection as pay per use and keeps billing holds", () => {
    const store = makeStore();
    expect(billingPhraseOfStoredProfile(store, "1p-provider:default", "claude-sonnet-4-6")).toBe("pay_per_use");
    expect(storedProfileCanBill(store, "1p-provider:default", "claude-sonnet-4-6")).toBe(true);
    expect(accountKindOfStoredProfile(store, "1p-provider:default")).toBe("api");
    expect(isSubscriptionServedByStore("1p-provider", store, "claude-sonnet-4-6")).toBe(false);
    // Unset has no billing accountYes -> billing hold keeps it not_routable.
    expect(readAccountPlace(store, "1p-provider:default", "chat", "claude-sonnet-4-6")).toBe("not_routable");
  });

  it("keeps unplaced accounts and newly gained kinds not_routable after Flat rate/Free, while clearing billing hold on placed-routable accounts (P2-4, D-1130)", () => {
    // Case A (P2-4 conservative ruling): an account NEVER placed (no accountPlace entry)
    // stays not_routable even when set to Flat rate or Free; the owner enables it via
    // Used for, which then asks no billing card (canBill === false).
    const unplaced = makeStore({
      ownerBilling: {
        "1p-provider:default": {
          default: { mode: "flat_rate", by: OWNER_BILLING_BY_OPERATOR, at: AT },
        },
      },
    });
    expect(billingPhraseOfStoredProfile(unplaced, "1p-provider:default", "claude-sonnet-4-6")).toBe("in_your_plan");
    expect(storedProfileCanBill(unplaced, "1p-provider:default", "claude-sonnet-4-6")).toBe(false);
    expect(accountKindOfStoredProfile(unplaced, "1p-provider:default")).toBe("subscription");
    expect(isSubscriptionServedByStore("1p-provider", unplaced, "claude-sonnet-4-6")).toBe(true);
    expect(readAccountPlace(unplaced, "1p-provider:default", "chat", "claude-sonnet-4-6")).toBe("not_routable");
    expect(
      providerRoutability({ store: unplaced, provider: "1p-provider", kind: "chat", modelId: "claude-sonnet-4-6" }),
    ).toMatchObject({ routable: false, canBill: false });
    // Unplaced (not_routable) account cannot serve automatic chat, so it does not cover chat in planCoverage (T-1210).
    expect(planCoverage({ store: unplaced }).get("chat")).toBeUndefined();

    // Newly gained kind with no stored place stays not_routable even after Flat rate.
    const gainedKind = makeStore({
      accountKindPlaces: {
        "1p-provider:default": { places: { embedding: "routable" } },
      },
      ownerBilling: {
        "1p-provider:default": {
          default: { mode: "flat_rate", by: OWNER_BILLING_BY_OPERATOR, at: AT },
        },
      },
    });
    expect(readAccountPlace(gainedKind, "1p-provider:default", "image-generation", "flux-pro")).toBe("not_routable");

    // Case B: explicitly placed routable (held solely by missing billing accountYes)
    // clears its billing-specific hold on explicit Flat rate.
    const placedRoutable = makeStore({
      accountPlace: { "1p-provider:default": "routable" },
      ownerBilling: {
        "1p-provider:default": {
          default: { mode: "flat_rate", by: OWNER_BILLING_BY_OPERATOR, at: AT },
        },
      },
    });
    expect(readAccountPlace(placedRoutable, "1p-provider:default", "chat", "claude-sonnet-4-6")).toBe("routable");
    expect(planCoverage({ store: placedRoutable }).get("chat")).toContain("1p-provider:default");

    // Case C: explicit not_routable stays not_routable even when set to Flat rate (D-1130).
    const explicitlyKeptOut = makeStore({
      accountPlace: { "1p-provider:default": "not_routable" },
      ownerBilling: {
        "1p-provider:default": {
          default: { mode: "flat_rate", by: OWNER_BILLING_BY_OPERATOR, at: AT },
        },
      },
    });
    expect(readAccountPlace(explicitlyKeptOut, "1p-provider:default", "chat", "claude-sonnet-4-6")).toBe(
      "not_routable",
    );
    expect(
      providerRoutability({
        store: explicitlyKeptOut,
        provider: "1p-provider",
        kind: "chat",
        modelId: "claude-sonnet-4-6",
      }),
    ).toMatchObject({ routable: false, canBill: false });
    expect(planCoverage({ store: explicitlyKeptOut }).get("chat")).toBeUndefined();
  });

  it("applies per-model overrides cleanly for billing holds, chatRowJudge, chain leading, accountServesOnPlan, and turn cost (P1)", () => {
    const store = makeStore({
      accountPlace: { "1p-provider:default": "routable" },
      ownerBilling: {
        "1p-provider:default": {
          default: { mode: "flat_rate", by: OWNER_BILLING_BY_OPERATOR, at: AT },
          models: {
            "claude-opus-4-6": { mode: "pay_per_use", by: OWNER_BILLING_BY_OPERATOR, at: AT },
          },
        },
      },
    });

    const judge = chatRowJudge({ ...chatAccountFactsFromStore(store) });
    // Default Flat rate model clears billing hold -> routable.
    expect(judge({ provider: "1p-provider", model: "claude-sonnet-4-6" })).toEqual({
      routable: true,
      decidedBy: "nothing",
    });
    // Per-model Pay per use override stays held without billing accountYes.
    expect(judge({ provider: "1p-provider", model: "claude-opus-4-6" })).toMatchObject({
      routable: false,
      level: "account",
    });

    // Chain leading check (`billingRowsPutAhead`):
    const canBill = (key: string): boolean | undefined => {
      if (key === "anthropic/claude-sonnet-4-6") {
        return false;
      }
      if (key.startsWith("1p-provider/")) {
        const modelId = key.slice("1p-provider/".length);
        return phraseCanBill(billingPhraseOfStoredProfile(store, "1p-provider:default", modelId));
      }
      return undefined;
    };
    // Flat rate model leading ahead of Anthropic subscription triggers NO card.
    expect(
      billingRowsPutAhead({
        before: ["anthropic/claude-sonnet-4-6"],
        after: ["1p-provider/claude-sonnet-4-6", "anthropic/claude-sonnet-4-6"],
        canBill,
      }),
    ).toEqual([]);
    // Pay-per-use overridden model leading ahead of Anthropic subscription DOES trigger card.
    expect(
      billingRowsPutAhead({
        before: ["anthropic/claude-sonnet-4-6"],
        after: ["1p-provider/claude-opus-4-6", "anthropic/claude-sonnet-4-6"],
        canBill,
      }),
    ).toEqual(["1p-provider/claude-opus-4-6"]);

    // P1: accountServesOnPlan and applyAccountPlanCost resolve per model so Pay per use override records real cost.
    expect(
      accountServesOnPlan("1p-provider", { profileId: "1p-provider:default" }, { store }, "claude-sonnet-4-6"),
    ).toBe(true);
    expect(accountServesOnPlan("1p-provider", { profileId: "1p-provider:default" }, { store }, "claude-opus-4-6")).toBe(
      false,
    );
    const pricedBase = {
      api: "anthropic-messages",
      provider: "1p-provider",
      cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    } as never;
    const sonnetModel = applyAccountPlanCost(
      { ...(pricedBase as object), id: "claude-sonnet-4-6" } as never,
      { profileId: "1p-provider:default" },
      { store },
    ) as { cost: { input: number; output: number } };
    expect(sonnetModel.cost.input).toBe(0);
    expect(sonnetModel.cost.output).toBe(0);

    const opusModel = applyAccountPlanCost(
      { ...(pricedBase as object), id: "claude-opus-4-6" } as never,
      { profileId: "1p-provider:default" },
      { store },
    ) as { cost: { input: number; output: number } };
    expect(opusModel.cost.input).toBe(3);
    expect(opusModel.cost.output).toBe(15);
  });

  it.each<[RoutableKind, string, string]>([
    ["embedding", "embed-flat", "embed-pay"],
    ["image-generation", "img-flat", "img-pay"],
    ["judgement", "judge-flat", "judge-pay"],
    ["spoken-replies", "tts-flat", "tts-pay"],
  ])(
    "resolves per-model overrides on %s via kindAccountFacts and providerAccessStatus (P2-1)",
    (kind, flatModel, payModel) => {
      // Account is placed routable for the kind (no billing accountYes), default Flat rate, one Pay per use override.
      const store = makeStore({
        accountKindPlaces: {
          "1p-provider:default": { places: { [kind]: "routable" } },
        },
        ownerBilling: {
          "1p-provider:default": {
            default: { mode: "flat_rate", by: OWNER_BILLING_BY_OPERATOR, at: AT },
            models: {
              [payModel]: { mode: "pay_per_use", by: OWNER_BILLING_BY_OPERATOR, at: AT },
            },
          },
        },
      });
      const facts = kindAccountFacts({ kind, authStore: store });
      expect(facts.accountReason({ provider: "1p-provider", key: `1p-provider/${flatModel}` })).toBeUndefined();
      expect(facts.accountReason({ provider: "1p-provider", key: `1p-provider/${payModel}` })).toBe(
        "placed_not_routable",
      );
      expect(facts.accountCanBill({ provider: "1p-provider", key: `1p-provider/${payModel}` })).toBe(true);
      expect(facts.needsOkAccount({ provider: "1p-provider", key: `1p-provider/${payModel}` })).toBe(
        "1p-provider:default",
      );

      const deps = { ...providerAccessDepsForStore(store), providerRow: () => undefined };
      expect(
        providerAccessStatus({ provider: "1p-provider", ...rowUse(kind, { named: false, modelId: flatModel }) }, deps),
      ).toMatchObject({ ok: true, profileId: "1p-provider:default" });
      expect(
        providerAccessStatus({ provider: "1p-provider", ...rowUse(kind, { named: false, modelId: payModel }) }, deps),
      ).toEqual({ ok: false, provider: "1p-provider", reason: "kept-out" });
      // Even with allowed: true, the Pay per use model is refused without operator yes.
      expect(
        providerAccessStatus(
          { provider: "1p-provider", ...rowUse(kind, { named: false, allowed: true, modelId: payModel }) },
          deps,
        ),
      ).toEqual({ ok: false, provider: "1p-provider", reason: "kept-out" });
    },
  );

  it("treats Free as non-billable and zero-cost without counting as a paid plan in planCoverage", () => {
    const store = makeStore({
      ownerBilling: {
        "1p-provider:default": {
          default: { mode: "free", by: OWNER_BILLING_BY_OPERATOR, at: AT },
        },
      },
    });
    expect(billingPhraseOfStoredProfile(store, "1p-provider:default", "local-qwen")).toBe("free");
    expect(storedProfileCanBill(store, "1p-provider:default", "local-qwen")).toBe(false);
    expect(accountKindOfStoredProfile(store, "1p-provider:default")).toBeUndefined();
    expect(isSubscriptionServedByStore("1p-provider", store, "local-qwen")).toBe(false);
    expect(planCoverage({ store }).get("chat")).toBeUndefined();
    const priced = applyAccountPlanCost(
      {
        api: "openai-completions",
        provider: "1p-provider",
        id: "local-qwen",
        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
      } as never,
      { profileId: "1p-provider:default" },
      { store },
    ) as { cost: { input: number; output: number } };
    expect(priced.cost.input).toBe(0);
    expect(priced.cost.output).toBe(0);
  });

  it("keeps unset models billable when only one model on a placed-routable unset connection is marked Free (D-1130)", () => {
    const store = makeStore({
      accountPlace: { "1p-provider:default": "routable" },
      ownerBilling: {
        "1p-provider:default": {
          models: {
            "local-qwen": { mode: "free", by: OWNER_BILLING_BY_OPERATOR, at: AT },
          },
        },
      },
    });
    expect(billingPhraseOfStoredProfile(store, "1p-provider:default", "local-qwen")).toBe("free");
    expect(readAccountPlace(store, "1p-provider:default", "chat", "local-qwen")).toBe("routable");
    expect(billingPhraseOfStoredProfile(store, "1p-provider:default", "claude-sonnet-4-6")).toBe("pay_per_use");
    expect(readAccountPlace(store, "1p-provider:default", "chat", "claude-sonnet-4-6")).toBe("not_routable");
  });

  it("leaves unserved custom-router kinds routable when Flat rate is set and matches main when nothing is set (P2 re-review)", () => {
    const unservedKinds: RoutableKind[] = ["image-description", "pdf-reading", "judgement", "embedding"];
    const baseChatPlaced = {
      accountPlace: { "1p-provider:default": "routable" as const },
      accountYes: {
        "1p-provider:default": {
          chat: { by: "operator" as const, at: 1700000001000, via: "page" as const, phrase: "pay_per_use" as const },
        },
      },
    };
    const unsetStore = makeStore(baseChatPlaced);
    const flatRateStore = makeStore({
      ...baseChatPlaced,
      ownerBilling: {
        "1p-provider:default": {
          default: { mode: "flat_rate", by: OWNER_BILLING_BY_OPERATOR, at: AT },
          models: {
            "paid-model": { mode: "pay_per_use", by: OWNER_BILLING_BY_OPERATOR, at: AT },
          },
        },
      },
    });
    for (const kind of unservedKinds) {
      expect(providerRoutability({ store: unsetStore, provider: "1p-provider", kind })).toEqual({ routable: true });
      expect(providerRoutability({ store: flatRateStore, provider: "1p-provider", kind })).toEqual({ routable: true });
      expect(
        providerRoutability({ store: flatRateStore, provider: "1p-provider", kind, modelId: "paid-model" }),
      ).toEqual({ routable: true });
    }

    // Existing install with nothing set and an explicit not_routable stored place on an unserved kind
    // stays identical to main (dropped by the serves-the-kind filter).
    const unservedNotRoutableStore = makeStore({
      ...baseChatPlaced,
      accountKindPlaces: {
        "1p-provider:default": {
          places: {
            "image-description": "not_routable",
            "pdf-reading": "not_routable",
            judgement: "not_routable",
            embedding: "not_routable",
          },
        },
      },
    });
    for (const kind of unservedKinds) {
      expect(providerRoutability({ store: unservedNotRoutableStore, provider: "1p-provider", kind })).toEqual({
        routable: true,
      });
    }
  });
});
