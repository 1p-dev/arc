import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The account-use switches (Use in Arc, T-1206) name no provider in their shared code (Frank, 27 Nov 2026: providers are
// extensions that can be swapped). A provider's defaults, warning and training facts come from its catalogue file.

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const FEATURE_FILES = [
  "runtime/src/canon/account-use.ts",
  "runtime/src/agents/auth-profiles/account-use.ts",
  "runtime/src/agents/auth-profiles/account-use-refusal.ts",
  "runtime/src/gateway/server-methods/providers-account-use.ts",
  "runtime/src/gateway/server-methods/onboard-account-use.ts",
  "runtime/src/agents/tools/providers-account-use.ts",
];

const PROVIDER_WORDS = /antigravity|kimi|google|gemini|claude|anthropic|codex|openai|chatgpt|copilot|github|grok|xai/i;

describe("the account-use switches name no provider", () => {
  it.each(FEATURE_FILES)("%s", (file) => {
    const text = fs.readFileSync(path.join(REPO, file), "utf8");
    const named = text
      .split("\n")
      .flatMap((line, index) => (PROVIDER_WORDS.test(line) ? [`${index + 1}: ${line}`] : []));
    expect(named).toEqual([]);
  });
});
