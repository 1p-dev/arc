import { describe, expect, it } from "vitest";
import { harnessModelIdFor } from "./curated-models.js";

describe("harnessModelIdFor", () => {
  it("codex: strips the provider and appends a [high] effort suffix", () => {
    expect(harnessModelIdFor("codex", "openai-codex/gpt-5.5")).toBe("gpt-5.5[high]");
    expect(harnessModelIdFor("codex", "gpt-5.6-terra")).toBe("gpt-5.6-terra[high]");
  });

  it("codex: keeps an explicit effort suffix (idempotent)", () => {
    expect(harnessModelIdFor("codex", "openai-codex/gpt-5.5[medium]")).toBe("gpt-5.5[medium]");
    expect(harnessModelIdFor("codex", "gpt-5.5[high]")).toBe("gpt-5.5[high]");
  });

  it("claude: maps catalogue API ids to acpx symbolic tiers, version-agnostically", () => {
    expect(harnessModelIdFor("claude", "anthropic/claude-opus-4-8")).toBe("opus");
    expect(harnessModelIdFor("claude", "anthropic/claude-opus-9-2")).toBe("opus");
    expect(harnessModelIdFor("claude", "anthropic/claude-haiku-4-5-20251001")).toBe("haiku");
    expect(harnessModelIdFor("claude", "anthropic/claude-sonnet-4-6")).toBe("default");
  });

  it("claude: passes an already-symbolic tier through (idempotent)", () => {
    expect(harnessModelIdFor("claude", "opus")).toBe("opus");
    expect(harnessModelIdFor("claude", "default")).toBe("default");
    expect(harnessModelIdFor("claude", "sonnet[1m]")).toBe("sonnet[1m]");
  });

  it("unknown/future harness: passes the bare catalogue id through (best-effort)", () => {
    expect(harnessModelIdFor("kimi", "kimi-coding/kimi-k2-thinking")).toBe("kimi-k2-thinking");
    expect(harnessModelIdFor("gemini", "google/gemini-3.1-pro-preview")).toBe(
      "gemini-3.1-pro-preview",
    );
  });
});
