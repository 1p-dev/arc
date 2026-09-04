import { describe, expect, it } from "vitest";
import { prettifyModelId } from "@/components/modelProviders";

/**
 * A version number split across two hyphens is still one number. Read as
 * separate tokens it renders "Claude Fable 5 1", which names no model anyone
 * recognises.
 */
describe("prettifyModelId version parts", () => {
  it("joins a hyphen-split version", () => {
    expect(prettifyModelId("claude-fable-5-1")).toBe("Claude Fable 5.1");
    expect(prettifyModelId("qwen-2-5-72b")).toBe("Qwen 2.5 72b");
  });

  it("joins at most one pair, and only the first", () => {
    // A second pair later in the id is a build stamp or a size, not a second
    // version number.
    expect(prettifyModelId("model-1-2-3-4")).toBe("Model 1 2 3 4");
  });

  it("leaves a version that already carries its dot", () => {
    expect(prettifyModelId("gpt-5.3-codex")).toBe("GPT 5.3 Codex");
  });

  it("does not turn a dated snapshot into a version", () => {
    // A year is not a version part, and the day/month pair that follows it
    // must not be joined either. The "O 1" spacing is this helper's long-
    // standing letter-then-digit rule, untouched here.
    expect(prettifyModelId("o1-2024-12-17")).toBe("O 1 2024 12 17");
  });

  it("leaves single-number names alone", () => {
    expect(prettifyModelId("gemma3")).toBe("Gemma 3");
  });
});
