import { describe, expect, it } from "vitest";

import { matchScenario, RULE_SCENARIOS } from "@/components/settings/routing-scenarios";

describe("routing scenarios", () => {
  it("presents Engram as strong autonomous work", () => {
    const scenario = RULE_SCENARIOS.find((candidate) => candidate.id === "engram");

    expect(scenario).toMatchObject({
      label: "Engram memory maintenance",
      when: [{ provider: "agent", value: "engram" }],
      role: "agentic",
    });
    expect(scenario?.description).toContain("Claude Sonnet 5");
    expect(scenario?.description).toContain("autonomous");
    expect(scenario && matchScenario(scenario.when)).toBe(scenario);
  });
});
