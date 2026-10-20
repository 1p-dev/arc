/**
 * Bash's pathname expansion as the agent-confirm gate lists it: what `*`, `?`
 * and `[...]` match, the dotfile rule, escaped characters, and the bound.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expandGlob, globMatchesPath } from "./glob.js";

let root: string;

describe.skipIf(process.platform === "win32")("a pattern as bash would list it", () => {
  beforeAll(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "player-one-exec-confirm-glob-")));
    for (const name of ["a.log", "b.log", ".hidden.log", "c.txt", "*.log"]) {
      await fs.writeFile(path.join(root, name), "x");
    }
    await fs.mkdir(path.join(root, "d1", "keep"), { recursive: true });
    await fs.mkdir(path.join(root, "d2"), { recursive: true });
  });

  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  const list = async (pattern: string, maxMatches = 100) =>
    await expandGlob(`${root}/${pattern}`, { maxMatches, maxEntriesRead: 1000 });

  it("matches a dotfile only by a literal leading dot", async () => {
    expect((await list("*.log")).matches.map((match) => path.basename(match))).toEqual(["*.log", "a.log", "b.log"]);
    expect((await list(".*.log")).matches.map((match) => path.basename(match))).toEqual([".hidden.log"]);
  });

  it("reads classes and escapes", async () => {
    expect((await list("[ab].log")).matches.map((match) => path.basename(match))).toEqual(["a.log", "b.log"]);
    expect((await list("[!ab].*")).matches.map((match) => path.basename(match))).toEqual(["*.log", "c.txt"]);
    expect((await list("\\*.log")).matches).toEqual([]);
  });

  it("keeps a literal segment after a pattern only where it exists", async () => {
    expect((await list("d*/keep")).matches).toEqual([path.join(root, "d1", "keep")]);
  });

  it("says when it stopped at its bound", async () => {
    expect(await list("*", 2)).toMatchObject({ truncated: true });
  });

  it("matches a path segment by segment, never across a slash", () => {
    expect(globMatchesPath("/*", "/home")).toBe(true);
    expect(globMatchesPath("/*", "/home/nova")).toBe(false);
    expect(globMatchesPath("/home/*", "/home/nova")).toBe(true);
    expect(globMatchesPath("/home/*", "/home/.nova")).toBe(false);
  });
});
