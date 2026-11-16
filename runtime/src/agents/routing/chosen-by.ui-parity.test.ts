// What chose a chat's model has two implementations with no import path between them: the runtime owner here,
// which the session answers and routing.test send, and the UI copy in ui/src/lib/modelChosenBy.ts, which the
// chat's model chip reads. If they disagree, the chip says nothing for an answer the runtime sends. The UI module
// is loaded by a computed path so the runtime's type-check never follows it out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MODEL_CHOSEN_BY } from "./chosen-by.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "..", "ui", "src", "lib", "modelChosenBy.ts");

type UiModule = {
  MODEL_CHOSEN_BY: readonly string[];
  readModelChosenBy: (value: unknown) => { by: string } | null;
};

describe("what chose a chat's model, runtime and UI", () => {
  it("lists the same answers", async () => {
    const ui = (await import(uiModule)) as UiModule;
    expect([...ui.MODEL_CHOSEN_BY]).toEqual([...MODEL_CHOSEN_BY]);
  });

  it("reads every answer the runtime sends, and nothing else", async () => {
    const ui = (await import(uiModule)) as UiModule;
    for (const by of MODEL_CHOSEN_BY) {
      const sample =
        by === "rule"
          ? { by, ruleId: "r", when: [] }
          : by === "plan" || by === "fallback"
            ? { by, from: "a/b" }
            : { by };
      expect(ui.readModelChosenBy(sample)?.by).toBe(by);
    }
    for (const value of [null, undefined, "you", { by: "operator" }, { by: "rule" }, 1]) {
      expect(ui.readModelChosenBy(value)).toBeNull();
    }
  });
});
