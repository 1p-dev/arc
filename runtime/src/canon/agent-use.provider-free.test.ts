import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The "Let my agents use it" switch names no provider in its shared code or its UI (Frank, 27 Nov 2026: "we have to
// properly untangle the code so it's all provider by extensions / providers that can be swapped over"). A provider's
// default and note come from its own source: its catalogue file, or the sign-in hook of the harness whose accounts they
// are. This reads the feature's files and fails on any provider's id or name in them, comments included.

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const FEATURE_FILES = [
  "runtime/src/canon/agent-use.ts",
  "runtime/src/agents/auth-profiles/agent-use.ts",
  "runtime/src/agents/harness-permissions/agent-use.ts",
  "runtime/src/agents/harness-permissions/agent-use-confirm.ts",
  "runtime/src/agents/harness-permissions/agent-use-facts.runtime.ts",
  "runtime/src/agents/tools/providers-agent-use.ts",
  "runtime/src/gateway/server-methods/providers-agent-use.ts",
  "runtime/src/gateway/server-methods/onboard-agent-use.ts",
  "ui/src/lib/agentUse.ts",
  "ui/src/components/settings/agent-use/AccountAgentUse.tsx",
];

const PROVIDER_WORDS = /antigravity|kimi|google|gemini|claude|anthropic|codex|openai|chatgpt|copilot|github|grok|xai/i;

describe("the agent-use switch names no provider", () => {
  it.each(FEATURE_FILES)("%s", (file) => {
    const text = fs.readFileSync(path.join(REPO, file), "utf8");
    const named = text
      .split("\n")
      .flatMap((line, index) => (PROVIDER_WORDS.test(line) ? [`${index + 1}: ${line}`] : []));
    expect(named).toEqual([]);
  });
});
