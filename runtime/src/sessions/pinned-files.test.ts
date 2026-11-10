import { describe, expect, it } from "vitest";
import { MAX_PINNED_FILES, pinnedPathRefusal, readPinnedFiles } from "./pinned-files.js";

describe("readPinnedFiles", () => {
  it.each([undefined, null, []])("no pins is %j", (raw) => {
    expect(readPinnedFiles(raw)).toEqual({ ok: true });
  });

  it("keeps plain workspace paths trimmed, in order and without repeats", () => {
    expect(
      readPinnedFiles([
        " arc/managers/DIRECTIVE.md ",
        "arc/WORKERS.md",
        "arc/managers/DIRECTIVE.md",
        "tasks/T-a1b2-x.md",
      ]),
    ).toEqual({ ok: true, value: ["arc/managers/DIRECTIVE.md", "arc/WORKERS.md", "tasks/T-a1b2-x.md"] });
  });

  it("a non-array is refused by name", () => {
    expect(readPinnedFiles("arc/DIRECTIVE.md")).toEqual({
      ok: false,
      message: "pinnedFiles must be an array of workspace file paths",
    });
  });

  it("a non-string entry is refused", () => {
    expect(readPinnedFiles(["a.md", 7])).toMatchObject({ ok: false });
  });

  it(`more than ${MAX_PINNED_FILES} distinct pins are refused`, () => {
    const pins = Array.from({ length: MAX_PINNED_FILES + 1 }, (_, index) => `d/${index}.md`);
    expect(readPinnedFiles(pins)).toEqual({
      ok: false,
      message: `pinnedFiles may name at most ${MAX_PINNED_FILES} files`,
    });
  });

  it("a refusal names the pin, escaped", () => {
    const read = readPinnedFiles(["../x\n.md"]);
    expect(read.ok).toBe(false);
    expect(!read.ok && read.message).toContain(JSON.stringify("../x\n.md"));
  });
});

describe("pinnedPathRefusal: a pin is a plain path inside the workspace", () => {
  it.each([
    "DIRECTIVE.md",
    "arc/managers/WORKERS.md",
    "tasks/open/T-a1b2-short-name.md",
    "notes/100 percent.md",
    "caf\u00e9/plan.md",
    "...md",
  ])("%s passes", (pin) => {
    expect(pinnedPathRefusal(pin)).toBeUndefined();
  });

  it.each([
    ["parent traversal", "../outside.md"],
    ["traversal inside the path", "arc/../../outside.md"],
    ["a dot segment", "./DIRECTIVE.md"],
    ["an empty segment", "arc//DIRECTIVE.md"],
    ["a trailing slash", "arc/"],
    ["an absolute POSIX path", "/etc/passwd"],
    ["an absolute Windows path", "C:/Windows/win.ini"],
    ["a drive-relative Windows path", "c:secret.md"],
    ["a backslash traversal", "..\\outside.md"],
    ["a backslash separator", "arc\\DIRECTIVE.md"],
    ["a home path", "~/.ssh/id_ed25519"],
    ["percent-encoded traversal", "%2e%2e/outside.md"],
    ["double-encoded traversal", "%252e%252e/outside.md"],
    ["an encoded slash", "arc%2fDIRECTIVE.md"],
    ["a full-width dot-dot segment", "\uff0e\uff0e/outside.md"],
    ["a NUL byte", "DIRECTIVE.md\u0000.png"],
    ["a newline", "DIRECTIVE\n.md"],
    ["the empty string", ""],
    ["an environment file", ".env"],
    ["an environment file below a folder", "repo/.env"],
    ["an environment variant", "repo/.env.production"],
    ["an environment file in another case", "repo/.ENV"],
    ["a full-width environment file", "repo/\uff0e\uff45\uff4e\uff56"],
    ["an environment folder", ".env.d/x.md"],
    ["an over-long path", `${"a/".repeat(300)}x.md`],
  ])("%s is refused", (_rule, pin) => {
    expect(pinnedPathRefusal(pin)).toBeTypeOf("string");
  });

  // Review finding 8: names Windows reads as another file, and names that hide
  // or reorder what they show.
  it.each([
    ["an environment file with a trailing space", ".env "],
    ["an environment file with a trailing dot", "repo/.env."],
    ["a folder name ending in a space", "arc /DIRECTIVE.md"],
    ["a name ending in a dot", "arc/DIRECTIVE."],
    ["an NTFS stream", ".env::$DATA"],
    ["a stream on an ordinary name", "arc/DIRECTIVE.md:hidden"],
    ["a reserved character", "arc/DIRECTIVE<1>.md"],
    ["a quote", 'arc/"DIRECTIVE".md'],
    ["a line separator", "arc/DIRECTIVE\u2028.md"],
    ["a paragraph separator", "arc/DIRECTIVE\u2029.md"],
    ["a right-to-left override", "arc/\u202edm.EVITCERID"],
    ["a bidi isolate", "arc/\u2067DIRECTIVE.md"],
    ["a zero-width space", "arc/DIREC\u200bTIVE.md"],
  ])("a name Windows or a reader would see differently is refused: %s", (_rule, pin) => {
    expect(pinnedPathRefusal(pin)).toBeTypeOf("string");
  });
});
