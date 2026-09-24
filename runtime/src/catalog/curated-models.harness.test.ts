import { describe, expect, it } from "vitest";
import { harnessModelIdFor } from "./curated-models.js";

describe("harnessModelIdFor", () => {
  it("codex: returns the bare model id advertised by the adapter", () => {
    expect(harnessModelIdFor("codex", "some-provider/some-model")).toBe("some-model");
    expect(harnessModelIdFor("codex", "some-model")).toBe("some-model");
  });

  it("codex: strips legacy effort suffixes because effort is a separate config option", () => {
    expect(harnessModelIdFor("codex", "some-provider/some-model[medium]")).toBe("some-model");
    expect(harnessModelIdFor("codex", "some-model[high]")).toBe("some-model");
  });

  // These cases name model FAMILIES, not catalogue rows: harnessModelIdFor maps
  // an id onto the acpx claude tier by the words opus / haiku / sonnet in it.
  // That mapping is logic keyed on id text, which the no-ids-in-code stage
  // ({L3}) owns; the ids here go with it.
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
    expect(harnessModelIdFor("kimi", "some-provider/some-model")).toBe("some-model");
    expect(harnessModelIdFor("gemini", "another-provider/another-model")).toBe("another-model");
  });
});
