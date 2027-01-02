/**
 * A pattern with a base64 alphabet and a "+" over a whole file's data can end in "Maximum call stack size exceeded" once
 * the data is over about 4 million characters, in a process that has compiled much code (`base64.call-stack.test.ts`).
 * Such a check goes through `everyPieceMatches` / `hasBase64CharsOnly` (`base64.ts`), or looks for one bad character
 * (`/[^A-Za-z0-9+/=]/`), which has no loop over the data. This reads the source for the others, and nothing else: it is
 * no regular expression parser, so a pattern written another way is not found.
 */
import { describe, expect, it } from "vitest";
import { codeOfFile, sourceFilesIn } from "../../test/helpers/source-tree.js";

// The alphabet's "+/" (or "/+") in one class, as in every base64 pattern; the class is not negated and a "+" follows it.
const BASE64_CLASS_THEN_PLUS = /\[(?!\^)(?=[^\]\n]*(?:A-Za-z|a-zA-Z)0-9)(?=[^\]\n]*(?:\+\\?\/|\\?\/\+))[^\]\n]*\]\+/;

/** Lines that hold such a pattern and are no danger, each with the reason. */
const SMALL_INPUT: Record<string, string> = {
  "src/agents/avatar-upload.ts":
    "the body is at most 2 MiB decoded, about 2.8 million characters, before the pattern runs",
  "src/sidebar/chat-picture.ts": "the same cap, 2 MiB decoded, before the pattern runs",
  "src/infra/net/bound-credential-guard.ts": "the value of one Authorization header",
  "src/logging/redact.ts": "one value of a URL's query string, after a test that a long mixed value already passed",
};

function flaggedLines(code: string): string[] {
  return code.split("\n").filter((line) => BASE64_CLASS_THEN_PLUS.test(line) && !line.includes("everyPieceMatches("));
}

describe("a base64 pattern over the data of a whole file", () => {
  it("is found where it is written the old way, and not where it is not", () => {
    expect(flaggedLines("const a = /^[A-Za-z0-9+/]+={0,2}$/;")).toHaveLength(1);
    expect(flaggedLines("const a = /^[A-Za-z0-9+/=_-]+$/u;")).toHaveLength(1);
    expect(flaggedLines("const a = /^[a-zA-Z0-9\\/+]+$/;")).toHaveLength(1);
    expect(flaggedLines("const a = /[^A-Za-z0-9+/=]/;")).toHaveLength(0);
    expect(flaggedLines("const a = /^[A-Za-z0-9+/]*$/;")).toHaveLength(0);
    expect(flaggedLines("const a = /[^a-z0-9_-]+/g;")).toHaveLength(0);
    expect(flaggedLines("return everyPieceMatches(text, /^[A-Za-z0-9+/]+$/);")).toHaveLength(0);
  });

  it("is in no source file of the runtime and its extensions, except those named here", () => {
    const found: Record<string, string[]> = {};
    for (const file of [...sourceFilesIn("src"), ...sourceFilesIn("extensions")]) {
      const lines = flaggedLines(codeOfFile(file));
      if (lines.length > 0) {
        found[file] = lines.map((line) => line.trim());
      }
    }

    const unexpected = Object.keys(found).filter((file) => !(file in SMALL_INPUT));
    expect(unexpected.map((file) => `${file}: ${found[file]?.join(" | ")}`)).toEqual([]);
    // A file named above that no longer holds such a pattern leaves the list.
    expect(Object.keys(SMALL_INPUT).filter((file) => !(file in found))).toEqual([]);
  });
});
