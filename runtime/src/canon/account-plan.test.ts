import { describe, expect, it } from "vitest";
import type { AuthProfileCredential } from "../agents/auth-profiles/types.js";
import { carryForwardOperatorMetadata } from "./account-name.js";
import { accountPlanMetadata, authProfileOnPlan } from "./account-plan.js";

const cred = (metadata?: Record<string, string>): AuthProfileCredential => ({
  type: "api_key",
  provider: "player-one-fixture-plan",
  key: "k",
  ...(metadata ? { metadata } : {}),
});

describe("an account marked as on a plan", () => {
  it("reads as on only when the credential says on", () => {
    expect(authProfileOnPlan(cred(accountPlanMetadata(true)))).toBe(true);
    expect(authProfileOnPlan(cred(accountPlanMetadata(false)))).toBe(false);
    expect(authProfileOnPlan(cred({ accountPlan: "yes" }))).toBe(false);
    expect(authProfileOnPlan(cred())).toBe(false);
    expect(authProfileOnPlan(undefined)).toBe(false);
  });

  it("is written as on or off, never by deleting the key", () => {
    expect(accountPlanMetadata(true)).toEqual({ accountPlan: "on" });
    expect(accountPlanMetadata(false)).toEqual({ accountPlan: "off" });
  });

  // The same write precedence as the account name: a writer that states the
  // key wins; only an absent one is filled in.
  it("survives a reconnect that does not answer, and yields to one that does", () => {
    const unasked = carryForwardOperatorMetadata(cred(accountPlanMetadata(true)), cred({ vaultManaged: "x" }));
    expect(authProfileOnPlan(unasked)).toBe(true);
    expect(unasked.metadata).toEqual({ vaultManaged: "x", accountPlan: "on" });

    const answeredOff = carryForwardOperatorMetadata(cred(accountPlanMetadata(true)), cred(accountPlanMetadata(false)));
    expect(authProfileOnPlan(answeredOff)).toBe(false);

    const keptOff = carryForwardOperatorMetadata(cred(accountPlanMetadata(false)), cred());
    expect(keptOff.metadata).toEqual({ accountPlan: "off" });
  });
});
