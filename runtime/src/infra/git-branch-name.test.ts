/**
 * A branch name is one `git check-ref-format --branch` takes. The verdicts
 * below are git's own (git 2.43), so the rules written out in
 * `git-branch-name.ts` are pinned against the tool they copy.
 */

import { describe, expect, it } from "vitest";
import { isGitBranchName } from "./git-branch-name.js";

describe("a git branch name", () => {
  it.each([
    "main",
    "release/2026-11",
    "feature/x.y",
    "a./b",
    "x.lock.y",
    "x/HEAD",
    "@",
    "a@b",
    "a{b",
    "a#b",
    "a+b",
    "é",
  ])("takes %s, as git does", (name) => {
    expect(isGitBranchName(name)).toBe(true);
  });

  it.each([
    ["HEAD", "HEAD"],
    ["a leading dash", "-x"],
    ["two dots", "a..b"],
    ["a name ending in .lock", "a.lock"],
    ["a part ending in .lock", "a.lock/b"],
    ["@{", "a@{b"],
    ["a reflog shorthand", "@{-1}"],
    ["a space", "a b"],
    ["a tab", "a\tb"],
    ["a newline", "a\nb"],
    ["DEL", "a\u007fb"],
    ["a NUL", "a\u0000b"],
    ["a tilde", "a~b"],
    ["a caret", "a^b"],
    ["a colon", "a:b"],
    ["a question mark", "a?b"],
    ["an asterisk", "a*b"],
    ["an open bracket", "a[b"],
    ["a backslash", "a\\b"],
    ["a trailing slash", "a/"],
    ["a leading slash", "/a"],
    ["a doubled slash", "a//b"],
    ["a trailing dot", "a."],
    ["a part that ends the name with a dot", "a/b."],
    ["a leading dot", ".a"],
    ["a part with a leading dot", "a/.b"],
    ["a dot alone", "."],
    ["nothing", ""],
  ])("refuses %s, as git does", (_case, name) => {
    expect(isGitBranchName(name)).toBe(false);
  });

  // `--branch` checks `refs/heads/<name>`, so a full ref passes it: the caller refuses one itself.
  it("takes a full ref, which git checks under refs/heads/", () => {
    expect(isGitBranchName("refs/tags/v9.9.9")).toBe(true);
  });
});
