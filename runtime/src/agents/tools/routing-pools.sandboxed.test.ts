import { describe, expect, it, vi } from "vitest";
import { accountUseRefusalSentence } from "../../canon/account-use.js";

// check_pool_capability says why an account cannot serve; a sandboxed caller reads the reason without its name.

const NAMED = accountUseRefusalSentence("not_used_in_arc", "Claude (Pat Work)");

vi.mock("../routing/active-pool.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/active-pool.js")>()),
  evaluatePoolCapabilityWithAlternative: () => ({
    activeVerdict: {
      automatic: false,
      pickable: false,
      enabled: false,
      canBill: false,
      billingPhrase: "in_your_plan",
      reason: "not_used_in_arc",
      explanation: NAMED,
      readyProfiles: [],
      accounts: [],
    },
  }),
}));

const { runRoutingPoolAction } = await import("./routing-pools.js");

const check = (sandboxed?: boolean) =>
  runRoutingPoolAction(
    "check_pool_capability",
    { kind: "chat", modelRef: "anthropic/claude-opus-5-5", poolId: "default" },
    { ...(sandboxed === undefined ? {} : { sandboxed }), readSessionProject: () => null },
  );

describe("check_pool_capability", () => {
  it("gives a sandboxed caller the reason with no account name", async () => {
    const answer = await check(true);
    expect(answer).toMatchObject({
      status: "ok",
      reason: "not_used_in_arc",
      explanation: accountUseRefusalSentence("not_used_in_arc", undefined, { outside: true }),
    });
    expect(JSON.stringify(answer)).not.toContain("Pat");
  });

  it("gives any other caller the sentence as it is", async () => {
    expect(await check()).toMatchObject({ explanation: NAMED });
    expect(await check(false)).toEqual(await check());
  });
});
