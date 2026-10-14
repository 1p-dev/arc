import { describe, expect, it } from "vitest";
import { resolveCanonicalCliHarness } from "./claude-cli-provision.js";

describe("resolveCanonicalCliHarness", () => {
  it("recognizes only Player One-managed CLI OAuth harnesses", () => {
    expect(resolveCanonicalCliHarness(" Claude ")).toBe("claude");
    expect(resolveCanonicalCliHarness("CODEX")).toBe("codex");
    expect(resolveCanonicalCliHarness("gemini")).toBeUndefined();
    expect(resolveCanonicalCliHarness("kimi")).toBeUndefined();
    expect(resolveCanonicalCliHarness(undefined)).toBeUndefined();
  });
});
