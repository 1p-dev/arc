// The merge that places an import's files: the mode they land with, and the
// live folder's own modes when the import merges on top of it and when the
// undo puts it back. Mode bits mean nothing on Windows, so the file is POSIX only.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RESTORED_FILE_MODE, mergeDirWithUndo } from "./apply-fs.js";
import type { ApplyContext } from "./apply-types.js";

const posix = process.platform !== "win32";
const modeOf = (file: string): number => fs.statSync(file).mode & 0o777;

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apply-fs-"));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A staged tree as the extraction leaves it: every file `0o600`. */
function staged(files: Record<string, string>): string {
  const dir = path.join(tmp, "extracted");
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, { mode: 0o600 });
  }
  return dir;
}

function context(undo: boolean): ApplyContext {
  return (undo ? { fsUndo: [], fsCleanup: [] } : {}) as unknown as ApplyContext;
}

describe.skipIf(!posix)("placing an import's files", () => {
  it.each([
    ["with an undo log", true],
    ["without one", false],
  ])("places each file readable beyond the gateway, whatever mode the staging gave it (%s)", (_label, undo) => {
    const src = staged({ "memory/concepts/portable.md": "durable\n", "README.md": "The Space.\n" });
    const dest = path.join(tmp, "space");

    mergeDirWithUndo(context(undo), dest, src);

    expect(modeOf(path.join(dest, "memory", "concepts", "portable.md"))).toBe(RESTORED_FILE_MODE);
    expect(modeOf(path.join(dest, "README.md"))).toBe(RESTORED_FILE_MODE);
    expect(fs.readFileSync(path.join(dest, "memory", "concepts", "portable.md"), "utf-8")).toBe("durable\n");
    // The staging itself stays private.
    expect(modeOf(path.join(src, "README.md"))).toBe(0o600);
  });

  it("keeps the live folder's own modes when the import merges on top", () => {
    const dest = path.join(tmp, "workspace");
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(path.join(dest, "notes.md"), "old\n", { mode: 0o600 });
    const src = staged({ "notes.md": "new\n", "added.md": "added\n" });

    mergeDirWithUndo(context(true), dest, src);

    expect(modeOf(path.join(dest, "run.sh"))).toBe(0o755);
    expect(fs.readFileSync(path.join(dest, "notes.md"), "utf-8")).toBe("new\n");
    // An overwritten file is the import's now, and placed as one.
    expect(modeOf(path.join(dest, "notes.md"))).toBe(RESTORED_FILE_MODE);
    expect(modeOf(path.join(dest, "added.md"))).toBe(RESTORED_FILE_MODE);
  });

  it("the undo puts the live folder back exactly, modes included", async () => {
    const dest = path.join(tmp, "workspace");
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(path.join(dest, "notes.md"), "old\n", { mode: 0o600 });
    const src = staged({ "notes.md": "new\n", "added.md": "added\n" });
    const ctx = context(true);

    mergeDirWithUndo(ctx, dest, src);
    for (const undo of [...ctx.fsUndo!].reverse()) {
      await undo();
    }

    expect(modeOf(path.join(dest, "run.sh"))).toBe(0o755);
    expect(fs.readFileSync(path.join(dest, "notes.md"), "utf-8")).toBe("old\n");
    expect(modeOf(path.join(dest, "notes.md"))).toBe(0o600);
    expect(fs.existsSync(path.join(dest, "added.md"))).toBe(false);
  });
});
