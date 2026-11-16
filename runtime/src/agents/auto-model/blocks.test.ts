import { describe, expect, it } from "vitest";
import { accountsText, choiceCriteria, choiceText, lineNotes, modelNamer, routingText } from "./blocks.js";
import type { AutoModelChoice } from "./candidates.js";

/**
 * The text Auto sends is compact and names each model once, by the same short
 * name in the options, the accounts and the routing, so the decision model can
 * tie a routing rule to the model it names.
 */

const opus: AutoModelChoice = {
  key: "opus",
  name: "Claude Opus 5.5",
  tagline: "The strongest model.",
  grades: { family: "opus", name: "Claude Opus 5.5", overall: 9, coding: 9, speed: 4, evidence: {} },
  contextWindow: 1_000_000,
  vision: true,
  effort: { levels: ["low", "medium", "high", "max"], native: "high", default: "high" },
  rows: [
    { provider: "anthropic", id: "claude-opus-5-5", kind: "subscription" },
    { provider: "vercel-ai-gateway", id: "anthropic/claude-opus-5.5", kind: "api" },
  ],
};
const glm: AutoModelChoice = {
  key: "glm",
  name: "GLM-5.3",
  grades: null,
  contextWindow: 200_000,
  vision: false,
  effort: { levels: ["off"], native: "off", default: "off" },
  rows: [{ provider: "vercel-ai-gateway", id: "zai/glm-5.3", kind: "api" }],
};

describe("choiceText", () => {
  it("says what the model is, its grades, its context, what it reads and its effort range", () => {
    expect(choiceText(opus)).toBe(
      "Claude Opus 5.5: The strongest model. Grades out of 10: overall 9, coding 9, speed 4. Context 1M tokens. Reads images. Effort low to max.",
    );
  });

  it("leaves out what the catalogue does not have", () => {
    expect(choiceText(glm)).toBe("GLM-5.3. Context 200k tokens. Text only.");
  });

  it("says when the model was released, after what it is", () => {
    expect(choiceText({ ...glm, releasedAt: "2026-06-01" })).toBe(
      "GLM-5.3. Released 2026-06-01. Context 200k tokens. Text only.",
    );
  });
});

describe("lineNotes", () => {
  const version = (key: string, name: string, releasedAt?: string): AutoModelChoice => ({
    ...glm,
    key,
    name,
    ...(releasedAt ? { releasedAt } : {}),
  });

  it("tells each version of a line where it stands by release date", () => {
    const notes = lineNotes([
      version("fable-5.1", "Claude Fable 5.1", "2026-09-01"),
      version("fable-5.2", "Claude Fable 5.2", "2026-11-09"),
      version("sol", "GPT-6 Sol", "2026-09-22"),
      version("sol-6.1", "GPT-6.1 Sol", "2026-09-29"),
      version("opus", "Claude Opus 5.5", "2026-09-22"),
    ]);
    expect(notes.get("fable-5.2")).toBe("The newest of its line, after Claude Fable 5.1");
    expect(notes.get("fable-5.1")).toBe("An older version: Claude Fable 5.2 came out after it");
    expect(notes.get("sol-6.1")).toBe("The newest of its line, after GPT-6 Sol");
    // A line of one has nothing to compare.
    expect(notes.has("opus")).toBe(false);
  });

  it("leaves out a version with no release date", () => {
    const notes = lineNotes([
      version("fable-5.1", "Claude Fable 5.1", "2026-09-01"),
      version("fable-5.2", "Claude Fable 5.2"),
    ]);
    expect(notes.size).toBe(0);
  });

  it("puts the note in each option's text", () => {
    const criteria = choiceCriteria([
      version("fable-5.1", "Claude Fable 5.1", "2026-09-01"),
      version("fable-5.2", "Claude Fable 5.2", "2026-11-09"),
    ]);
    expect(criteria["fable-5.2"]).toContain("Released 2026-11-09. The newest of its line, after Claude Fable 5.1.");
  });
});

describe("accountsText", () => {
  it("names each account once, with its kind and the models it serves", () => {
    const text = accountsText([opus, glm]);
    expect(text).toContain("- anthropic, Subscription: Claude Opus 5.5");
    expect(text).toContain("- vercel-ai-gateway, API: Claude Opus 5.5, GLM-5.3");
  });
});

describe("routingText", () => {
  const nameOf = modelNamer([opus, glm]);
  const table = {
    rules: [
      {
        id: "coder",
        when: [{ provider: "agent", value: "coder" }],
        use: { models: ["anthropic/claude-opus-5-5[high]", "vercel-ai-gateway/zai/glm-5.3"] },
      },
      { id: "off", enabled: false, when: [{ provider: "surface", value: "voice" }], use: { need: "fast" as const } },
      { id: "titles", when: [{ provider: "scope", value: "auto-title" }], use: { need: "cheap" as const } },
    ],
    default: { models: ["anthropic/claude-opus-5-5@work"] },
    providerOrder: ["anthropic", "vercel-ai-gateway"],
  };

  it("lists the rules in order by model name, with the default and the provider order", () => {
    const text = routingText({ table, ignored: new Set(), nameOf });
    expect(text).toContain("- agent=coder → Claude Opus 5.5 [high], then GLM-5.3");
    expect(text).toContain("- scope=auto-title → the cheap pick");
    expect(text).toContain("- default → Claude Opus 5.5");
    expect(text).toContain("Provider order: anthropic, vercel-ai-gateway");
    expect(text).toContain("this chat matches the default");
  });

  it("says which routes are an Auto pick", () => {
    const text = routingText({
      table: {
        rules: [
          {
            id: "coder",
            when: [{ provider: "agent", value: "coder" }],
            use: { auto: true, models: ["vercel-ai-gateway/zai/glm-5.3"] },
          },
        ],
        default: { auto: true },
      },
      ignored: new Set(),
      nameOf,
    });
    expect(text).toContain("- agent=coder → Auto pick among GLM-5.3");
    expect(text).toContain("- default → Auto pick among every eligible model");
  });

  it("leaves out a disabled rule, since it never matches", () => {
    expect(routingText({ table, ignored: new Set(), nameOf })).not.toContain("surface=voice");
  });

  it("says which rule this chat matched, and which models the operator ignored", () => {
    const text = routingText({
      table,
      ignored: new Set(["vercel-ai-gateway/zai/glm-5.3"]),
      nameOf,
      matchedRuleId: "coder",
    });
    expect(text).toContain('this chat matches the rule "agent=coder"');
    expect(text).toContain("Ignored by the operator: GLM-5.3");
  });
});
