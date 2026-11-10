import { describe, expect, it } from "vitest";
import {
  newPinId,
  pinsSizeWarning,
  readSessionPins,
  readTextPin,
  type SessionPin,
  withoutPin,
  withoutStaleLoaded,
  withPin,
} from "./session-pins.js";

const text = (id: string, value: string, title?: string): SessionPin => ({
  id,
  kind: "text",
  value,
  ...(title ? { title } : {}),
});

describe("migration: a list an older build stored", () => {
  it("reads as file pins in its stored order, with the pinner unknown and ids its position gives", () => {
    expect(readSessionPins({ pinnedFiles: ["arc/DIRECTIVE.md", "arc/WORKERS.md"] })).toEqual([
      { id: "file:m1", kind: "file", value: "arc/DIRECTIVE.md" },
      { id: "file:m2", kind: "file", value: "arc/WORKERS.md" },
    ]);
  });

  it("is ignored once pins are stored", () => {
    expect(readSessionPins({ pins: [text("text:1", "a")], pinnedFiles: ["arc/OLD.md"] })).toEqual([
      text("text:1", "a"),
    ]);
  });

  it("a stored row is held to the pin's shape: a malformed entry is dropped, the rest kept", () => {
    const stored = [text("text:1", "a"), { id: 2, kind: "text", value: "b" }, { id: "x:1", kind: "other", value: "c" }];
    expect(readSessionPins({ pins: stored as SessionPin[] })).toEqual([text("text:1", "a")]);
  });
});

describe("add and remove leave other pins alone", () => {
  it("a repeat of the same text and title is the pin already there, and changes nothing", () => {
    const pins = [text("text:1", "a", "T")];
    expect(withPin(pins, text("text:2", "a", "T"))).toEqual({ pins, existing: pins[0] });
    expect(withPin(pins, text("text:3", "a", "Other")).pins).toHaveLength(2);
  });

  it("removing one by id keeps every other in order", () => {
    const pins = [text("text:1", "a"), text("text:2", "b"), text("text:3", "c")];
    expect(withoutPin(pins, "text:2")).toEqual({ pins: [pins[0], pins[2]], removed: pins[1] });
    expect(withoutPin(pins, "text:9")).toEqual({ pins, removed: undefined });
  });

  it("a skill or tool entry whose name has left its loader's store means nothing and is dropped", () => {
    const pins: SessionPin[] = [
      { id: "skill:a", kind: "skill", value: "a" },
      { id: "tool:t", kind: "tool", value: "t" },
      text("text:1", "kept"),
    ];
    expect(withoutStaleLoaded(pins, { skills: [], tools: ["t"] }).map((pin) => pin.id)).toEqual(["tool:t", "text:1"]);
  });

  it("a file's and a text's ids are their kind and eight hex characters", () => {
    expect(newPinId("text", () => "9b1e22aa-0000-4000-8000-000000000000")).toBe("text:9b1e22aa");
  });
});

describe("the 64 KB warning", () => {
  it("is absent at 64 KB and below", () => {
    expect(pinsSizeWarning([{ label: "a.md", bytes: 64 * 1024 }])).toBeUndefined();
  });

  it("past it, gives the total, names the largest three and advises reorganizing", () => {
    const warning = pinsSizeWarning([
      { label: "arc/README.md", bytes: 12 * 1024 },
      { label: "arc/notes/plan.md", bytes: 40.1 * 1024 },
      { label: 'text "My scope"', bytes: 20.3 * 1024 },
      { label: "small.md", bytes: 9 * 1024 },
    ]);
    expect(warning).toBe(
      "Your pinned files and texts come to 81.4 KB, past 64 KB. Every pin is given again in full after each compaction, so this much is taken from every context window. " +
        'The largest: arc/notes/plan.md (40.1 KB), text "My scope" (20.3 KB), arc/README.md (12 KB). ' +
        "Reorganize them if you can: shorten or merge them, or pin one short index file that names the others to read when needed.",
    );
  });
});

describe("a text pin at the boundary", () => {
  it("keeps the text as written and a trimmed one-line title", () => {
    expect(readTextPin("  Keep notes.\n", " Notes ")).toEqual({ ok: true, value: "  Keep notes.\n", title: "Notes" });
  });

  it.each([
    ["empty", "   ", undefined],
    ["a NUL", "a\u0000b", undefined],
    ["a title of two lines", "x", "one\ntwo"],
    ["a title past 80 characters", "x", "t".repeat(81)],
  ])("refuses %s", (_case, value, title) => {
    expect(readTextPin(value, title).ok).toBe(false);
  });
});
