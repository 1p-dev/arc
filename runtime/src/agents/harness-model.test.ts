import { beforeEach, describe, expect, it, vi } from "vitest";

// resolveHarnessModel composes the model router (resolveRoute) with the curated
// catalogue. Mock both seams so the branches are deterministic; modelKey (the
// ref formatter) and the logger run for real.
const mocks = vi.hoisted(() => ({
  resolveRoute: vi.fn(),
  curatedModelsForRole: vi.fn(),
}));
// Spread the real modules and override only the two seams — curated-models.js also
// exports CURATED, which model-selection.ts (pulled in via modelKey) needs at load.
vi.mock("./routing/router.js", async (orig) => ({
  ...(await orig<typeof import("./routing/router.js")>()),
  resolveRoute: mocks.resolveRoute,
}));
vi.mock("../catalog/curated-models.js", async (orig) => ({
  ...(await orig<typeof import("../catalog/curated-models.js")>()),
  curatedModelsForRole: mocks.curatedModelsForRole,
}));

const { resolveHarnessModel, resolveHarnessRoute } = await import("./harness-model.js");
const { resolveRoute, curatedModelsForRole } = mocks;

const ruleRoute = (provider: string, model: string) => ({
  primary: { provider, model },
  // Single-model rule => fallbacks is empty. The resolver must read primary, NOT
  // fallbacks[0] (the bug that silently dropped operator overrides).
  fallbacks: [] as string[],
  source: "rule" as const,
  matchedRuleId: "r",
});
const defaultRoute = () => ({
  primary: { provider: "anthropic", model: "claude-opus-4-8" },
  fallbacks: [] as string[],
  source: "default" as const,
});

describe("resolveHarnessModel", () => {
  beforeEach(() => {
    resolveRoute.mockReset();
    curatedModelsForRole.mockReset();
  });

  it("reads an operator rule from route.primary (single-model rule, empty fallbacks)", () => {
    resolveRoute.mockReturnValue(ruleRoute("openai-codex", "gpt-5.4"));
    expect(resolveHarnessModel("codex")).toBe("openai-codex/gpt-5.4");
    expect(curatedModelsForRole).not.toHaveBeenCalled();
  });

  it("queries the router on the harness:<name> scope", () => {
    resolveRoute.mockReturnValue(defaultRoute());
    curatedModelsForRole.mockReturnValue(["openai-codex/gpt-5.5"]);
    resolveHarnessModel("codex");
    expect(resolveRoute).toHaveBeenCalledWith(expect.objectContaining({ context: { scope: "harness:codex" } }));
  });

  it("codex with no rule falls back to the catalogue coding model for its provider", () => {
    resolveRoute.mockReturnValue(defaultRoute());
    curatedModelsForRole.mockReturnValue(["anthropic/claude-opus-4-8", "openai-codex/gpt-5.5"]);
    expect(resolveHarnessModel("codex")).toBe("openai-codex/gpt-5.5");
  });

  it("ignores a non-rule route source (does not adopt the cross-provider default)", () => {
    // source==="default" returns anthropic/claude-opus-4-8 — codex must NOT use it.
    resolveRoute.mockReturnValue(defaultRoute());
    curatedModelsForRole.mockReturnValue(["openai-codex/gpt-5.5"]);
    expect(resolveHarnessModel("codex")).toBe("openai-codex/gpt-5.5");
  });

  it("gemini (per-token) gets NO silent default without an operator rule", () => {
    resolveRoute.mockReturnValue(defaultRoute());
    curatedModelsForRole.mockReturnValue(["google/gemini-3.1-pro-preview"]);
    expect(resolveHarnessModel("gemini")).toBeUndefined();
  });

  it("gemini opts in when operator-routed (route wins over the per-token guard)", () => {
    resolveRoute.mockReturnValue(ruleRoute("google", "gemini-3.1-pro-preview"));
    expect(resolveHarnessModel("gemini")).toBe("google/gemini-3.1-pro-preview");
  });

  it("unknown/future harness with no rule keeps its baked default (undefined)", () => {
    resolveRoute.mockReturnValue(defaultRoute());
    expect(resolveHarnessModel("kimi")).toBeUndefined();
  });

  it("unknown/future harness is routable via the generic harness:<name> path", () => {
    resolveRoute.mockReturnValue(ruleRoute("kimi-coding", "kimi-k2-thinking"));
    expect(resolveHarnessModel("kimi")).toBe("kimi-coding/kimi-k2-thinking");
    expect(resolveRoute).toHaveBeenCalledWith(expect.objectContaining({ context: { scope: "harness:kimi" } }));
  });

  it("never throws — a router failure yields undefined (keep the baked default)", () => {
    resolveRoute.mockImplementation(() => {
      throw new Error("boom");
    });
    expect(resolveHarnessModel("codex")).toBeUndefined();
  });
});

describe("resolveHarnessRoute", () => {
  beforeEach(() => {
    resolveRoute.mockReset();
    curatedModelsForRole.mockReset();
  });

  it("carries the level written on the rule's chain entry for the routed model", () => {
    resolveRoute.mockReturnValue({
      ...ruleRoute("openai-codex", "gpt-5.4"),
      thinking: { "openai-codex/gpt-5.4": "low", "openai-codex/other": "high" },
    });
    expect(resolveHarnessRoute("codex")).toEqual({ model: "openai-codex/gpt-5.4", thinking: "low" });
  });

  it("carries no level when the rule's entry has none, or when the catalogue default answers", () => {
    resolveRoute.mockReturnValue(ruleRoute("openai-codex", "gpt-5.4"));
    expect(resolveHarnessRoute("codex")).toEqual({ model: "openai-codex/gpt-5.4" });

    resolveRoute.mockReturnValue(defaultRoute());
    curatedModelsForRole.mockReturnValue(["openai-codex/gpt-5.5"]);
    expect(resolveHarnessRoute("codex")).toEqual({ model: "openai-codex/gpt-5.5" });
  });
});
