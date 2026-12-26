import { describe, expect, it } from "vitest";
import { restoreLineEnds, withLf } from "./line-ends";

describe("restoreLineEnds", () => {
  it.each([
    ["LF", "a\nb\n"],
    ["CR LF", "a\r\n\r\nb\r\n"],
    ["CR LF with no end on the last line", "a\r\nb"],
    ["mixed", "a\r\nb\n\nc\r\n"],
    ["a lone CR", "a\rb\r"],
    ["a CR before a CR LF", "a\r\r\nb\n"],
    ["one line", "a"],
    ["empty", ""],
  ])("gives an unchanged text back exactly: %s", (_label, text) => {
    expect(withLf(text)).not.toContain("\r");
    expect(restoreLineEnds(text, withLf(text))).toBe(text);
  });

  it("keeps the end of a changed line, and of every line around it, in a mixed file", () => {
    expect(restoreLineEnds("a\r\nb\nc\r\nd\n", "a\nB\nc\nd\n")).toBe("a\r\nB\nc\r\nd\n");
    expect(restoreLineEnds("a\r\nb\nc\r\nd\n", "a\nb\nC\nd\n")).toBe("a\r\nb\nC\r\nd\n");
  });

  it("keeps the other lines' ends when lines are added or removed", () => {
    expect(restoreLineEnds("a\r\nb\nc\r\n", "a\nc\n")).toBe("a\r\nc\r\n");
    expect(restoreLineEnds("a\nb\r\nc\n", "new\na\nb\nc\n").endsWith("a\nb\r\nc\n")).toBe(true);
  });

  it("ends lines added to a CR LF file in CR LF, also after a last line that had no end", () => {
    expect(restoreLineEnds("a\r\nb", "a\nb\nc\nd\n")).toBe("a\r\nb\r\nc\r\nd\r\n");
  });

  it("writes a new text in LF", () => {
    expect(restoreLineEnds("", "a\nb\n")).toBe("a\nb\n");
  });
});
