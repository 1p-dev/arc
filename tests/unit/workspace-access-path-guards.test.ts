import { describe, expect, it } from "vitest";

import { isPathWithinWorkspace } from "../../easyclaw/src/workspaces/access.js";

/**
 * The lexical containment predicate the Workspace access layer applies, pinned
 * before it moves.
 *
 * This is the half of the containment rule that runs BEFORE anything touches
 * the disk: given a Workspace root and a target, is the target inside it? The
 * file layer's `assertWorkspacePathPhysicallyContained` resolves symlinks and
 * compares real paths; this one is pure string and `path.resolve` arithmetic,
 * and it is what decides which Workspace a path belongs to in the first place
 * -- `requireWorkspacePathAccess` picks the LONGEST matching root, so a
 * predicate that answers true too readily hands a path to the wrong
 * Workspace's ACL, and one that answers false too readily refuses a legitimate
 * write with "workspace not found".
 *
 * The failure this rules out by name is the sibling-prefix one: `/srv/ws` and
 * `/srv/ws-archive` share a string prefix and are unrelated directories. A
 * `startsWith` without the separator would treat the second as inside the
 * first.
 */

describe("isPathWithinWorkspace", () => {
  it("accepts the root itself and anything beneath it", () => {
    expect(isPathWithinWorkspace("/srv/ws", "/srv/ws")).toBe(true);
    expect(isPathWithinWorkspace("/srv/ws", "/srv/ws/notes.txt")).toBe(true);
    expect(isPathWithinWorkspace("/srv/ws", "/srv/ws/a/b/c/deep.txt")).toBe(true);
  });

  it("refuses a sibling that merely shares the root's name prefix", () => {
    // The whole reason the separator is part of the comparison.
    expect(isPathWithinWorkspace("/srv/ws", "/srv/ws-archive")).toBe(false);
    expect(isPathWithinWorkspace("/srv/ws", "/srv/ws-archive/notes.txt")).toBe(false);
    expect(isPathWithinWorkspace("/srv/ws", "/srv/wsx")).toBe(false);
  });

  it("refuses a parent, an unrelated tree and an escape through ..", () => {
    expect(isPathWithinWorkspace("/srv/ws", "/srv")).toBe(false);
    expect(isPathWithinWorkspace("/srv/ws", "/etc/passwd")).toBe(false);
    expect(isPathWithinWorkspace("/srv/ws", "/srv/ws/../outside.txt")).toBe(false);
    expect(isPathWithinWorkspace("/srv/ws", "/srv/ws/a/../../outside.txt")).toBe(false);
  });

  it("normalises both sides before comparing, so a spelling cannot smuggle a path in or out", () => {
    // Resolution happens on BOTH arguments: a root written with a trailing
    // separator or an inner `..` is the same root.
    expect(isPathWithinWorkspace("/srv/ws/", "/srv/ws/notes.txt")).toBe(true);
    expect(isPathWithinWorkspace("/srv/other/../ws", "/srv/ws/notes.txt")).toBe(true);
    expect(isPathWithinWorkspace("/srv/ws", "/srv/ws/./a/./notes.txt")).toBe(true);
    expect(isPathWithinWorkspace("/srv/ws//", "/srv/ws//a//notes.txt")).toBe(true);
    // And a normalised escape is still an escape.
    expect(isPathWithinWorkspace("/srv/ws/", "/srv/ws/../ws-archive/notes.txt")).toBe(false);
  });

  it("keeps a deeper root distinct from a shallower one, which is how the longest match wins", () => {
    // `requireWorkspacePathAccess` sorts candidate roots by length and takes
    // the first, so a nested Workspace must own its own subtree rather than
    // the parent claiming it too.
    const nested = "/srv/ws/projects/alpha";
    expect(isPathWithinWorkspace(nested, `${nested}/notes.txt`)).toBe(true);
    expect(isPathWithinWorkspace("/srv/ws", `${nested}/notes.txt`)).toBe(true);
    expect(isPathWithinWorkspace(nested, "/srv/ws/notes.txt")).toBe(false);
  });

  it("treats a relative argument as relative to the process, not as a root of its own", () => {
    // Both sides go through `path.resolve`, so a relative pair compares under
    // the current working directory rather than as bare strings.
    expect(isPathWithinWorkspace("ws", "ws/notes.txt")).toBe(true);
    expect(isPathWithinWorkspace("ws", "ws-archive/notes.txt")).toBe(false);
  });
});
