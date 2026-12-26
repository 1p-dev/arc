import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { UnifiedResult } from "../context-search-shared.js";
import { withoutMissingNotes } from "./present-notes.js";

/** A search never lists a Memory Space note that is no longer in the space's folder. */
describe("withoutMissingNotes", () => {
  let space = "";
  let root = "";

  beforeEach(() => {
    space = fs.mkdtempSync(path.join(os.tmpdir(), "present-notes-"));
    root = path.join(space, "memory");
    fs.mkdirSync(path.join(root, "concepts"), { recursive: true });
    fs.writeFileSync(path.join(root, "concepts", "kept.md"), "kept\n");
  });

  afterEach(() => {
    fs.rmSync(space, { recursive: true, force: true });
  });

  const hit = (filePath: string | undefined, rank?: UnifiedResult["rank"]): UnifiedResult => ({
    provider: "fold:notes",
    path: filePath ?? "a title",
    snippet: "text",
    ...(filePath ? { filePath } : {}),
    ...(rank ? { rank } : {}),
  });
  const paths = (hits: UnifiedResult[]) => hits.map((entry) => entry.path);

  it("leaves out a note that was moved or deleted, and keeps the rest in order", async () => {
    const hits = [hit("inbox/moved.md"), hit("concepts/kept.md"), hit("concepts/gone/deeper.md")];
    expect(paths(await withoutMissingNotes(hits, root, "s-1"))).toEqual(["concepts/kept.md"]);
  });

  it("keeps a note named from the space's own folder, as the read action opens it", async () => {
    expect(await withoutMissingNotes([hit("memory/concepts/kept.md")], root, "s-1")).toHaveLength(1);
  });

  it("keeps what it cannot judge: no file, a commit, a path outside the folder, an absolute path", async () => {
    const hits = [
      hit(undefined),
      hit("inbox/then.md", { origin: "git" }),
      hit("../../elsewhere.md"),
      hit("/another/host/note.md"),
    ];
    expect(await withoutMissingNotes(hits, root, "s-1")).toEqual(hits);
  });

  it("judges nothing when the folder is not on this host", async () => {
    const hits = [hit("inbox/moved.md")];
    expect(await withoutMissingNotes(hits, path.join(space, "not-here"), "s-1")).toEqual(hits);
    expect(await withoutMissingNotes(hits, undefined, "s-1")).toEqual(hits);
  });
});
