import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PLAYER_ONE_STATE_DIRNAME } from "./config-path.js";
import { findContaining, isSamePath, isWithin, relativeWithin } from "./paths.js";

/**
 * The one comparison API. Lexical first, on `path.resolve`d inputs, and only
 * then through the filesystem, so a symlink or bind mount onto the same entry
 * still compares equal while the hot path makes no syscall.
 */

const HOME = "/home/probe";

const under = (...rest: string[]) => path.join(HOME, PLAYER_ONE_STATE_DIRNAME, ...rest);

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("isWithin", () => {
  const base = under("hooks", "transforms");
  const opts = { realpath: false };

  it("answers yes for the base itself and for anything under it, as a raw check did", () => {
    expect(isWithin(base, base, opts)).toBe(true);
    expect(isWithin(base, path.join(base, "t.mjs"), opts)).toBe(true);
    expect(isWithin(base, path.join(base, "sub", "t.mjs"), opts)).toBe(true);
  });

  it("refuses a path outside the base", () => {
    expect(isWithin(base, "/etc/passwd", opts)).toBe(false);
    expect(isWithin(base, path.join(HOME, "elsewhere"), opts)).toBe(false);
    // A sibling directory under the same config home is still outside.
    expect(isWithin(base, under("hooks", "handlers"), opts)).toBe(false);
    // A traversal that lands above the base.
    expect(isWithin(base, path.join(base, "..", "..", "secrets"), opts)).toBe(false);
    // A prefix that is not a path boundary: `transforms-evil` is not inside
    // `transforms`.
    expect(isWithin(base, `${base}-evil`, opts)).toBe(false);
  });

  it("answers yes through a symlink onto the base, and only when the filesystem is consulted", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "canon-path-comparison-"));
    tempDirs.push(root);
    const real = path.join(root, "real");
    const link = path.join(root, "link");
    fs.mkdirSync(real);
    fs.symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
    expect(isWithin(real, path.join(link, "t.mjs"))).toBe(true);
    expect(isWithin(real, path.join(link, "t.mjs"), { realpath: false })).toBe(false);
  });
});

describe("isSamePath", () => {
  const opts = { realpath: false };

  it("reads a path and its resolved form as one", () => {
    expect(isSamePath(under("extensions"), path.join(under("extensions", "voice-call"), ".."), opts)).toBe(true);
  });

  it("separates two genuinely different paths", () => {
    expect(isSamePath(under(), under("extensions"), opts)).toBe(false);
    expect(isSamePath(under(), "/data/state", opts)).toBe(false);
    expect(isSamePath("/data/state", "/data/state-old", opts)).toBe(false);
  });
});

describe("relativeWithin", () => {
  const base = under("workspaces", "bay");
  const opts = { realpath: false };

  it("returns the remainder the raw call gave", () => {
    const same = path.join(base, "flows", "FLOW.md");
    expect(relativeWithin(base, same, opts)).toBe(path.relative(base, same));
  });

  it("returns the empty string for the base itself", () => {
    expect(relativeWithin(base, base, opts)).toBe("");
  });

  it("returns null for a path outside the base", () => {
    expect(relativeWithin(base, "/etc/passwd", opts)).toBeNull();
    expect(relativeWithin(base, under("workspaces"), opts)).toBeNull();
    expect(relativeWithin(base, `${base}-archive`, opts)).toBeNull();
  });
});

describe("findContaining", () => {
  const opts = { realpath: false };
  const outer = under("workspaces", "bay");
  const inner = under("workspaces", "bay", "projects", "alpha");

  it("returns the LONGEST containing root, with the remainder measured against it", () => {
    const target = under("workspaces", "bay", "projects", "alpha", "notes.txt");
    expect(findContaining([outer, inner], target, opts)).toEqual({
      root: inner,
      relative: "notes.txt",
    });
  });

  it("returns the root exactly as it was given", () => {
    const target = under("workspaces", "bay", "notes.txt");
    expect(findContaining([`${outer}/`], target, opts)?.root).toBe(`${outer}/`);
  });

  it("returns null when no root contains the candidate", () => {
    expect(findContaining([outer, inner], "/etc/passwd", opts)).toBeNull();
    expect(findContaining([], under("workspaces", "bay"), opts)).toBeNull();
  });
});
