import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  copyWorkspacePath,
  deleteWorkspaceFile,
  moveWorkspaceFile,
  readWorkspaceFileBounded,
  searchWorkspace,
  workspaceRelativeTarget,
} from "./files.js";
import { COPY_SHARED_FILE } from "./pinned-copy.js";
import { openContainedFileSync, pinContainedDirectorySync, readUnsharedFile } from "./pinned-fs.js";
import { buildZipFromDir, summarizeDirForZip } from "./zip-builder.js";

/**
 * The last gaps in the workspace's link containment: a name swapped between the
 * check and the use, a hard link, a refused move that had already changed
 * something, and the protected-path check reading the typed path.
 */

let enclosing = "";
let workspaceRoot = "";
let outside = "";

beforeEach(() => {
  enclosing = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-symlink-gaps-")));
  workspaceRoot = path.join(enclosing, "workspace");
  outside = path.join(enclosing, "outside");
  fs.mkdirSync(path.join(workspaceRoot, "docs"), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "secret.md"), "outside secret");
  fs.writeFileSync(path.join(workspaceRoot, "docs", "a.md"), "inside a");
  fs.writeFileSync(path.join(workspaceRoot, "docs", "b.md"), "inside b");
});

afterEach(() => {
  fs.rmSync(enclosing, { recursive: true, force: true });
});

const ref = (): { provider: "local"; uri: string } => ({ provider: "local", uri: workspaceRoot });
const onLinux = process.platform === "linux";

/** Replace a real folder with a link to `target`, as another process would between a check and a use. */
function swapFolderForLink(folder: string, target: string): void {
  fs.renameSync(folder, `${folder}.moved`);
  fs.symlinkSync(target, folder);
}

describe("a name swapped for a link after it was checked", () => {
  it.skipIf(!onLinux)("a pinned folder keeps acting on the folder that was checked", () => {
    const docs = path.join(workspaceRoot, "docs");
    fs.writeFileSync(path.join(outside, "a.md"), "outside a");
    const pin = pinContainedDirectorySync(fs.realpathSync(workspaceRoot), docs);
    try {
      swapFolderForLink(docs, outside);
      fs.unlinkSync(pin.entry("a.md"));
    } finally {
      pin.close();
    }
    expect(fs.readFileSync(path.join(outside, "a.md"), "utf-8")).toBe("outside a");
    expect(fs.existsSync(path.join(`${docs}.moved`, "a.md"))).toBe(false);
    expect(fs.existsSync(path.join(`${docs}.moved`, "b.md"))).toBe(true);
  });

  it("a folder whose real place is outside the root cannot be pinned", () => {
    fs.symlinkSync(outside, path.join(workspaceRoot, "out"));
    expect(() => pinContainedDirectorySync(fs.realpathSync(workspaceRoot), path.join(workspaceRoot, "out"))).toThrow(
      "invalid_workspace_path",
    );
  });

  it("a folder swapped for a link to another folder inside the root is not the folder that was checked", () => {
    fs.mkdirSync(path.join(workspaceRoot, "engram"));
    const rootReal = fs.realpathSync(workspaceRoot);
    const docs = path.join(rootReal, "docs");
    const checked = fs.realpathSync(docs);
    swapFolderForLink(docs, path.join(rootReal, "engram"));
    expect(() => pinContainedDirectorySync(rootReal, docs, undefined, checked)).toThrow("invalid_workspace_path");
    expect(() => pinContainedDirectorySync(rootReal, docs).close()).not.toThrow();
  });

  it("an archive read leaves out a file reached through a folder that is really outside the root", async () => {
    fs.symlinkSync(outside, path.join(workspaceRoot, "out"));
    const rootReal = fs.realpathSync(workspaceRoot);
    await expect(readUnsharedFile(rootReal, path.join(workspaceRoot, "out", "secret.md"))).resolves.toBeNull();
    await expect(readUnsharedFile(rootReal, path.join(workspaceRoot, "docs", "a.md"))).resolves.toEqual(
      Buffer.from("inside a"),
    );
  });

  it("an open file is proven to be inside the root after the open, and a swap afterwards changes nothing it reads", () => {
    const rootReal = fs.realpathSync(workspaceRoot);
    const file = path.join(workspaceRoot, "docs", "a.md");
    const held = openContainedFileSync(rootReal, file);
    try {
      fs.rmSync(file);
      fs.symlinkSync(path.join(outside, "secret.md"), file);
      expect(fs.readFileSync(held.fd, "utf-8")).toBe("inside a");
    } finally {
      fs.closeSync(held.fd);
    }
    fs.symlinkSync(outside, path.join(workspaceRoot, "out"));
    expect(() => openContainedFileSync(rootReal, path.join(workspaceRoot, "out", "secret.md"))).toThrow(
      "invalid_workspace_path",
    );
  });

  it("a delete whose folder is swapped for a link at the commit boundary removes nothing outside", async () => {
    fs.writeFileSync(path.join(outside, "a.md"), "outside a");
    await expect(
      deleteWorkspaceFile(ref(), "docs/a.md", () => swapFolderForLink(path.join(workspaceRoot, "docs"), outside)),
    ).rejects.toThrow();
    expect(fs.readFileSync(path.join(outside, "a.md"), "utf-8")).toBe("outside a");
    expect(fs.readFileSync(path.join(outside, "secret.md"), "utf-8")).toBe("outside secret");
  });

  it("a move whose destination folder is swapped for a link at the commit boundary creates and moves nothing outside", async () => {
    fs.mkdirSync(path.join(workspaceRoot, "target"));
    await expect(
      moveWorkspaceFile(ref(), "docs/a.md", "target/new/a.md", () =>
        swapFolderForLink(path.join(workspaceRoot, "target"), outside),
      ),
    ).rejects.toThrow();
    expect(fs.readdirSync(outside)).toEqual(["secret.md"]);
    expect(fs.existsSync(path.join(workspaceRoot, "docs", "a.md"))).toBe(true);
  });
});

