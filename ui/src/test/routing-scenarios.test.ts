import { describe, expect, it } from "vitest";
import {
  FLOWDOWN_PREVIEW_SCENARIOS,
  matchScenario,
  predicateValueLabel,
  RULE_SCENARIOS,
} from "@/components/settings/routing-scenarios";

describe("routing scenarios", () => {
  it("presents Engram as strong autonomous work", () => {
    const scenario = RULE_SCENARIOS.find((candidate) => candidate.id === "engram");

    expect(scenario).toMatchObject({
      label: "Engram memory maintenance",
      when: [{ provider: "agent", value: "engram" }],
      role: "agentic",
    });
    // The bar is a kind of model, never a named one: a named model goes stale
    // the day the catalogue moves on.
    expect(scenario?.description).toContain("strong agentic model");
    expect(scenario?.description).toContain("recommended");
    expect(scenario?.description).toContain("autonomous");
    expect(scenario && matchScenario(scenario.when)).toBe(scenario);
  });

  it("offers Search ranking, the scope context_search's ranker routes under", () => {
    const scenario = RULE_SCENARIOS.find((candidate) => candidate.id === "search-ranking");
    expect(scenario).toMatchObject({
      label: "Search ranking",
      when: [{ provider: "scope", value: "search-ranking" }],
    });
    expect(scenario && matchScenario(scenario.when)).toBe(scenario);
    expect(predicateValueLabel("scope", "search-ranking")).toBe("Search ranking");
  });

  // Frank, 2026-11-16: a scheduled job runs on its own pin, else its agent's models and the rules for jobs. Every fire
  // routes as scope "cron" (runtime cron/isolated-agent/model-selection.ts, CRON_ROUTING_SCOPE).
  it("offers Scheduled jobs, the scope every scheduled job routes under", () => {
    const scenario = RULE_SCENARIOS.find((candidate) => candidate.id === "scheduled-jobs");
    expect(scenario).toMatchObject({ label: "Scheduled jobs", when: [{ provider: "scope", value: "cron" }] });
    expect(scenario && matchScenario(scenario.when)).toBe(scenario);
    expect(predicateValueLabel("scope", "cron")).toBe("Scheduled jobs");
  });

  it("offers Browser locate, the scope the browser tool's find and steps route under", () => {
    const scenario = RULE_SCENARIOS.find((candidate) => candidate.id === "browser-locate");
    expect(scenario).toMatchObject({
      label: "Browser locate",
      when: [{ provider: "scope", value: "browser-locate" }],
    });
    expect(scenario && matchScenario(scenario.when)).toBe(scenario);
    expect(predicateValueLabel("scope", "browser-locate")).toBe("Browser locate");
  });

  it("defines exact Flowdown planner, compiler, and coordinator contexts", () => {
    expect(FLOWDOWN_PREVIEW_SCENARIOS).toMatchObject([
      {
        id: "flowdown-planner",
        when: [
          { provider: "agent", value: "flowdown-compiler" },
          { provider: "task", value: "job" },
          { provider: "scope", value: "reasoning" },
        ],
        role: "reasoning",
        previewContext: {
          agentId: "flowdown-compiler",
          taskKind: "job",
          scope: "reasoning",
        },
      },
      {
        id: "flowdown-compiler",
        when: [
          { provider: "agent", value: "flowdown-compiler" },
          { provider: "task", value: "job" },
          { provider: "scope", value: "coding" },
        ],
        role: "coding",
        previewContext: {
          agentId: "flowdown-compiler",
          taskKind: "job",
          scope: "coding",
        },
      },
      {
        id: "flowdown-coordinator",
        when: [
          { provider: "agent", value: "coordinator" },
          { provider: "task", value: "job" },
          { provider: "scope", value: "reasoning" },
        ],
        role: "reasoning",
        previewContext: {
          agentId: "coordinator",
          taskKind: "job",
          scope: "reasoning",
        },
      },
    ]);
    for (const scenario of FLOWDOWN_PREVIEW_SCENARIOS) {
      expect(matchScenario(scenario.when)).toBe(scenario);
    }
  });
});
