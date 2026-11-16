/**
 * The background jobs that ask for a need without saying so: the router reads
 * their need from their surface or scope. The operator ruled each one
 * (2026-09-25: "fold -cheap, titles cheap, summaries cheap").
 */
import { describe, expect, it } from "vitest";
import {
  AUTO_TITLE_ROUTING_SCOPE,
  BROWSER_LOCATE_ROUTING_SCOPE,
  BUILT_IN_NEEDS,
  MODEL_RECOMMEND_ROUTING_SCOPE,
  builtInNeed,
  describeDefaultRules,
  FLOWDOWN_LINT_ROUTING_SCOPE,
  SEARCH_RANKING_ROUTING_SCOPE,
  SUMMARISE_FILE_ROUTING_SCOPE,
  TEAM_PLACEMENT_ROUTING_SCOPE,
} from "./needs.js";

describe("the built-in needs", () => {
  it("give Fold, chat titles and summarise_file's summaries the cheap model", () => {
    expect(builtInNeed({ surface: "fold" })).toBe("cheap");
    expect(builtInNeed({ scope: AUTO_TITLE_ROUTING_SCOPE })).toBe("cheap");
    expect(builtInNeed({ scope: SUMMARISE_FILE_ROUTING_SCOPE })).toBe("cheap");
    expect(builtInNeed({ surface: " FOLD " })).toBe("cheap");
  });

  it("give context_search's ranking the fast model", () => {
    expect(SEARCH_RANKING_ROUTING_SCOPE).toBe("search-ranking");
    expect(builtInNeed({ scope: SEARCH_RANKING_ROUTING_SCOPE })).toBe("fast");
  });

  it("give the browser tool's element locate the fast model (private-repo/1p/plans/browser-locate/)", () => {
    expect(BROWSER_LOCATE_ROUTING_SCOPE).toBe("browser-locate");
    expect(builtInNeed({ scope: BROWSER_LOCATE_ROUTING_SCOPE })).toBe("fast");
    expect(BUILT_IN_NEEDS).toHaveLength(7);
  });

  it("give a model recommendation's chat fallback the fast model", () => {
    expect(MODEL_RECOMMEND_ROUTING_SCOPE).toBe("model-recommend");
    expect(builtInNeed({ scope: MODEL_RECOMMEND_ROUTING_SCOPE })).toBe("fast");
  });

  // The helper chooser asks for the fast pick (helper-model.runtime.ts), so
  // the routing page says the same need the chooser takes.
  it("give team placement's chat model the fast model, as search ranking's (private-repo/1p/plans/teams/)", () => {
    expect(TEAM_PLACEMENT_ROUTING_SCOPE).toBe("team-placement");
    expect(builtInNeed({ scope: TEAM_PLACEMENT_ROUTING_SCOPE })).toBe("fast");
  });

  it("name nothing for any other run", () => {
    for (const ctx of [{}, { surface: "ui" }, { surface: "api", scope: "coding" }, { scope: "telephony" }]) {
      expect(builtInNeed(ctx)).toBeUndefined();
    }
  });

  it("name no need for Flowdown's semantic lint, which runs on the default chain unless a rule routes it", () => {
    expect(FLOWDOWN_LINT_ROUTING_SCOPE).toBe("flowdown-lint");
    expect(builtInNeed({ scope: FLOWDOWN_LINT_ROUTING_SCOPE })).toBeUndefined();
    expect(describeDefaultRules(undefined).map((rule) => rule.scope)).not.toContain(FLOWDOWN_LINT_ROUTING_SCOPE);
  });
});

describe("the default rules the routing page lists", () => {
  it("are the table, each with its job, need and condition", () => {
    expect(describeDefaultRules(undefined)).toEqual([
      { id: "surface:fold", job: expect.any(String), need: "cheap", surface: "fold" },
      { id: "scope:auto-title", job: expect.any(String), need: "cheap", scope: "auto-title" },
      { id: "scope:summarise-file", job: expect.any(String), need: "cheap", scope: "summarise-file" },
      { id: "scope:search-ranking", job: expect.any(String), need: "fast", scope: "search-ranking" },
      { id: "scope:browser-locate", job: expect.any(String), need: "fast", scope: "browser-locate" },
      { id: "scope:model-recommend", job: expect.any(String), need: "fast", scope: "model-recommend" },
      { id: "scope:team-placement", job: expect.any(String), need: "fast", scope: "team-placement" },
    ]);
  });

  it("name the operator rule that covers a job, and only one that names its surface or scope", () => {
    const rules = [
      { id: "agent-wide", when: [{ provider: "agent", value: "main" }], use: { models: ["a/b"] } },
      { id: "off", enabled: false, when: [{ provider: "surface", value: "fold" }], use: { models: ["a/b"] } },
      { id: "fold-pick", when: [{ provider: "surface", value: "fold" }], use: { models: ["a/b"] } },
      {
        id: "ranker",
        when: [{ provider: "scope", op: "in" as const, value: ["auto-title", "search-ranking"] }],
        use: { need: "cheap" as const },
      },
    ];
    const byId = Object.fromEntries(describeDefaultRules(rules).map((rule) => [rule.id, rule.overriddenBy]));
    expect(byId).toEqual({
      "surface:fold": "fold-pick",
      "scope:auto-title": "ranker",
      "scope:summarise-file": undefined,
      "scope:search-ranking": "ranker",
    });
  });
});
