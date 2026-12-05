import { describe, expect, it } from "vitest";
import { resolveProviderDisplay } from "./provider-display.js";

describe("resolveProviderDisplay", () => {
  it("returns Google vendor and product title for google-antigravity", () => {
    expect(resolveProviderDisplay("google-antigravity")).toEqual({
      provider: "google-antigravity",
      name: "Google Antigravity",
      vendor: "Google",
      productTitle: "Google Antigravity",
    });
  });

  it("returns known brand, vendor, and product title for Gemini and Claude", () => {
    expect(resolveProviderDisplay("google")).toEqual({
      provider: "google",
      name: "Gemini",
      vendor: "Google",
      productTitle: "Google Gemini",
    });
    expect(resolveProviderDisplay("anthropic")).toEqual({
      provider: "anthropic",
      name: "Claude",
      vendor: "Anthropic",
      productTitle: "Claude Code",
    });
  });

  it("prettifies unknown provider ids instead of returning a raw slug", () => {
    expect(resolveProviderDisplay("custom-vendor-ai")).toEqual({
      provider: "custom-vendor-ai",
      name: "Custom Vendor Ai",
    });
  });
});
