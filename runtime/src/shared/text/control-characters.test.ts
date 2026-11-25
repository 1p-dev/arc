import { describe, expect, it } from "vitest";
import { hasControlOrInvisibleCharacter, quoteWithoutControlCharacters } from "./control-characters.js";

// A real region flag (England): the black flag, `gbeng` in tag characters, the cancel tag.
const ENGLAND = "\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}";
/** A black flag carrying `code` in tag letters and digits, then the cancel tag. */
const tagFlag = (code: string) =>
  `\u{1f3f4}${Array.from(code, (c) => String.fromCodePoint(0xe0000 + c.codePointAt(0)!)).join("")}\u{e007f}`;

const HIDDEN = [
  ["NUL", "\u0000"],
  ["a tab", "\t"],
  ["a newline", "\n"],
  ["ESC, which starts a terminal escape", "\u001b[31m"],
  ["DEL", "\u007f"],
  ["NEL, a C1 control", "\u0085"],
  ["CSI, the C1 control a terminal reads as ESC [", "\u009b"],
  ["the line separator", " "],
  ["the paragraph separator", " "],
  ["a left-to-right embedding", "‪"],
  ["a pop of a directional formatting", "‬"],
  ["a right-to-left override", "‮"],
  ["a left-to-right isolate", "⁦"],
  ["a right-to-left isolate", "⁧"],
  ["a pop of a directional isolate", "⁩"],
  ["a zero-width space", "​"],
  ["the word joiner", "⁠"],
  ["an invisible times", "⁢"],
  ["a deprecated format control", "⁪"],
  ["the byte-order mark", "﻿"],
  ["an interlinear annotation anchor", "￹"],
  ["a tag character", "\u{e0041}"],
  ["the cancel tag alone", "\u{e007f}"],
] as const;

describe("a character that hides or reorders text is found wherever it sits", () => {
  it.each(HIDDEN)("finds %s", (_why, character) => {
    for (const text of [character, `a${character}`, `${character}b`, `a${character}b.md`]) {
      expect(hasControlOrInvisibleCharacter(text), JSON.stringify(text)).toBe(true);
    }
  });

  it.each([
    ["tag characters after ordinary text, spelling hidden ASCII", "notes\u{e0069}\u{e0067}\u{e006e}.md"],
    ["a flag followed by a stray tag character", `${ENGLAND}\u{e0041}.md`],
    ["a black flag and a cancel tag with no code between", "\u{1f3f4}\u{e007f}.md"],
    ["a flag code in upper-case tag letters", "\u{1f3f4}\u{e0047}\u{e0042}\u{e0045}\u{e004e}\u{e0047}\u{e007f}.md"],
    // Only the three recommended flags (UTS #51) are kept: any other code is hidden text a model reads.
    ["a made-up flag carrying seven tag letters", `Hold ${tagFlag("pushprd")}`],
    ["a well-formed but not recommended subdivision flag", tagFlag("ustx")],
    ["several made-up flags in a row", `${tagFlag("rmrf")}${tagFlag("now")}`],
  ])("finds %s", (_why, text) => {
    expect(hasControlOrInvisibleCharacter(text)).toBe(true);
  });
});

describe("a character that is a real part of a name is not one of them", () => {
  it.each([
    ["plain ASCII", "notes/decisions/pricing.md"],
    ["a space and punctuation", "Q3 plan (draft), v2!.md"],
    ["accented letters", "café-résumé.md"],
    ["a decomposed accent", "café.md"],
    ["other scripts", "заметки 笔记 ملاحظات.md"],
    ["a Persian name with a zero-width non-joiner", "می‌خواهم.md"],
    ["an emoji sequence with zero-width joiners", "👩‍💻 and 👨‍👩‍👧 notes.md"],
    ["a Devanagari conjunct with a zero-width joiner", "क्‍ष.md"],
    ["a soft hyphen", "Donau­dampf­schiff.md"],
    ["a left-to-right mark", "שלום‎ v2.md"],
    ["a right-to-left mark", "notes‏.md"],
    ["the Arabic letter mark", "ملف؜ 2.md"],
    ["an Arabic number sign", "؀١٢٣.md"],
    ["a region flag, tag characters and all", `${ENGLAND} trip.md`],
    ["the Scotland and Wales flags", `${tagFlag("gbsct")} ${tagFlag("gbwls")}.md`],
    ["an emoji with no joiner", "🚀 launch.md"],
    ["the empty string", ""],
  ])("finds none in %s", (_why, text) => {
    expect(hasControlOrInvisibleCharacter(text)).toBe(false);
  });
});

describe("a quote shows what it was handed without passing on a hidden character", () => {
  it.each(HIDDEN)("escapes %s", (_why, character) => {
    const quoted = quoteWithoutControlCharacters(`a${character}b`);
    expect(hasControlOrInvisibleCharacter(quoted), quoted).toBe(false);
    expect(JSON.parse(quoted)).toBe(`a${character}b`);
  });

  it("keeps the characters of a name as they are", () => {
    for (const name of ["می‌خواهم.md", "👩‍💻.md", "a­b", `${ENGLAND}.md`]) {
      expect(quoteWithoutControlCharacters(name)).toBe(JSON.stringify(name));
    }
  });
});
