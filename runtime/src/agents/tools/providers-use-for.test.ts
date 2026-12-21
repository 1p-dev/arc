import { describe, expect, it } from "vitest";
import { formatUseForAccountName } from "./providers-use-for.js";

describe("formatUseForAccountName (:via: virtual account display)", () => {
  it("formats :via: profiles with human display name + via label and never raw via:cliproxy:a1", () => {
    expect(
      formatUseForAccountName("anthropic:via:cliproxy:a1", "anthropic", {
        accountName: "Claude 1",
        viaLabel: "CLIProxyAPI",
      }),
    ).toBe("Claude 1 · via CLIProxyAPI");
    expect(formatUseForAccountName("anthropic:via:cliproxy:a1", "anthropic")).toBe("Claude · via CLIProxyAPI");
    expect(formatUseForAccountName("google-antigravity:via:cliproxy:a8", "google-antigravity")).toBe(
      "Google Antigravity · via CLIProxyAPI",
    );
    expect(formatUseForAccountName("anthropic:via:cliproxy:a1", "anthropic")).not.toContain("via:cliproxy:a1");
  });

  it("never falls back to raw profile ids for direct accounts", () => {
    expect(formatUseForAccountName("openai:default", "openai")).toBe("ChatGPT");
    expect(formatUseForAccountName("openai:work", "openai")).toBe("ChatGPT");
    expect(formatUseForAccountName("openai:work", "openai", { accountName: "Work" })).toBe("ChatGPT (Work)");
  });
});
