import { describe, expect, it } from "vitest";
import { chosenByChipWords, chosenBySentence } from "@/lib/modelChosenByWords";
import { chosenByFor } from "@/hooks/useModelEffortState";

// The chat's model chip says what chose the model (the production sweep, phase 1): its words for each answer the
// runtime sends, and which record speaks for the model the chat shows.
describe("the chip's words for what chose the model", () => {
  it("names each answer, a rule as Advanced Routing heads it", () => {
    expect(chosenByChipWords({ by: "rule", ruleId: "coding", when: [{ provider: "scope", value: "coding" }] })).toBe(
      "Rule: Coding",
    );
    expect(chosenByChipWords({ by: "rule", ruleId: "r1", when: [{ provider: "channel", value: "telegram" }] })).toBe(
      "Rule: Telegram",
    );
    expect(chosenByChipWords({ by: "rule", ruleId: "r2", when: [{ provider: "job", value: "nightly" }] })).toBe(
      "Rule: job is nightly",
    );
    expect(chosenByChipWords({ by: "agent-models" })).toBe("Agent's models");
    expect(chosenByChipWords({ by: "default-order" })).toBe("Default order");
    expect(chosenByChipWords({ by: "auto" })).toBe("Auto");
    expect(chosenBySentence({ by: "auto", route: "coding" }, "GPT-6")).toBe("Auto chose GPT-6 (route: coding).");
    expect(chosenBySentence({ by: "plan", from: "openai/gpt-6" }, "GPT-6")).toContain("on your plan");
    // A fallback the run promoted is not the operator's pick (the production sweep, phase 2).
    expect(chosenByChipWords({ by: "fallback", from: "anthropic/claude-x" })).toBe("After a fallback");
    expect(chosenBySentence({ by: "fallback", from: "anthropic/claude-x" }, "GPT-6")).toBe(
      "anthropic/claude-x failed, so this chat moved to GPT-6 and stays on it until you pick another.",
    );
  });
});

describe("chosenByFor", () => {
  const session = (pin: string | null, by: "agent" | "auto") => ({ pin, chosenBy: { by } as const });
  it("reads the chat's record for the server's pin, the operator's for a pick of this tab, the route's otherwise", () => {
    const base = { autoModel: false, pendingApply: false, routed: { by: "default-order" } as const };
    expect(chosenByFor({ ...base, activeModel: "a/x", session: session("a/x", "agent") })).toEqual({ by: "agent" });
    expect(chosenByFor({ ...base, activeModel: "a/y", session: session("a/x", "agent") })).toEqual({ by: "you" });
    expect(chosenByFor({ ...base, activeModel: "a/x", pendingApply: true, session: session("a/x", "agent") })).toEqual({
      by: "you",
    });
    expect(chosenByFor({ ...base, activeModel: null, session: session(null, "auto") })).toEqual({ by: "auto" });
    expect(chosenByFor({ ...base, activeModel: null, session: null })).toEqual({ by: "default-order" });
    expect(chosenByFor({ ...base, autoModel: true, activeModel: null, session: null })).toBeNull();
  });
});
