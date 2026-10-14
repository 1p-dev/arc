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
  hasInternalContextMarker,
} from "./internal-context-marker.js";
import { LEGACY_INTERNAL_CONTEXT_MARKERS } from "./legacy-names.js";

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
  it("is the same neutral marker on both sides", () => {
    expect(INTERNAL_CONTEXT_MARKER).toBe("Runtime context (internal):");
    expect(ui.INTERNAL_CONTEXT_MARKER).toBe(INTERNAL_CONTEXT_MARKER);
  });

  it("is found where it starts, and only as the exact marker", () => {
    expect(ui.internalContextMarkerIndex(`Earlier words.\n\n${INTERNAL_CONTEXT_MARKER}\nbody`)).toBe(
      "Earlier words.\n\n".length,
    );
    expect(ui.startsWithInternalContextMarker(`  ${INTERNAL_CONTEXT_MARKER}\nbody`)).toBe(true);
    expect(ui.startsWithInternalContextMarker(`Earlier words. ${INTERNAL_CONTEXT_MARKER}`)).toBe(false);
    expect(ui.internalContextMarkerIndex("Please summarise the runtime context docs")).toBe(-1);
  });
});

describe("the marker's older spellings (operator ruling 45: read old, write new)", () => {
  it("are the two the old build emitted, byte for byte, on both sides", () => {
    expect(LEGACY_INTERNAL_CONTEXT_MARKERS).toEqual([
      "Easy runtime context (internal):",
      "OpenClaw runtime context (internal):",
    ]);
    expect(ui.LEGACY_INTERNAL_CONTEXT_MARKERS).toEqual(LEGACY_INTERNAL_CONTEXT_MARKERS);
    expect(ui.INTERNAL_CONTEXT_MARKERS).toEqual(INTERNAL_CONTEXT_MARKERS);
    expect(INTERNAL_CONTEXT_MARKERS[0]).toBe(INTERNAL_CONTEXT_MARKER);
  });

  it.each(LEGACY_INTERNAL_CONTEXT_MARKERS)("recognizes %s in a stored transcript, runtime and UI alike", (legacy) => {
    const stored = `${legacy}\nA subagent finished.`;
    expect(hasInternalContextMarker(stored)).toBe(true);
    expect(ui.startsWithInternalContextMarker(`  ${stored}`)).toBe(true);
    expect(ui.internalContextMarkerIndex(`Words first.\n${stored}`)).toBe("Words first.\n".length);
  });

  it("finds the earliest marker when spellings mix", () => {
    const text = `a\n${LEGACY_INTERNAL_CONTEXT_MARKERS[1]}\nb\n${INTERNAL_CONTEXT_MARKER}`;
    expect(ui.internalContextMarkerIndex(text)).toBe(2);
  });

  it("the UI takes the old spellings from the one declaration", () => {
    expect(ui.LEGACY_INTERNAL_CONTEXT_MARKERS).toBe(LEGACY_INTERNAL_CONTEXT_MARKERS);
  });

  it("never writes an older spelling", () => {
    for (const legacy of LEGACY_INTERNAL_CONTEXT_MARKERS) {
      expect(INTERNAL_CONTEXT_MARKER).not.toBe(legacy);
      expect(ui.INTERNAL_CONTEXT_MARKER).not.toBe(legacy);
    }
  });
});
