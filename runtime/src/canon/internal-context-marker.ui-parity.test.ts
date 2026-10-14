// The internal-context marker has two copies in packages with no import path
// between them: the canon owner here, which the runtime emits and reads back,
// and the UI copy in ui/src/lib/internal-context-marker.ts, which decides
// whether a completion block renders as a card or leaks into the operator's
// chat as raw plumbing. If they disagreed, every new completion would leak. The
// UI module is loaded by a computed path so the runtime's type-check never
// follows it out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  INTERNAL_CONTEXT_MARKER,
  INTERNAL_CONTEXT_MARKERS,
  LEGACY_INTERNAL_CONTEXT_MARKERS,
} from "./internal-context-marker.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "internal-context-marker.ts");

type UiModule = {
  INTERNAL_CONTEXT_MARKER: string;
  LEGACY_INTERNAL_CONTEXT_MARKERS: readonly string[];
  INTERNAL_CONTEXT_MARKERS: readonly string[];
  internalContextMarkerIndex: (text: string) => number;
  startsWithInternalContextMarker: (text: string) => boolean;
};

let ui: UiModule;

beforeAll(async () => {
  ui = (await import(uiModule)) as UiModule;
});

describe("the internal-context marker, runtime and UI", () => {
  it("is the same three spellings on both sides, the neutral one emitted", () => {
    expect(INTERNAL_CONTEXT_MARKER).toBe("Runtime context (internal):");
    expect([...LEGACY_INTERNAL_CONTEXT_MARKERS]).toEqual([
      "Player One runtime context (internal):",
      "Player One runtime context (internal):",
    ]);
    expect(ui.INTERNAL_CONTEXT_MARKER).toBe(INTERNAL_CONTEXT_MARKER);
    expect([...ui.LEGACY_INTERNAL_CONTEXT_MARKERS]).toEqual([...LEGACY_INTERNAL_CONTEXT_MARKERS]);
    expect([...ui.INTERNAL_CONTEXT_MARKERS]).toEqual([...INTERNAL_CONTEXT_MARKERS]);
  });

  it("finds every spelling, and no spelling contains another", () => {
    for (const marker of INTERNAL_CONTEXT_MARKERS) {
      expect(ui.internalContextMarkerIndex(`Earlier words.\n\n${marker}\nbody`), marker).toBe("Earlier words.\n\n".length);
      expect(ui.startsWithInternalContextMarker(`  ${marker}\nbody`), marker).toBe(true);
      for (const other of INTERNAL_CONTEXT_MARKERS) if (other !== marker) expect(marker.includes(other)).toBe(false);
    }
    expect(ui.internalContextMarkerIndex("Please summarise the runtime context docs")).toBe(-1);
  });
});