describe("a hard link to a file outside the workspace", () => {
  beforeEach(() => {
    fs.linkSync(path.join(outside, "secret.md"), path.join(workspaceRoot, "docs", "linked.md"));
  });

  it("is not read by the bounded read, which an ordinary file still is", async () => {
    await expect(
      readWorkspaceFileBounded(ref(), "docs/linked.md", { enforcePhysicalContainment: true }),
    ).rejects.toThrow("invalid_workspace_path");
    const ordinary = await readWorkspaceFileBounded(ref(), "docs/a.md", { enforcePhysicalContainment: true });
    expect(ordinary.bytes.toString("utf-8")).toBe("inside a");
  });

  it("is not searched for content, and the search still finds the ordinary file", async () => {
    const hits = await searchWorkspace(ref(), "outside secret", undefined, 10, { enforcePhysicalContainment: true });
    expect(hits.hits).toEqual([]);
    const found = await searchWorkspace(ref(), "inside a", undefined, 10, { enforcePhysicalContainment: true });
    expect(found.hits.map((hit) => hit.path)).toEqual(["docs/a.md"]);
  });

  it("is not copied, and a refused copy leaves no partial folder behind", async () => {
    fs.mkdirSync(path.join(workspaceRoot, "dest"));
    await expect(copyWorkspacePath(ref(), "docs", ref(), "dest")).rejects.toMatchObject({
      message: COPY_SHARED_FILE,
      entryPath: "docs/linked.md",
    });
    expect(fs.existsSync(path.join(workspaceRoot, "dest", "docs"))).toBe(false);
    expect(fs.readFileSync(path.join(outside, "secret.md"), "utf-8")).toBe("outside secret");
  });

  it("is left out of a folder archive and its summary, which keep the ordinary files", async () => {
    const summary = await summarizeDirForZip(path.join(workspaceRoot, "docs"));
    expect(summary.fileCount).toBe(2);
    const zip = await buildZipFromDir(path.join(workspaceRoot, "docs"), workspaceRoot);
    expect(zip.includes(Buffer.from("outside secret"))).toBe(false);
    expect(zip.includes(Buffer.from("inside b"))).toBe(true);
  });

  it("can still be deleted, which removes only the name", async () => {
    await deleteWorkspaceFile(ref(), "docs/linked.md", () => undefined);
    expect(fs.readFileSync(path.join(outside, "secret.md"), "utf-8")).toBe("outside secret");
  });
});

describe("a refused move changes nothing", () => {
  it("a destination under a link that points outside creates no folder there", async () => {
    fs.symlinkSync(outside, path.join(workspaceRoot, "out"));
    await expect(moveWorkspaceFile(ref(), "docs/a.md", "out/made/deeper/a.md")).rejects.toThrow();
    expect(fs.readdirSync(outside)).toEqual(["secret.md"]);
    expect(fs.existsSync(path.join(workspaceRoot, "docs", "a.md"))).toBe(true);
  });

  it("a guard that refuses at the commit boundary leaves no new folder in the workspace", async () => {
    await expect(
      moveWorkspaceFile(ref(), "docs/a.md", "fresh/deep/a.md", () => {
        throw new Error("refused_by_caller");
      }),
    ).rejects.toThrow("refused_by_caller");
    expect(fs.existsSync(path.join(workspaceRoot, "fresh"))).toBe(false);
    expect(fs.existsSync(path.join(workspaceRoot, "docs", "a.md"))).toBe(true);
  });

  it("an existing destination is refused before any folder is made, and a plain move still lands", async () => {
    await expect(moveWorkspaceFile(ref(), "docs/a.md", "docs/b.md")).rejects.toThrow("workspace_file_exists");
    expect(fs.readFileSync(path.join(workspaceRoot, "docs", "b.md"), "utf-8")).toBe("inside b");
    const moved = await moveWorkspaceFile(ref(), "docs/a.md", "new/place/a.md");
    expect(moved).toEqual({ from: "docs/a.md", path: "new/place/a.md" });
    expect(fs.readFileSync(path.join(workspaceRoot, "new", "place", "a.md"), "utf-8")).toBe("inside a");
  });
});

describe("the name a protection list is matched against", () => {
  beforeEach(() => {
    fs.mkdirSync(path.join(workspaceRoot, "engram", "inbox"), { recursive: true });
    fs.symlinkSync("engram", path.join(workspaceRoot, "alias"));
    fs.symlinkSync("docs", path.join(workspaceRoot, "shortcut"));
  });

  it("is the folder a link in a parent leads to", () => {
    const target = workspaceRelativeTarget(workspaceRoot, ref(), "alias/inbox/note.md");
    expect(target).toBe("engram/inbox/note.md"); // identity-scan-ok: synthetic workspace symlink test path
    expect(workspaceRelativeTarget(workspaceRoot, ref(), "shortcut/a.md")).toBe("docs/a.md");
  });

  it("keeps a link as the entry itself, since removing it removes only the link", () => {
    expect(workspaceRelativeTarget(workspaceRoot, ref(), "alias")).toBe("alias");
  });

  it("keeps a part that does not exist yet as named, and refuses a folder that is really outside", () => {
    expect(workspaceRelativeTarget(workspaceRoot, ref(), "alias/new/dir/x.md")).toBe("engram/new/dir/x.md");
    fs.symlinkSync(outside, path.join(workspaceRoot, "out"));
    expect(() => workspaceRelativeTarget(workspaceRoot, ref(), "out/secret.md")).toThrow("invalid_workspace_path");
  });
});
