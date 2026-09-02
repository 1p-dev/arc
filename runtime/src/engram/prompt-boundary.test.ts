import { describe, expect, it } from "vitest";
import { readEngramBasePrompt } from "./base-prompt.js";
import { resolveEngramPromptBuildResult } from "./prompt-boundary.js";

describe("Engram prompt boundary", () => {
  it("uses the gateway-owned base prompt without consulting plugin hooks", async () => {
    await expect(resolveEngramPromptBuildResult({})).resolves.toEqual({
      canonicalPromptAvailable: true,
      systemPrompt: readEngramBasePrompt(),
    });
  });
});
