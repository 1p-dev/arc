// The model actor has two implementations with no import path between them:
// the runtime owner here, read by both transcript readers, and the UI copy in
// ui/src/lib/modelInitiatedBy.ts, read by the switch divider. If they
// disagree, a switch Auto made reads as the operator's own, or the divider's
// words drift from the text the runtime emits. The UI module is loaded by a
// computed path so the runtime's type-check never follows it out of the
// package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AUTO_MODEL_PINNED_REASON, MODEL_SWITCH_ACTOR_WORDS, readModelInitiatedBy } from "./model-initiated-by.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "modelInitiatedBy.ts");

type UiModule = {
  AUTO_MODEL_PINNED_REASON: string;
  MODEL_SWITCH_ACTOR_WORDS: Record<string, string>;
  readModelInitiatedBy: (value: unknown) => string | undefined;
};

describe("the model actor, runtime and UI", () => {
  it("has the same words for each actor", async () => {
    const ui = (await import(uiModule)) as UiModule;
    expect(ui.MODEL_SWITCH_ACTOR_WORDS).toEqual(MODEL_SWITCH_ACTOR_WORDS);
  });

  it("names the same reason for Auto's pin, so the UI re-reads it", async () => {
    const ui = (await import(uiModule)) as UiModule;
    expect(ui.AUTO_MODEL_PINNED_REASON).toBe(AUTO_MODEL_PINNED_REASON);
  });

  it("reads the same actors, and nothing else", async () => {
    const ui = (await import(uiModule)) as UiModule;
    for (const value of ["agent", "auto", "rule", "operator", "", undefined, null, 1, "AUTO"]) {
      expect(ui.readModelInitiatedBy(value)).toBe(readModelInitiatedBy(value));
    }
  });
});
