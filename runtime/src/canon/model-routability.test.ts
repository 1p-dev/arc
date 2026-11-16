import { describe, expect, it } from "vitest";
import {
  DECIDING_LEVELS,
  describeModelNotRoutableReason,
  describeNeedsOk,
  isModelSwitch,
  MODEL_SWITCHES,
  resolveRowRoutability,
} from "./model-routability.js";

describe("the routable-model rule (canon): a row is a model on an account, and the levels meet in one order", () => {
  const blocked = new Set(["openai/gpt-6"]);
  const allowed = new Set(["openai/gpt-6-mini"]);

  it("is routable when nothing above answers, and says nothing decided it", () => {
    expect(
      resolveRowRoutability({
        kind: "chat",
        modelKey: "anthropic/opus",
        blockedModels: blocked,
        allowedModels: allowed,
      }),
    ).toEqual({ routable: true, decidedBy: "nothing" });
  });

  it("is not routable when the operator blocked the model, and drops as model_not_routable", () => {
    expect(resolveRowRoutability({ kind: "chat", modelKey: "openai/gpt-6", blockedModels: blocked })).toEqual({
      routable: false,
      level: "model",
      decidedBy: "blocked",
      reason: "model_placed_not_routable",
      drop: "model_not_routable",
    });
    expect(describeModelNotRoutableReason("model_placed_not_routable")).toContain("blocked");
  });

  it("is not routable when the account is kept out, and drops as account_not_routable", () => {
    expect(
      resolveRowRoutability({ kind: "chat", modelKey: "anthropic/opus", accountReason: "placed_not_routable" }),
    ).toMatchObject({ routable: false, level: "account", decidedBy: "account", drop: "account_not_routable" });
  });

  it("is routable for an allowed model when its kept-out account cannot bill: allowed answers before the account", () => {
    expect(
      resolveRowRoutability({
        kind: "chat",
        modelKey: "openai/gpt-6-mini",
        accountReason: "placed_not_routable",
        accountCanBill: false,
        allowedModels: allowed,
        blockedModels: blocked,
      }),
    ).toEqual({ routable: true, decidedBy: "allowed" });
  });

  // Frank, 2026-11-16: nothing that can bill is used automatically until the operator said yes for that use.
  it("holds an allowed model for the operator's OK when its kept-out account can bill", () => {
    expect(
      resolveRowRoutability({
        kind: "image-generation",
        modelKey: "openai/gpt-6-mini",
        accountReason: "placed_not_routable",
        accountCanBill: true,
        allowedModels: allowed,
      }),
    ).toEqual({
      routable: false,
      level: "account",
      decidedBy: "account",
      reason: "placed_not_routable",
      drop: "account_not_routable",
      needsOk: true,
    });
    expect(describeNeedsOk("image-generation")).toBe("account not allowed for image-generation");
  });

  it("fails closed: a kept-out account that does not say whether it bills is read as one that can", () => {
    expect(
      resolveRowRoutability({
        kind: "judgement",
        modelKey: "openai/gpt-6-mini",
        accountReason: "placed_not_routable",
        allowedModels: allowed,
      }),
    ).toMatchObject({ routable: false, needsOk: true });
  });

  it("asks nothing of billing for an allowed model whose account is routable, nor marks a plain kept-out row", () => {
    expect(
      resolveRowRoutability({
        kind: "chat",
        modelKey: "openai/gpt-6-mini",
        accountCanBill: true,
        allowedModels: allowed,
      }),
    ).toEqual({ routable: true, decidedBy: "allowed" });
    expect(
      resolveRowRoutability({ kind: "chat", modelKey: "anthropic/opus", accountReason: "placed_not_routable" }),
    ).not.toHaveProperty("needsOk");
  });

  it("reports the account before a block: the account is the broader level", () => {
    expect(
      resolveRowRoutability({
        kind: "chat",
        modelKey: "openai/gpt-6",
        accountReason: "placed_not_routable",
        blockedModels: blocked,
      }),
    ).toMatchObject({ routable: false, level: "account", decidedBy: "account" });
  });

  // The level order of section 05 as one table: off (the caller's), then allowed, the account, blocked, nothing.
  it.each([
    { allowed: true, account: true, blocked: true, expected: "allowed" },
    { allowed: true, account: false, blocked: true, expected: "allowed" },
    { allowed: true, account: true, blocked: true, bills: true, expected: "account" },
    { allowed: false, account: true, blocked: true, expected: "account" },
    { allowed: false, account: true, blocked: false, expected: "account" },
    { allowed: false, account: false, blocked: true, expected: "blocked" },
    { allowed: false, account: false, blocked: false, expected: "nothing" },
  ])("decides by %j", ({ allowed: isAllowed, account, blocked: isBlocked, bills, expected }) => {
    const verdict = resolveRowRoutability({
      kind: "spoken-replies",
      modelKey: "p/m",
      ...(account ? { accountReason: "placed_not_routable" as const, accountCanBill: bills === true } : {}),
      allowedModels: new Set(isAllowed ? ["p/m"] : []),
      blockedModels: new Set(isBlocked ? ["p/m"] : []),
    });
    expect(verdict.decidedBy).toBe(expected);
  });

  it("knows the five levels, off being the caller's", () => {
    expect([...DECIDING_LEVELS]).toEqual(["off", "allowed", "account", "blocked", "nothing"]);
    // "off" (2026-11-15) turns a model off for one kind: the resolver and the callers read it, before this rule.
    expect([...MODEL_SWITCHES]).toEqual(["always", "never", "off"]);
    expect(isModelSwitch("always")).toBe(true);
    expect(isModelSwitch("off")).toBe(true);
    expect(isModelSwitch("sometimes")).toBe(false);
  });
});
