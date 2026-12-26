import { describe, expect, it } from "vitest";
import { type AccountFacts, availabilityContextForNonOwnerChat, judgeAccount, stepModelRef } from "./account-check.js";

const STEP = {
  provider: "openai-codex",
  model: "gpt-6.2-astra",
  name: "GPT-6.2 Astra",
  account: "Work",
  profileId: "openai-codex:work",
  bill: "may_bill" as const,
};

function facts(over: Partial<AccountFacts> = {}): AccountFacts {
  return { choice: "use", step: STEP, status: "ready", picked: false, pausedByArc: false, bill: "may_bill", ...over };
}

const PAID = { ...STEP, bill: "bills" as const };

describe("judgeAccount", () => {
  it("names the model with its account", () => {
    expect(stepModelRef(STEP)).toBe("openai-codex/gpt-6.2-astra@openai-codex:work");
  });

  it("lets a ready account answer", () => {
    expect(judgeAccount(facts())).toEqual({ ok: true });
  });

  it.each([
    "not_in_pool",
    "disabled_account",
    "disabled_provider",
    "disabled_upstream",
    "not_used_in_arc",
    "not_for_others",
    "auth_expired",
    "model_not_served_by_account",
    "cooldown_account_model",
    "cooldown_account",
    "extension_not_installed",
    undefined,
  ] as const)("lets no button use an account that is %s", (status) => {
    for (const choice of ["use", "paid", "again"] as const) {
      expect(judgeAccount(facts({ choice, status, step: PAID, bill: "bills" }))).toMatchObject({
        ok: false,
        reason: "account_unavailable",
      });
    }
  });

  it("uses an account kept for a pick only on the paid button, or again when it is the chat's pick", () => {
    const status = "only_when_picked_account" as const;
    expect(judgeAccount(facts({ status })).ok).toBe(false);
    expect(judgeAccount(facts({ status, choice: "again" })).ok).toBe(false);
    expect(judgeAccount(facts({ status, choice: "again", picked: true })).ok).toBe(true);
    expect(judgeAccount(facts({ status, choice: "paid", step: PAID, bill: "bills" })).ok).toBe(true);
  });

  it("tries again past a pause of Arc's own, and past nothing else", () => {
    const status = "cooldown_account" as const;
    expect(judgeAccount(facts({ status, choice: "again", pausedByArc: true })).ok).toBe(true);
    expect(judgeAccount(facts({ status, choice: "again" })).ok).toBe(false);
    expect(judgeAccount(facts({ status, pausedByArc: true })).ok).toBe(false);
    expect(judgeAccount(facts({ status: "connection_unreachable", choice: "again" })).ok).toBe(true);
  });

  it("stops when the account can cost more than the card said", () => {
    const refused = { ok: false, reason: "bill_changed" };
    expect(judgeAccount(facts({ bill: "bills" }))).toMatchObject(refused);
    expect(judgeAccount(facts({ bill: "plan_credits" }))).toMatchObject(refused);
    expect(judgeAccount(facts({ step: { ...STEP, bill: "cannot_bill" } }))).toMatchObject(refused);
    expect(judgeAccount(facts({ choice: "again", bill: "bills" }))).toMatchObject(refused);
  });

  it("checks unattended availability for scheduled chats and outside availability for contact chats", () => {
    expect(availabilityContextForNonOwnerChat("agent:main:cron:daily", { sessionId: "s1", updatedAt: 0 })).toEqual({
      unattended: true,
    });
    expect(
      availabilityContextForNonOwnerChat("agent:main:aa:chat", {
        sessionId: "s1",
        updatedAt: 0,
        messageOrigin: "cron",
      }),
    ).toEqual({ unattended: true });
    expect(
      availabilityContextForNonOwnerChat("agent:main:telegram:direct:7", {
        sessionId: "s1",
        updatedAt: 0,
        messageOrigin: "direct",
      }),
    ).toEqual({ outside: true });
  });

  it("uses an account that bills on the paid button only", () => {
    expect(judgeAccount(facts({ choice: "paid", step: PAID, bill: "bills" })).ok).toBe(true);
    expect(judgeAccount(facts({ choice: "use", step: PAID, bill: "bills" }))).toMatchObject({ reason: "bill_changed" });
    expect(judgeAccount(facts({ choice: "again", step: PAID, bill: "bills" })).ok).toBe(true);
  });
});
