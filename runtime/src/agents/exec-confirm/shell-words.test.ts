/**
 * How the agent-confirm gate reads a word: as bash would expand it, without
 * running anything, and unresolved (never guessed) when its value is decided
 * only when the line runs.
 */

import { describe, expect, it } from "vitest";
import { lexShellPieces, lexShellWords } from "./shell-lex.js";
import { resolveShellWord } from "./shell-words.js";

const ENV: Record<string, string> = { HOME: "/home/nova", BUILD: "out/build", SPACED: "a b", STAR: "*.log", EMPTY: "" };
const scope = { variable: (name: string) => (name === "SETINLINE" ? null : ENV[name]) };

describe("a word as the confirm gate reads it", () => {
  it("keeps quotes and substitutions inside one word, and splits pieces at operators", () => {
    expect(lexShellWords(`rm -rf "a b" 'c d' $(echo x y) \${X:-a b} e\\ f`)).toEqual([
      ["rm", "-rf", '"a b"', "'c d'", "$(echo x y)", "${X:-a b}", "e\\ f"],
    ]);
    expect(lexShellWords("cd x && rm -rf y; ls | wc\nrm -rf z # note", { pieces: true })).toEqual([
      ["cd", "x"],
      ["rm", "-rf", "y"],
      ["ls"],
      ["wc"],
      ["rm", "-rf", "z"],
    ]);
    expect(lexShellPieces("echo a || sh; (echo b; echo c) | sh")).toEqual([
      { words: ["echo", "a"], pipedTo: false },
      { words: ["sh"], pipedTo: false },
      { words: ["echo", "b"], pipedTo: true },
      { words: ["echo", "c"], pipedTo: true },
      { words: ["sh"], pipedTo: false },
    ]);
    expect(lexShellPieces("(echo a) 2>&1 | sh; { echo b; } | sh; for d in x; do echo c; done | sh")).toEqual([
      { words: ["echo", "a"], pipedTo: true },
      { words: ["2>&1"], pipedTo: true },
      { words: ["sh"], pipedTo: false },
      { words: ["{", "echo", "b"], pipedTo: true },
      { words: ["}"], pipedTo: true },
      { words: ["sh"], pipedTo: false },
      { words: ["for", "d", "in", "x"], pipedTo: true },
      { words: ["do", "echo", "c"], pipedTo: true },
      { words: ["done"], pipedTo: true },
      { words: ["sh"], pipedTo: false },
    ]);
    expect(lexShellPieces('bash <<<"rm -rf /tmp/victim"')).toEqual([
      { words: ["bash", "<<<", '"rm -rf /tmp/victim"'], pipedTo: false },
    ]);
    expect(lexShellPieces('bash<<<"rm -rf /tmp/victim"; cat <<<"rm -rf /tmp/victim" | sh')).toEqual([
      { words: ["bash", "<<<", '"rm -rf /tmp/victim"'], pipedTo: false },
      { words: ["cat", "<<<", '"rm -rf /tmp/victim"'], pipedTo: true },
      { words: ["sh"], pipedTo: false },
    ]);
    expect(lexShellPieces("0<<<'rm -rf /tmp/victim'")).toEqual([
      { words: ["0<<<", "'rm -rf /tmp/victim'"], pipedTo: false },
    ]);
  });

  it.each([
    ["build", { kind: "literal", value: "build" }],
    ['"a b"', { kind: "literal", value: "a b" }],
    ["'$HOME'", { kind: "literal", value: "$HOME" }],
    ["$HOME/x", { kind: "literal", value: "/home/nova/x" }],
    ['"$HOME"/x', { kind: "literal", value: "/home/nova/x" }],
    ["${BUILD}/", { kind: "literal", value: "out/build/" }],
    ["~", { kind: "literal", value: "/home/nova" }],
    ["~/x", { kind: "literal", value: "/home/nova/x" }],
    ["${UNSET:-fallback}", { kind: "literal", value: "fallback" }],
    ["${EMPTY:-fallback}", { kind: "literal", value: "fallback" }],
    ["${EMPTY-kept}/x", { kind: "literal", value: "/x" }],
    ["$UNSET/", { kind: "literal", value: "/" }],
    ['"$SPACED"', { kind: "literal", value: "a b" }],
    ['"*.log"', { kind: "literal", value: "*.log" }],
    ["\\*.log", { kind: "literal", value: "*.log" }],
    ["*.log", { kind: "glob", pattern: "*.log" }],
    ["dir/[ab]?", { kind: "glob", pattern: "dir/[ab]?" }],
    ['"a*"b*', { kind: "glob", pattern: "a\\*b*" }],
    ["$UNSET", { kind: "none" }],
    ['""', { kind: "none" }],
  ])("resolves %s", (word, expected) => {
    expect(resolveShellWord(word, scope)).toEqual(expected);
  });

  it.each([
    ["$(pwd)/x", "command substitution"],
    ["`pwd`", "command substitution"],
    ["$SETINLINE", "set in this line"],
    ["$SPACED", "splits"],
    ["$STAR", "pattern"],
    ["$1", "only when the line runs"],
    ["$@", "only when the line runs"],
    ["$_", "set in this line"],
    ["~other/x", "another account"],
    ["{a,b}", "brace"],
    ["x{1..3}", "brace"],
    ["${#HOME}", "worked out only when it runs"],
    ["${UNSET:-$(pwd)}", "default"],
  ])("leaves %s unresolved, saying why", (word, reason) => {
    const resolved = resolveShellWord(word, scope);
    expect(resolved.kind).toBe("unresolved");
    expect(resolved.kind === "unresolved" && resolved.reason).toContain(reason);
  });
});
