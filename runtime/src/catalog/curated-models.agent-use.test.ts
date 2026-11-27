import { describe, expect, it } from "vitest";
import { curatedProviderAccount } from "./curated-models.js";

describe("the catalogue's agent-use defaults (A-1127-11)", () => {
  it("the bundled catalogue carries the defaults and Kimi's note", () => {
    expect(curatedProviderAccount("kimi")).toMatchObject({
      agentUseDefault: "off",
      agentUseNote:
        "Kimi's plan is for your own interactive use. If your agents hand it work, Kimi may limit or close access on this account.",
    });
    for (const provider of ["anthropic", "openai-codex", "xai", "github-copilot"]) {
      expect(curatedProviderAccount(provider)?.agentUseDefault).toBe("on");
      expect(curatedProviderAccount(provider)?.agentUseNote).toBeUndefined();
    }
  });
});
