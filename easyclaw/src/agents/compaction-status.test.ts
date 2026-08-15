import { describe, expect, it } from "vitest";
import { __testing } from "./compaction-status.js";

const skipText = __testing.skippedCompactionStatusText;

describe("compaction skip copy", () => {
  it("tells the operator what to DO when the newest turn cannot fit", () => {
    const text = skipText("newest_turn_exceeds_model_window");
    // The old wording described an internal rule ("the newest turn must remain
    // intact"), which left the operator with no move -- that is how a stuck
    // thread stayed stuck.
    expect(text).not.toContain("newest turn must remain intact");
    expect(text.toLowerCase()).toContain("start a new chat");
  });

  it("never tells anyone to reset the session or change model", () => {
    // Removed by operator decision: it put a platform failure on the operator,
    // throws away the conversation, and points away from the actual fix now
    // that compaction handles oversized threads.
    for (const reason of [
      "newest_turn_exceeds_model_window",
      "base_prompt_exceeds_model_window",
      "keep_recent_consumed_history",
      "no_real_history",
      undefined,
    ]) {
      const text = skipText(reason);
      expect(text).not.toContain("/reset");
      expect(text).not.toContain("larger-context model");
    }
  });
});
