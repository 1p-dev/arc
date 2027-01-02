import { describe, expect, it } from "vitest";
import { friendlyModelRef } from "@/components/assistant-ui/thread/cards";
import type { ModelChoice } from "@/monitors/hooks";

const row = (provider: string, id: string, name: string): ModelChoice => ({ provider, id, name });

describe("friendlyModelRef", () => {
  const catalogue: ModelChoice[] = [
    row("anthropic", "claude-haiku-5-5", "Claude Haiku 5.5"),
    row("modelstudio", "qwen3.7-plus", "Qwen3.7 Plus (Coding Plan)"),
    row("modelstudio-api", "qwen3.7-plus", "Qwen3.7 Plus"),
    row("volcengine-plan", "doubao-seed-2.1-pro", "Doubao Seed 2.1 Pro (Coding Plan)"),
    row("kimi", "k3", "Kimi K3 (subscription)"),
  ];

  it("resolves direct, router bare, and two-slash router references using maker names", () => {
    expect(friendlyModelRef("anthropic/claude-haiku-5-5", catalogue)).toBe("Claude Haiku 5.5");
    expect(friendlyModelRef("cliproxy/claude-haiku-5-5", catalogue)).toBe("Claude Haiku 5.5");
    expect(friendlyModelRef("cliproxy/anthropic/claude-haiku-5-5", catalogue)).toBe("Claude Haiku 5.5");
  });

  it("never picks a plan-provider name for a router model and falls back to the bare id", () => {
    expect(friendlyModelRef("cliproxy/qwen3.7-plus", catalogue)).toBe("Qwen3.7 Plus");
    expect(friendlyModelRef("cliproxy/modelstudio/qwen3.7-plus", catalogue)).toBe("Qwen3.7 Plus");
    expect(friendlyModelRef("cliproxy/doubao-seed-2.1-pro", catalogue)).toBe("doubao-seed-2.1-pro");
    expect(friendlyModelRef("cliproxy/k3", catalogue)).toBe("k3");
    expect(friendlyModelRef("modelstudio/qwen3.7-plus", catalogue)).toBe("Qwen3.7 Plus (Coding Plan)");
    expect(friendlyModelRef("kimi/k3", catalogue)).toBe("Kimi K3 (subscription)");
  });
});
