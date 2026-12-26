import { beforeEach, describe, expect, it } from "vitest";
import { MODEL_ACCOUNT_REFUSAL_TTL_MS } from "./model-account-refusal.js";
import { clearModelKindRefusals, isModelRefusedForKind, noteModelRefusedForKind } from "./model-kind-refusal.js";

describe("a model refused for one kind of call", () => {
  beforeEach(() => clearModelKindRefusals());

  it("is remembered for that kind alone, for a day", () => {
    noteModelRefusedForKind("image-description", "anthropic/claude-test", 1_000);
    expect(isModelRefusedForKind("image-description", "Anthropic/claude-test", 2_000)).toBe(true);
    expect(isModelRefusedForKind("pdf-reading", "anthropic/claude-test", 2_000)).toBe(false);
    expect(isModelRefusedForKind("image-description", "anthropic/claude-other", 2_000)).toBe(false);
    expect(
      isModelRefusedForKind("image-description", "anthropic/claude-test", 1_000 + MODEL_ACCOUNT_REFUSAL_TTL_MS),
    ).toBe(false);
  });
});
