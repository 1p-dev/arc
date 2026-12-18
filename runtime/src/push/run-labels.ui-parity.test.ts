// A run's status on a phone names the running tool in the web client's words
// (`toolProgressLabel` in ui/src/lib/tool-names.ts), which the phones' engine
// uses too, so a push and the app's own update say the same thing. The
// runtime cannot import the UI, so `run-labels.ts` holds a copy; this pin runs
// both over the same names. The UI module is loaded by a computed path so the
// runtime's type-check never follows it out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { RUN_TOOL_LABEL_NAMES, runToolLabel } from "./run-labels.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "tool-names.ts");

type UiModule = { toolProgressLabel: (raw: string) => string };

let ui: UiModule;

beforeAll(async () => {
  ui = (await import(uiModule)) as UiModule;
});

describe("the run status's tool labels match the web client's", () => {
  it.each(RUN_TOOL_LABEL_NAMES.map((name) => [name]))("%s", (name) => {
    expect(runToolLabel(name)).toBe(ui.toolProgressLabel(name));
  });

  // Named here as well as in the table, so a tool the web labels and this copy misses goes red, not quiet.
  it.each([["ui_show"], ["ui_update"]])("a card tool, listed in both: %s", (name) => {
    expect(RUN_TOOL_LABEL_NAMES).toContain(name);
    expect(runToolLabel(name)).toBe(ui.toolProgressLabel(name));
  });

  it.each([["some_new_tool"], ["oc_custom_thing"], ["sandbox_probe"], ["harness_edit"], ["harness_tool"]])(
    "a tool neither table lists: %s",
    (name) => {
      expect(runToolLabel(name)).toBe(ui.toolProgressLabel(name));
    },
  );
});
