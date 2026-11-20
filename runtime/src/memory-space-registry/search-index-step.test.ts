/**
 * The step that gives a memory space a search index names the one that works
 * here (Frank, 2026-11-20): with a Fold of the instance's own, its Memories
 * page or `memory_system_attach_fold`; with none, the Memories page, since the
 * tool refuses there with `fold_not_configured`, and the step says so.
 */

import { describe, expect, it } from "vitest";
import { attachSearchIndexStep, stepSentence } from "./search-index-step.js";

describe("the step that attaches a search index", () => {
  it("offers memory_system_attach_fold, by slug, where the instance has a Fold", () => {
    expect(attachSearchIndexStep("ops", true)).toBe(
      'attach one on its Memories page (Connect search), or with memory_system_attach_fold slug="ops"',
    );
    expect(attachSearchIndexStep(undefined, true)).toBe(
      "attach one on its Memories page (Connect search), or with memory_system_attach_fold",
    );
  });

  it("names the Memories page alone where the instance has no Fold, and says why the tool will not do", () => {
    const step = attachSearchIndexStep("ops", false);
    expect(step).toBe(
      "attach one on its Memories page (Connect search); memory_system_attach_fold cannot, since this instance has no Fold of its own (fold_not_configured)",
    );
    expect(step).not.toContain('slug="ops"');
    expect(stepSentence(step)).toMatch(/^Attach one on its Memories page .*\(fold_not_configured\)\.$/);
  });
});
