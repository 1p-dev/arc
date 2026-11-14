import { describe, expect, it } from "vitest";
import { describeModelNotRoutableReason, keyKeptOutOfKind, resolveRowRoutability } from "./model-routability.js";

describe("the routable-model rule (canon): a row is a model on an account, and both must be routable", () => {
  const listed = new Set(["openai/gpt-6"]);

  it("is routable when neither the account nor the model is kept out", () => {
    expect(resolveRowRoutability({ modelKey: "anthropic/opus", notRoutableModels: listed })).toEqual({
      routable: true,
    });
  });

  it("is not routable when the model is in the Not routable list, and drops as model_not_routable", () => {
    expect(resolveRowRoutability({ modelKey: "openai/gpt-6", notRoutableModels: listed })).toEqual({
      routable: false,
      level: "model",
      reason: "model_placed_not_routable",
      drop: "model_not_routable",
    });
    expect(describeModelNotRoutableReason("model_placed_not_routable")).toContain("Not routable");
  });

  it("is not routable when the account is kept out, and drops as account_not_routable", () => {
    expect(
      resolveRowRoutability({
        modelKey: "anthropic/opus",
        accountReason: "placed_not_routable",
        notRoutableModels: listed,
      }),
    ).toMatchObject({ routable: false, level: "account", drop: "account_not_routable" });
  });

  it("reports the broader level when both apply: account before model", () => {
    expect(
      resolveRowRoutability({
        modelKey: "openai/gpt-6",
        accountReason: "placed_not_routable",
        notRoutableModels: listed,
      }),
    ).toMatchObject({ routable: false, level: "account" });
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
        modelKey: "google/img",
        accountReason: keyKeptOutOfKind(key),
        notRoutableModels: new Set(),
      }),
    ).toMatchObject({ routable: false, drop: "account_not_routable" });
  });
});
