import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadPinnedFiles } from "./pinned-file-read.js";

// Skills run A2 (2026-11-17): a management chat's own workspace is not the
// project's, and the arc's folder is in the project's. A pin may be in the
// session's own workspace or in the workspace of the project its chat is filed
// in, and in nothing else: not another project's, not a link, not a protected
// file.

let base: string;
let own: string;
let project: string;
let otherProject: string;

beforeAll(async () => {
  base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "pinned-file-roots-")));
  own = join(base, "workspaces", "main");
  project = join(base, "workspaces", "projects", "this-project");
  otherProject = join(base, "workspaces", "projects", "another-project");
  for (const dir of [own, project, otherProject]) {
    await fs.mkdir(join(dir, "arc"), { recursive: true });
  }
  await fs.writeFile(join(project, "arc", "ARC.md"), "The arc, in the project.\n");
  await fs.writeFile(join(own, "NOTES.md"), "Its own notes.\n");
  await fs.writeFile(join(otherProject, "arc", "SECRET.md"), "Another project's file.\n");
  // The same name in both: the first workspace has it, the second is never asked.
  await fs.writeFile(join(own, "arc", "BOTH.md"), "own copy\n");
  await fs.writeFile(join(project, "arc", "BOTH.md"), "project copy\n");
  // Links: one inside the project that leaves it, and one in the first workspace over a file the second has.
  await fs.symlink(join(otherProject, "arc", "SECRET.md"), join(project, "arc", "LINK-OUT.md"));
  await fs.symlink(join(project, "arc", "ARC.md"), join(own, "arc", "LINK-OVER.md"));
  await fs.writeFile(join(project, "arc", "LINK-OVER.md"), "regular, in the project\n");
});

afterAll(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

const load = async (pins: string[], roots: { root: string; also?: string[] } = { root: own, also: [project] }) =>
  loadPinnedFiles({ ...roots, pins });

describe("a pin in the session's own workspace or its project's", () => {
  it("a file in the project's workspace pins, though the session's own has no such folder", async () => {
    expect(await load(["arc/ARC.md"])).toEqual([
      { pin: "arc/ARC.md", ok: true, text: "The arc, in the project.\n", bytes: 25 },
    ]);
  });

  it("a file in the session's own workspace still pins", async () => {
    expect(await load(["NOTES.md"])).toMatchObject([{ ok: true, text: "Its own notes.\n" }]);
  });

  it("a name both have is read from the first, and only the first", async () => {
    expect(await load(["arc/BOTH.md"])).toMatchObject([{ ok: true, text: "own copy\n" }]);
    expect(await load(["arc/BOTH.md"], { root: project, also: [own] })).toMatchObject([
      { ok: true, text: "project copy\n" },
    ]);
  });

  it("a session with only the one workspace reads as it did", async () => {
    expect(await load(["arc/ARC.md"], { root: own })).toEqual([{ pin: "arc/ARC.md", ok: false, failure: "missing" }]);
  });
});

describe("what neither workspace holds is never read", () => {
  it("a file in another project's workspace is missing from both, by its relative name", async () => {
    expect(await load(["arc/SECRET.md"])).toEqual([{ pin: "arc/SECRET.md", ok: false, failure: "missing" }]);
  });

  it.each([
    ["a traversal into another project", "../projects/another-project/arc/SECRET.md"],
    ["a traversal out of the project", "arc/../../another-project/arc/SECRET.md"],
    ["an absolute path to another project's file", "/etc/hostname"],
  ])("%s is refused, by the lexical rules, whatever the roots", async (_case, pin) => {
    expect(await load([pin])).toEqual([{ pin, ok: false, failure: "refused" }]);
  });

  it("a link in the project's workspace that leaves it is refused, though its target exists", async () => {
    expect(await load(["arc/LINK-OUT.md"])).toEqual([{ pin: "arc/LINK-OUT.md", ok: false, failure: "refused" }]);
  });

  it("a link found first is the answer: a regular file of the same name in the second workspace is not read round it", async () => {
    expect(await load(["arc/LINK-OVER.md"])).toEqual([{ pin: "arc/LINK-OVER.md", ok: false, failure: "refused" }]);
  });

  it("a refusal in the project's workspace is not softened by a miss in the first", async () => {
    expect(await load(["arc/LINK-OUT.md", "arc/ARC.md"])).toMatchObject([{ failure: "refused" }, { ok: true }]);
  });
});
