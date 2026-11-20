import { describe, expect, it } from "vitest";
import { hasControlOrInvisibleCharacter } from "./control-characters.js";

describe("a control or invisible character is found wherever it sits", () => {
  it.each([
    ["NUL", "\u0000"],
    ["a tab", "\t"],
    ["a newline", "\n"],
    ["ESC, which starts a terminal escape", "\u001b[31m"],
    ["DEL", "\u007f"],
    ["NEL, a C1 control", "\u0085"],
    ["CSI, the C1 control a terminal reads as ESC [", "\u009b"],
    ["the line separator", "\u2028"],
    ["the paragraph separator", "\u2029"],
    ["a right-to-left override", "\u202e"],
    ["a right-to-left isolate", "\u2067"],
    ["a left-to-right mark", "\u200e"],
    ["a zero-width space", "\u200b"],
    ["a zero-width joiner", "\u200d"],
    ["a soft hyphen", "\u00ad"],
    ["the byte-order mark", "\ufeff"],
    ["a tag character", "\u{e0041}"],
  ])("finds %s", (_why, character) => {
    for (const text of [character, `a${character}`, `${character}b`, `a${character}b.md`]) {
      expect(hasControlOrInvisibleCharacter(text), JSON.stringify(text)).toBe(true);
    }
  });

  it.each([
    ["plain ASCII", "notes/decisions/pricing.md"],
    ["a space and punctuation", "Q3 plan (draft), v2!.md"],
    ["accented letters", "café-résumé.md"],
    ["other scripts", "заметки 笔记 ملاحظات.md"],
    ["an emoji with no joiner", "🚀 launch.md"],
    ["the empty string", ""],
  ])("finds none in %s", (_why, text) => {
    expect(hasControlOrInvisibleCharacter(text)).toBe(false);
  });
});
