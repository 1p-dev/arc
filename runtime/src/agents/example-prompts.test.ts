import { describe, expect, it } from "vitest";
import {
  BUILTIN_FALLBACK_PROMPTS,
  parseExamplePrompts,
  pickExamplePrompts,
  resolveExamplePrompts,
} from "./example-prompts.js";

describe("parseExamplePrompts", () => {
  it("splits blank-line-separated paragraphs into one prompt each", () => {
    const md = "First prompt here.\n\nSecond prompt here.\n\nThird prompt.";
    expect(parseExamplePrompts(md)).toEqual([
      "First prompt here.",
      "Second prompt here.",
      "Third prompt.",
    ]);
  });

  it("collapses internal whitespace so a wrapped paragraph reads as one line", () => {
    const md = "Write me a   plan\nthat spans\nmultiple lines.";
    expect(parseExamplePrompts(md)).toEqual(["Write me a plan that spans multiple lines."]);
  });

  it("ignores frontmatter, HTML comments and headings", () => {
    const md = [
      "---",
      "note: this file is editable by the agent",
      "---",
      "# Example prompts",
      "",
      "<!-- internal note: keep these friendly -->",
      "Draft a status update for today.",
      "",
      "## Section",
      "",
      "Summarise my unread messages.",
    ].join("\n");
    expect(parseExamplePrompts(md)).toEqual([
      "Draft a status update for today.",
      "Summarise my unread messages.",
    ]);
  });

  it("returns an empty list for blank or comment-only input", () => {
    expect(parseExamplePrompts("")).toEqual([]);
    expect(parseExamplePrompts("   \n\n  ")).toEqual([]);
    expect(parseExamplePrompts("<!-- nothing here -->")).toEqual([]);
  });
});

describe("pickExamplePrompts", () => {
  it("caps the result at max", () => {
    const prompts = Array.from({ length: 50 }, (_, i) => `p${i}`);
    expect(pickExamplePrompts(prompts, 20).length).toBe(20);
  });

  it("never returns more than it was given", () => {
    expect(pickExamplePrompts(["a", "b"], 20).length).toBe(2);
  });

  it("shuffles deterministically under an injected rng", () => {
    const prompts = ["a", "b", "c", "d"];
    // rng = 0 keeps Fisher-Yates picking index 0 each step -> a deterministic order.
    const order = pickExamplePrompts(prompts, 4, () => 0);
    expect(order).toEqual(["b", "c", "d", "a"]);
    // Every input prompt survives the shuffle.
    expect([...order].sort()).toEqual(["a", "b", "c", "d"]);
  });
});

describe("resolveExamplePrompts", () => {
  const agentPath = "/ws/coder/example-prompts.md";
  const defaultPath = "/ws/main/default-example-prompts.md";

  it("prefers the agent's own file when present", () => {
    const result = resolveExamplePrompts({
      agentPromptsPath: agentPath,
      defaultPromptsPath: defaultPath,
      readText: (p) =>
        p === agentPath ? "Ship the coder prompt." : "Default prompt.",
    });
    expect(result.source).toBe("agent");
    expect(result.prompts).toEqual(["Ship the coder prompt."]);
  });

  it("falls back to the default file when the agent has none", () => {
    const result = resolveExamplePrompts({
      agentPromptsPath: agentPath,
      defaultPromptsPath: defaultPath,
      readText: (p) => (p === defaultPath ? "Default prompt one.\n\nDefault two." : undefined),
    });
    expect(result.source).toBe("default");
    expect(result.prompts).toEqual(["Default prompt one.", "Default two."]);
  });

  it("treats an empty agent file as absent and falls through to the default", () => {
    const result = resolveExamplePrompts({
      agentPromptsPath: agentPath,
      defaultPromptsPath: defaultPath,
      readText: (p) =>
        p === agentPath ? "<!-- agent cleared this -->" : "A real default prompt.",
    });
    expect(result.source).toBe("default");
  });

  it("uses the builtin fallback when no files resolve", () => {
    const result = resolveExamplePrompts({
      agentPromptsPath: agentPath,
      defaultPromptsPath: defaultPath,
      readText: () => undefined,
    });
    expect(result.source).toBe("builtin");
    expect(result.prompts).toEqual(BUILTIN_FALLBACK_PROMPTS);
  });
});
