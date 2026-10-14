import { describe, expect, it } from "vitest";

import { isPathWithinWorkspace } from "../../runtime/src/workspaces/access.js";

/**
 * The lexical containment predicate the Workspace access layer applies.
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
 *
 * AMENDED 2026-09-02 (lane/resolver-containment) from "lexical" to
 * "spelling-aware lexical". The arithmetic below is unchanged for every root
 * outside the config home -- which is every case in the first describe, and
 * every tenant -- but a Workspace root under `~/.easy` or `~/.openclaw` now
 * matches a target written with the other name, because after the 2026-09-02
 * resolver ruling those are two spellings of ONE directory and the raw
 * predicate answered "outside every Workspace" for paths that were inside one.
 * The second describe is that half of the contract, with its controls.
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

describe("isPathWithinWorkspace across the two spellings of the config home", () => {
  const HOME = "/home/probe";
  const playerOneRoot = `${HOME}/.1p/workspaces/bay`;
  const oldRoot = `${HOME}/.1p/workspaces/bay`;

  function underHome<T>(fn: () => T): T {
    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    const previousPlayerOneHome = process.env.PLAYER_ONE_HOME;
    process.env.HOME = HOME;
    process.env.USERPROFILE = HOME;
    delete process.env.PLAYER_ONE_HOME;
    try {
      return fn();
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
      if (previousPlayerOneHome === undefined) delete process.env.PLAYER_ONE_HOME;
      else process.env.PLAYER_ONE_HOME = previousPlayerOneHome;
    }
  }

  it("matches a persisted root against a target derived under the other name", () => {
    // The mai shape: the row was written before the flip, the target is
    // derived after it. Raw, every file tool answered "not inside any
    // Workspace" and the agent surface failed closed.
    underHome(() => {
      expect(isPathWithinWorkspace(oldRoot, `${playerOneRoot}/notes.txt`)).toBe(true);
      expect(isPathWithinWorkspace(playerOneRoot, `${oldRoot}/notes.txt`)).toBe(true);
      expect(isPathWithinWorkspace(oldRoot, playerOneRoot)).toBe(true);
    });
  });

  it("still refuses a sibling, a parent and an escape in the twin spelling (negative controls)", () => {
    underHome(() => {
      // The sibling-prefix rule survives the widening: a separator boundary is
      // still required, in every spelling.
      expect(isPathWithinWorkspace(oldRoot, `${HOME}/.1p/workspaces/bay-archive`)).toBe(false);
      expect(isPathWithinWorkspace(oldRoot, `${HOME}/.1p/workspaces/bayx/notes.txt`)).toBe(false);
      // A sibling Workspace under the other name is not this Workspace.
      expect(isPathWithinWorkspace(oldRoot, `${HOME}/.1p/workspaces/other/notes.txt`)).toBe(false);
      // The parent, and an escape out through `..`.
      expect(isPathWithinWorkspace(oldRoot, `${HOME}/.1p/workspaces`)).toBe(false);
      expect(isPathWithinWorkspace(oldRoot, `${playerOneRoot}/../../../.ssh/id_rsa`)).toBe(false);
      // Somewhere else entirely.
      expect(isPathWithinWorkspace(oldRoot, "/etc/passwd")).toBe(false);
    });
  });

  it("leaves a root outside the config home single-spelled (tenants unchanged)", () => {
    underHome(() => {
      // A tenant's Workspace lives under its PVC, has one name, and gains no
      // twin: a config-home path must not reach into it.
      expect(isPathWithinWorkspace("/data/workspaces/bay", "/data/workspaces/bay/notes.txt")).toBe(
        true,
      );
      expect(isPathWithinWorkspace("/data/workspaces/bay", `${oldRoot}/notes.txt`)).toBe(false);
      expect(isPathWithinWorkspace(oldRoot, "/data/workspaces/bay/notes.txt")).toBe(false);
    });
  });

  it("is unchanged when HOME is somewhere else (the widening is anchored at the home)", () => {
    // Without the fixture home in place, `~/.easy` and `~/.openclaw` are just
    // two ordinary directories and neither contains the other.
    const previousHome = process.env.HOME;
    process.env.HOME = "/home/someone-else";
    try {
      expect(isPathWithinWorkspace(oldRoot, `${playerOneRoot}/notes.txt`)).toBe(false);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });
});
