import { describe, expect, it } from "vitest";
import { endpointServesProvider } from "./provider-dispatch-prepare.js";

describe("endpointServesProvider", () => {
  it("serves GitHub Copilot's accounts to a harness session's key alone, and every other provider to any key", () => {
    expect(endpointServesProvider("github-copilot", { harness: true })).toBe(true);
    expect(endpointServesProvider("github-copilot", { harness: false })).toBe(false);
    expect(endpointServesProvider("openai", { harness: false })).toBe(true);
    expect(endpointServesProvider("kimi", { harness: true })).toBe(true);
  });
});
