import { describe, expect, it } from "vitest";
import {
  DECIDING_LEVELS,
  describeModelNotRoutableReason,
  isModelSwitch,
  keyKeptOutOfKind,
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

  it("is routable for an allowed model even when its account is kept out: allowed answers before the account", () => {
    expect(
      resolveRowRoutability({
        kind: "chat",
        modelKey: "openai/gpt-6-mini",
        accountReason: "placed_not_routable",
        allowedModels: allowed,
        blockedModels: blocked,
      }),
    ).toEqual({ routable: true, decidedBy: "allowed" });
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
    { allowed: false, account: true, blocked: true, expected: "account" },
    { allowed: false, account: true, blocked: false, expected: "account" },
    { allowed: false, account: false, blocked: true, expected: "blocked" },
    { allowed: false, account: false, blocked: false, expected: "nothing" },
  ])("decides by %j", ({ allowed: isAllowed, account, blocked: isBlocked, expected }) => {
    const verdict = resolveRowRoutability({
      kind: "spoken-replies",
      modelKey: "p/m",
      ...(account ? { accountReason: "placed_not_routable" as const } : {}),
      allowedModels: new Set(isAllowed ? ["p/m"] : []),
      blockedModels: new Set(isBlocked ? ["p/m"] : []),
    });
    expect(verdict.decidedBy).toBe(expected);
  });

  it("knows the five levels, off being the caller's", () => {
    expect([...DECIDING_LEVELS]).toEqual(["off", "allowed", "account", "blocked", "nothing"]);
    expect([...MODEL_SWITCHES]).toEqual(["always", "never"]);
    expect(isModelSwitch("always")).toBe(true);
    expect(isModelSwitch("sometimes")).toBe(false);
  });
});

describe("an API key for a kind a plan account also serves (canon)", () => {
  const key = { paidPerUse: true, planServesKind: true, placedByOperator: false };

  it("is kept out, whatever place the key holds for chat", () => {
    expect(keyKeptOutOfKind(key)).toBe("placed_not_routable");
  });

  it("is routable where no plan account serves the kind, or when the account is not a key", () => {
    expect(keyKeptOutOfKind({ ...key, planServesKind: false })).toBeUndefined();
    expect(keyKeptOutOfKind({ ...key, paidPerUse: false })).toBeUndefined();
  });

  it("is routable for a row the operator placed, and the answer joins the account level", () => {
    expect(keyKeptOutOfKind({ ...key, placedByOperator: true })).toBeUndefined();
    expect(
      resolveRowRoutability({
        kind: "image-generation",
        modelKey: "google/img",
        accountReason: keyKeptOutOfKind(key),
      }),
    ).toMatchObject({ routable: false, drop: "account_not_routable" });
  });
});
