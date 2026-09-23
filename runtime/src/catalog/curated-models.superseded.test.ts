import { describe, expect, it } from "vitest";
import { curatedSuccessor, isCuratedModel, isDisabledModel, listSupersededModels } from "./curated-models.js";

// The superseded map is catalogue-owned: routing chains, config pins and chat
// pins all repoint through curatedSuccessor, so every entry must land on a row
// a run can actually use, in one step.
describe("superseded models", () => {
  it("replaces every entry with a current, enabled row on the same provider", () => {
    for (const { provider, id, successor } of listSupersededModels()) {
      expect({ ref: `${provider}/${id}`, current: isCuratedModel(provider, successor) }).toEqual({
        ref: `${provider}/${id}`,
        current: true,
      });
      expect(isDisabledModel(`${provider}/${successor}`), successor).toBe(false);
    }
  });

  it("never lists a current row as superseded", () => {
    for (const { provider, id } of listSupersededModels()) {
      expect({ ref: `${provider}/${id}`, current: isCuratedModel(provider, id) }).toEqual({
        ref: `${provider}/${id}`,
        current: false,
      });
    }
  });

  it("resolves in one step: no successor is itself superseded", () => {
    for (const { provider, successor } of listSupersededModels()) {
      expect(curatedSuccessor(provider, successor), `${provider}/${successor}`).toBeUndefined();
    }
  });

  it("follows a dated snapshot of a superseded id through its base", () => {
    expect(curatedSuccessor("anthropic", "claude-opus-4-6-20260205")).toBe("claude-opus-5-5");
    expect(curatedSuccessor("anthropic", "claude-opus-4-20250514")).toBe("claude-opus-5-5");
    expect(curatedSuccessor("anthropic", "claude-sonnet-4-5-20250929")).toBe("claude-sonnet-5");
    expect(curatedSuccessor("openai", "gpt-5.5-2026-04-23")).toBe("gpt-6-sol");
  });

  it("treats only a date suffix as a snapshot, so a sibling tier keeps its own successor", () => {
    expect(curatedSuccessor("openai", "gpt-5.4")).toBe("gpt-6-sol");
    expect(curatedSuccessor("openai", "gpt-5.4-mini")).toBe("gpt-6-luna");
    expect(curatedSuccessor("openai", "gpt-5.4-pro")).toBe("gpt-6-astra");
    expect(curatedSuccessor("openai", "gpt-5.5-pro")).toBe("gpt-6-astra");
    expect(curatedSuccessor("zai", "glm-5")).toBe("glm-5.3-flash");
    expect(curatedSuccessor("zai", "glm-5-turbo")).toBe("glm-5.3-flash");
    expect(curatedSuccessor("zai", "glm-5.2")).toBe("glm-5.3");
    expect(curatedSuccessor("openai", "gpt-5.4-mini-2026-03-17")).toBe("gpt-6-luna");
    // Withdrawn variants are removed-models.ts's business, not a snapshot of gpt-5.5.
    expect(curatedSuccessor("openai-codex", "gpt-5.5-codex")).toBeUndefined();
  });

  // The prefix-shadowing trap (models runbook): a current row whose id extends
  // a superseded one must never be read as that id's dated snapshot.
  it("leaves a current row alone even when its id extends a superseded id", () => {
    expect(curatedSuccessor("anthropic", "claude-opus-5-5")).toBeUndefined();
    expect(curatedSuccessor("anthropic", "claude-opus-5-5-20260922")).toBeUndefined();
    expect(curatedSuccessor("anthropic", "claude-fable-5-1")).toBeUndefined();
    expect(curatedSuccessor("google", "gemini-3.5-flash-lite")).toBeUndefined();
    expect(curatedSuccessor("zai", "glm-5.3-flash")).toBeUndefined();
  });

  it("is scoped to the provider and ignores unknown ids", () => {
    expect(curatedSuccessor("amazon-bedrock", "claude-opus-4-8")).toBeUndefined();
    expect(curatedSuccessor("openai-codex", "gpt-5.4-nano")).toBeUndefined();
    expect(curatedSuccessor("anthropic", "claude-mystery-9")).toBeUndefined();
    expect(curatedSuccessor("", "claude-opus-5")).toBeUndefined();
  });
});
