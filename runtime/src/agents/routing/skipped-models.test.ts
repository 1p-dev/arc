import { describe, expect, it } from "vitest";
import { skippedModelCause, skippedModelsProblem } from "./skipped-models.js";

describe("skipped models in an order: the log names the cause", () => {
  it("a provider with no credentials is 'provider not connected', not 'not in catalogue'", () => {
    const connected = new Set(["anthropic", "openai"]);
    expect(skippedModelCause("moonshot", connected)).toBe("provider_not_connected");
    expect(skippedModelCause("anthropic", connected)).toBe("not_in_catalogue");
  });

  it("with no connection data it never blames the provider", () => {
    expect(skippedModelCause("moonshot", undefined)).toBe("not_in_catalogue");
    expect(skippedModelCause("moonshot", new Set())).toBe("not_in_catalogue");
  });

  it("one line per order lists each model with its own cause", () => {
    expect(skippedModelsProblem([{ key: "moonshot/kimi-k3", cause: "provider_not_connected" }])).toBe(
      "skipping 1 model: moonshot/kimi-k3 (provider not connected)",
    );
    expect(
      skippedModelsProblem([
        { key: "moonshot/kimi-k3", cause: "provider_not_connected" },
        { key: "anthropic/gone", cause: "not_in_catalogue" },
      ]),
    ).toBe("skipping 2 models: moonshot/kimi-k3 (provider not connected), anthropic/gone (not in catalogue)");
  });

  it("an order that skips nothing says nothing", () => {
    expect(skippedModelsProblem([])).toBeUndefined();
  });
});
