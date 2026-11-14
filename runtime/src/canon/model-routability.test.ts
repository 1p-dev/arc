import { describe, expect, it } from "vitest";
import { describeModelNotRoutableReason, resolveRowRoutability } from "./model-routability.js";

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
