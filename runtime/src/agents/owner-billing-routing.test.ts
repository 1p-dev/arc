import { describe, expect, it } from "vitest";
import { phraseCanBill } from "../canon/billing-phrase.js";
import { OWNER_BILLING_BY_OPERATOR } from "../canon/owner-billing.js";
import { applyAccountPlanCost } from "./account-plan-cost.js";
import {
  accountKindOfStoredProfile,
  billingPhraseOfStoredProfile,
  planCoverage,
  providerRoutability,
  readAccountPlace,
  storedProfileCanBill,
} from "./auth-profiles/routability.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { chatAccountFactsFromStore, chatRowJudge } from "./routing/chat-row-routability.js";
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

  it("clears billing-specific hold on explicit Flat rate without overriding explicit not_routable placement", () => {
    // Case A: held ONLY by billing consent (no explicit accountPlace: not_routable).
    const heldByConsent = makeStore({
      ownerBilling: {
        "1p-provider:default": {
          default: { mode: "flat_rate", by: OWNER_BILLING_BY_OPERATOR, at: AT },
        },
      },
    });
    expect(billingPhraseOfStoredProfile(heldByConsent, "1p-provider:default", "claude-sonnet-4-6")).toBe(
      "in_your_plan",
    );
    expect(storedProfileCanBill(heldByConsent, "1p-provider:default", "claude-sonnet-4-6")).toBe(false);
    expect(accountKindOfStoredProfile(heldByConsent, "1p-provider:default")).toBe("subscription");
    expect(isSubscriptionServedByStore("1p-provider", heldByConsent, "claude-sonnet-4-6")).toBe(true);
    expect(readAccountPlace(heldByConsent, "1p-provider:default", "chat", "claude-sonnet-4-6")).toBeUndefined();
    expect(planCoverage({ store: heldByConsent }).get("chat")).toContain("1p-provider:default");

    // Case B: explicit not_routable stays not_routable even when set to Flat rate (D-1130).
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
  });

  it("applies per-model overrides cleanly for billing holds, chatRowJudge, chain leading, and turn cost", () => {
    const store = makeStore({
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

    // Cost zeroing (`applyAccountPlanCost`):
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

  it("keeps unset models billable when only one model on an unset connection is marked Free (D-1130)", () => {
    const store = makeStore({
      ownerBilling: {
        "1p-provider:default": {
          models: {
            "local-qwen": { mode: "free", by: OWNER_BILLING_BY_OPERATOR, at: AT },
          },
        },
      },
    });
    expect(billingPhraseOfStoredProfile(store, "1p-provider:default", "local-qwen")).toBe("free");
    expect(readAccountPlace(store, "1p-provider:default", "chat", "local-qwen")).toBeUndefined();
    expect(billingPhraseOfStoredProfile(store, "1p-provider:default", "claude-sonnet-4-6")).toBe("pay_per_use");
    expect(readAccountPlace(store, "1p-provider:default", "chat", "claude-sonnet-4-6")).toBe("not_routable");
  });
});
