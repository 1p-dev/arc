import { describe, expect, it } from "vitest";
import { billingPhraseOfStoredProfile, newAccountPlacements, storedProfileCanBill } from "./routability.js";
import type { AuthProfileStore } from "./types.js";

// A GitHub Copilot account is a plan (its catalogue file says every account is), and the provider tells, as the
// token is proved, whether usage past the plan's allowance bills: that answer, kept on the credential, decides
// whether its uses are in the plan or can cost extra (lane O, 22 Nov 2026).
function copilotStore(paidExtra?: "on" | "off"): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "github-copilot:default": {
        type: "api_key",
        provider: "github-copilot",
        keyRef: { source: "vault", provider: "default", id: "fixture" },
        ...(paidExtra ? { metadata: { paidExtra } } : {}),
      },
    },
  } as AuthProfileStore;
}

describe("a plan account's paid extra usage", () => {
  it("is in the plan, and cannot bill, only while its provider says nothing past the plan bills", () => {
    const store = copilotStore("off");
    expect(billingPhraseOfStoredProfile(store, "github-copilot:default")).toBe("in_your_plan");
    expect(storedProfileCanBill(store, "github-copilot:default")).toBe(false);
  });

  // Security review of lane O, finding 2: an account with no answer (a device-login token, a reply with no quota
  // snapshots) fails closed.
  it("can cost extra when no answer is stored, or the stored one is not one Arc writes", () => {
    for (const store of [copilotStore(), copilotStore("maybe" as "on")]) {
      expect(billingPhraseOfStoredProfile(store, "github-copilot:default")).toBe("plan_can_cost_extra");
      expect(storedProfileCanBill(store, "github-copilot:default")).toBe(true);
    }
  });

  it("can cost extra, and so waits for the operator's OK, when its provider says usage past the plan bills", () => {
    const store = copilotStore("on");
    expect(billingPhraseOfStoredProfile(store, "github-copilot:default")).toBe("plan_can_cost_extra");
    expect(storedProfileCanBill(store, "github-copilot:default")).toBe(true);
    const placements = newAccountPlacements({ store, profileId: "github-copilot:default", holdBillingUses: true });
    expect(placements.length).toBeGreaterThan(0);
    expect(placements.every((placement) => placement.phrase === "plan_can_cost_extra" && placement.held)).toBe(true);
  });
});
