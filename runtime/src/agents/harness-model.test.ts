import { beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../test/helpers/optional-addons.js";

// resolveHarnessModel composes the model router (resolveRoute) with the curated
// catalogue. Mock both seams so the branches are deterministic; modelKey (the
// ref formatter) and the logger run for real. The model ids are fakes: both
// seams are doubles, so no id here is read from the catalogue.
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

const { harnessRunsOnPlan, resolveHarnessModel, resolveHarnessRoute, resolveHarnessRuleThinking } =
  await import("./harness-model.js");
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
  primary: { provider: "anthropic", model: "fake-claude-model" },
  fallbacks: [] as string[],
  source: "default" as const,
});

describe("resolveHarnessModel", () => {
  beforeEach(() => {
    resolveRoute.mockReset();
    curatedModelsForRole.mockReset();
  });

  it("reads an operator rule from route.primary (single-model rule, empty fallbacks)", () => {
    resolveRoute.mockReturnValue(ruleRoute("openai-codex", "fake-codex-model"));
    expect(resolveHarnessModel("codex")).toBe("openai-codex/fake-codex-model");
    expect(curatedModelsForRole).not.toHaveBeenCalled();
  });

  it("queries the router on the harness:<name> scope", () => {
    resolveRoute.mockReturnValue(defaultRoute());
    curatedModelsForRole.mockReturnValue(["openai-codex/fake-codex-default"]);
    resolveHarnessModel("codex");
    expect(resolveRoute).toHaveBeenCalledWith(expect.objectContaining({ context: { scope: "harness:codex" } }));
  });

  it("codex with no rule falls back to the catalogue coding model for its provider", () => {
    resolveRoute.mockReturnValue(defaultRoute());
    curatedModelsForRole.mockReturnValue(["anthropic/fake-claude-model", "openai-codex/fake-codex-default"]);
    expect(resolveHarnessModel("codex")).toBe("openai-codex/fake-codex-default");
  });

  it("ignores a non-rule route source (does not adopt the cross-provider default)", () => {
    // source==="default" returns anthropic/fake-claude-model, which codex must NOT use.
    resolveRoute.mockReturnValue(defaultRoute());
    curatedModelsForRole.mockReturnValue(["openai-codex/fake-codex-default"]);
    expect(resolveHarnessModel("codex")).toBe("openai-codex/fake-codex-default");
  });

  it("gemini (per-token) gets NO silent default without an operator rule", () => {
    resolveRoute.mockReturnValue(defaultRoute());
    curatedModelsForRole.mockReturnValue(["google/fake-gemini-model"]);
    expect(resolveHarnessModel("gemini")).toBeUndefined();
  });

  it("gemini opts in when operator-routed (route wins over the per-token guard)", () => {
    resolveRoute.mockReturnValue(ruleRoute("google", "fake-gemini-model"));
    expect(resolveHarnessModel("gemini")).toBe("google/fake-gemini-model");
  });

  it("a harness with no provider of its own and no rule keeps its baked default (undefined)", () => {
    resolveRoute.mockReturnValue(defaultRoute());
    curatedModelsForRole.mockReturnValue(["anthropic/fake-claude-model", "kimi/fake-kimi-model"]);
    expect(resolveHarnessModel("opencode")).toBeUndefined();
  });

  it("a harness with no provider of its own is routable via the generic harness:<name> path", () => {
    resolveRoute.mockReturnValue(ruleRoute("anthropic", "fake-claude-model"));
    expect(resolveHarnessModel("opencode")).toBe("anthropic/fake-claude-model");
    expect(resolveRoute).toHaveBeenCalledWith(expect.objectContaining({ context: { scope: "harness:opencode" } }));
  });

  it("kimi with no rule runs on the catalogue's coding model of Kimi Code, its own plan", () => {
    resolveRoute.mockReturnValue(defaultRoute());
    curatedModelsForRole.mockReturnValue(["anthropic/fake-claude-model", "kimi/fake-kimi-model"]);
    expect(resolveHarnessModel("kimi")).toBe("kimi/fake-kimi-model");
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
      ...ruleRoute("openai-codex", "fake-codex-model"),
      thinking: { "openai-codex/fake-codex-model": "low", "openai-codex/other": "high" },
    });
    expect(resolveHarnessRoute("codex")).toEqual({
      model: "openai-codex/fake-codex-model",
      source: "rule",
      thinking: "low",
    });
  });

  it("carries no level when the rule's entry has none, or when the catalogue default answers", () => {
    resolveRoute.mockReturnValue(ruleRoute("openai-codex", "fake-codex-model"));
    expect(resolveHarnessRoute("codex")).toEqual({ model: "openai-codex/fake-codex-model", source: "rule" });

    resolveRoute.mockReturnValue(defaultRoute());
    curatedModelsForRole.mockReturnValue(["openai-codex/fake-codex-default"]);
    expect(resolveHarnessRoute("codex")).toEqual({ model: "openai-codex/fake-codex-default", source: "catalogue" });
  });
});

describe("resolveHarnessRuleThinking", () => {
  beforeEach(() => {
    resolveRoute.mockReset();
  });

  it("returns the level for primary and fallback entries in the harness rule", () => {
    resolveRoute.mockReturnValue({
      ...ruleRoute("anthropic", "fake-opus"),
      thinking: { "anthropic/fake-opus": "low", "1p-provider/fake-sonnet": "high" },
    });
    expect(resolveHarnessRuleThinking("claude", "anthropic/fake-opus")).toBe("low");
    expect(resolveHarnessRuleThinking("claude", "1p-provider/fake-sonnet")).toBe("high");
    expect(resolveHarnessRuleThinking("claude", "1p-provider/no-level")).toBeUndefined();
  });

  it("returns undefined for non-rule routes or malformed refs", () => {
    resolveRoute.mockReturnValue({ ...defaultRoute(), thinking: { "anthropic/fake-claude-model": "high" } });
    expect(resolveHarnessRuleThinking("claude", "anthropic/fake-claude-model")).toBeUndefined();
    expect(resolveHarnessRuleThinking("claude", "bare-model")).toBeUndefined();
  });
});

describe("harnessRunsOnPlan, from the catalogue's account block", () => {
  // The same answers the hand-kept subscription flags gave before the account
  // block carried them: claude and codex run on a plan (claude through its
  // sign-in), Kimi Code's every account is one, gemini bills per token, and a
  // harness with no provider (OpenCode) is on none.
  // Claude runs on a plan through its sign-in, which the Claude sign-in add-on supplies.
  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))("claude runs on a plan: true", () => {
    expect(harnessRunsOnPlan("claude")).toBe(true);
  });
  it.each([
    ["codex", true],
    ["gemini", false],
    ["kimi", true],
    ["opencode", false],
  ])("%s runs on a plan: %s", (harness, onPlan) => {
    expect(harnessRunsOnPlan(harness)).toBe(onPlan);
  });
});
