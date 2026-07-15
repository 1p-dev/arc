import { describe, expect, it } from "vitest";
import { resolveCacheRetention } from "./anthropic-stream-wrappers.js";

describe("resolveCacheRetention", () => {
  it("defaults direct Anthropic to short retention", () => {
    expect(resolveCacheRetention(undefined, "anthropic")).toBe("short");
  });

  it("respects explicit Anthropic retention", () => {
    expect(resolveCacheRetention({ cacheRetention: "none" }, "anthropic")).toBe("none");
    expect(resolveCacheRetention({ cacheRetention: "long" }, "anthropic")).toBe("long");
  });

  it("maps legacy Anthropic cache TTL values", () => {
    expect(resolveCacheRetention({ cacheControlTtl: "5m" }, "anthropic")).toBe("short");
    expect(resolveCacheRetention({ cacheControlTtl: "1h" }, "anthropic")).toBe("long");
  });

  it("prefers explicit retention over the legacy TTL", () => {
    expect(
      resolveCacheRetention({ cacheRetention: "none", cacheControlTtl: "1h" }, "anthropic"),
    ).toBe("none");
  });

  it("defaults direct OpenAI to short retention", () => {
    expect(resolveCacheRetention(undefined, "openai")).toBe("short");
  });

  it("passes configured retention to direct OpenAI", () => {
    expect(resolveCacheRetention({ cacheRetention: "none" }, "openai")).toBe("none");
    expect(resolveCacheRetention({ cacheRetention: "long" }, "openai")).toBe("long");
  });

  it("only enables Bedrock retention when explicitly configured", () => {
    expect(resolveCacheRetention(undefined, "amazon-bedrock")).toBeUndefined();
    expect(resolveCacheRetention({ cacheRetention: "long" }, "amazon-bedrock")).toBe("long");
  });

  it("ignores cache retention for unrelated providers", () => {
    expect(resolveCacheRetention({ cacheRetention: "long" }, "openrouter")).toBeUndefined();
  });
});
