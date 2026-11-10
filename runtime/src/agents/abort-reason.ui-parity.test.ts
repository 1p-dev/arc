// A stopped turn reaches the UI as the carrier text "aborted: <reason>", and
// the UI draws its one-liner from a copy of the runtime's descriptions
// (ui/src/lib/llm-error-classifier.ts). A reason the copy lacked showed as
// "Stopped (reason unknown)": manager_stop, a manager stopping a session below
// it, did when it was added (arc lane E review, 2026-11-10), as did the
// disk-safeguard, Engram and voice reasons before it. This pin runs the UI over
// every reason the runtime has. The UI module is loaded by a computed path so
// the runtime's type-check never follows it out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { ABORT_REASONS, describeAbortReason } from "./abort-reason.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "llm-error-classifier.ts");

type UiModule = {
  classifyLLMError: (text: string) => { type: string; reason?: string } | null;
};

let ui: UiModule;

beforeAll(async () => {
  ui = (await import(uiModule)) as UiModule;
});

describe("a stopped turn's reason reads the same in the UI as in the runtime", () => {
  it.each(ABORT_REASONS)("%s", (reason) => {
    expect(ui.classifyLLMError(`aborted: ${reason}`)).toMatchObject({
      type: "aborted",
      reason: describeAbortReason(reason),
    });
  });
});
