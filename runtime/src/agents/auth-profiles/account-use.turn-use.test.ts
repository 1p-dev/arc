/**
 * The one decider's turn branches (Use in Arc step 7, T-1206): an account's "Unattended work" and "Other people's use"
 * switches refuse only a turn whose context says so; "Use in Arc" off refuses every turn first.
 */
import { describe, expect, it } from "vitest";
import { accountUseRefusal } from "./account-use-refusal.js";
import type { AuthProfileStore } from "./types.js";

const AT = "2026-12-06T17:00:00.000Z";
const OFF = { allowed: false, by: "operator", at: AT };

function store(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:plan": { type: "oauth", provider: "anthropic", expires: 0 } as AuthProfileStore["profiles"][string],
      "openai:node-1": {
        type: "machine",
        provider: "openai",
        nodeId: "node-1",
        status: "signed-in",
        statusAt: 1,
      } as AuthProfileStore["profiles"][string],
    },
    unattendedUse: { "anthropic:plan": OFF, "openai:node-1": OFF },
    othersUse: { "anthropic:plan": OFF, "openai:node-1": OFF },
  } as AuthProfileStore;
}

describe("accountUseRefusal for a turn's context", () => {
  it("refuses an unattended turn the account's Unattended work switch is off for", () => {
    expect(accountUseRefusal(store(), "anthropic:plan", { unattended: true })).toBe("not_for_unattended");
  });

  it("refuses a turn from outside the account's Other people's use switch is off for", () => {
    expect(accountUseRefusal(store(), "anthropic:plan", { outside: true })).toBe("not_for_others");
  });

  it("refuses nothing for a turn with neither mark", () => {
    expect(accountUseRefusal(store(), "anthropic:plan", {})).toBeUndefined();
    expect(accountUseRefusal(store(), "anthropic:plan", { unattended: false, outside: false })).toBeUndefined();
    expect(accountUseRefusal(store(), "anthropic:plan")).toBeUndefined();
  });

  it("answers not_used_in_arc first when the account is off in Arc", () => {
    const held = store();
    held.arcUse = { "anthropic:plan": OFF };
    expect(accountUseRefusal(held, "anthropic:plan", { unattended: true, outside: true })).toBe("not_used_in_arc");
  });

  it("refuses no turn on a sign-in held on a computer, which carries no such switch", () => {
    expect(accountUseRefusal(store(), "openai:node-1", { unattended: true, outside: true })).toBeUndefined();
  });
});
