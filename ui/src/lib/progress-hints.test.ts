import { describe, expect, it } from "vitest";
import { splitProgressLabel } from "./progress-hints";

describe("splitProgressLabel", () => {
  it("splits a verb, the thing named and a repeat suffix, and leaves plain labels whole", () => {
    expect(splitProgressLabel("Reading file · notes.md (#2)", "Reading file", { text: "notes.md", kind: "file" })).toEqual({
      verb: "Reading file",
      hint: { text: "notes.md", kind: "file" },
      suffix: " (#2)",
    });
    expect(splitProgressLabel("Thinking", undefined, undefined)).toBeNull();
    // A label that no longer starts with its parts is shown whole rather than mangled.
    expect(splitProgressLabel("Something else", "Reading file", { text: "notes.md", kind: "file" })).toBeNull();
  });
});
