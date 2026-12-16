import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  copyWorkspacePath,
  createWorkspaceDirectory,
  crossMoveWorkspacePath,
  deleteWorkspaceDirectory,
  deleteWorkspaceFile,
  getWorkspaceProtection,
  isImmutablePath,
  isProtectedPath,
  jobDirInWorkspace,
  listWorkspaceDirectory,
  moveWorkspacePath,
  readWorkspaceFileForDownload,
  renameWorkspacePath,
  toPosixSeparators,
} from "../../runtime/src/workspaces/files.js";

/**
 * The mutating half of the Workspace file layer, pinned before it moves.
 *
 * These are the operations an agent or the file browser can reach, and each one
 * carries a rule that is easy to lose in a relocation: which destinations are
 * refused, which entries a listing may show, and which structural files may
 * never be deleted or renamed. Behaviour is pinned AS IT STANDS, including the
 * places where it is looser than the guard beside it -- a move is not the
 * commit that changes it.
 */

type ProtectionInput = Parameters<typeof getWorkspaceProtection>[0];

function workspaceLike(overrides: Partial<ProtectionInput>): ProtectionInput {
  return {
    id: "workspace-id",
    slug: "workspace-slug",
    name: "Workspace",
    localPath: "/nowhere",
    isDefault: false,
    isManual: false,
    isPinned: false,
    createdAt: "2026-08-29T00:00:00.000Z",
    updatedAt: "2026-08-29T00:00:00.000Z",
    ...overrides,
  };
}

let baseRoot: string;
const trees: string[] = [];

function makeTree(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(baseRoot, `${prefix}-`));
  trees.push(dir);
  return dir;
}

function refFor(dir: string) {
  return { provider: "local" as const, uri: dir };
}

beforeAll(() => {
  baseRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-mutation-guards-")));
});

afterEach(() => {
  for (const dir of trees.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(() => {
  fs.rmSync(baseRoot, { recursive: true, force: true });
});

describe("listing shows a workspace, not the filesystem around it", () => {
  it("hides dotfiles unless asked, puts directories first and counts non-hidden children", async () => {
    const root = makeTree("listing");
    fs.mkdirSync(path.join(root, "zebra"));
    fs.writeFileSync(path.join(root, "zebra", "kept.txt"), "kept\n");
    fs.writeFileSync(path.join(root, "zebra", ".hidden"), "hidden\n");
    fs.writeFileSync(path.join(root, "alpha.txt"), "alpha\n");
    fs.writeFileSync(path.join(root, ".dotfile"), "dot\n");

    const listed = await listWorkspaceDirectory(refFor(root));
    expect(listed.entries.map((entry) => `${entry.kind}:${entry.name}`)).toEqual([
      "directory:zebra",
      "file:alpha.txt",
    ]);
    expect(listed.entries[0]?.childCount).toBe(1);

    const withHidden = await listWorkspaceDirectory(refFor(root), undefined, true);
    expect(withHidden.entries.map((entry) => entry.name)).toEqual([
      "zebra",
      ".dotfile",
      "alpha.txt",
    ]);
  });

  it("drops an entry that escapes the physical root when containment is enforced", async () => {
    const root = makeTree("listing-escape");
    const outside = makeTree("listing-escape-outside");
    fs.writeFileSync(path.join(outside, "secret.txt"), "not yours\n");
    fs.writeFileSync(path.join(root, "own.txt"), "mine\n");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "escape.txt"));

    const loose = await listWorkspaceDirectory(refFor(root));
    expect(loose.entries.map((entry) => entry.name)).toEqual(["escape.txt", "own.txt"]);

    const guarded = await listWorkspaceDirectory(refFor(root), undefined, false, {
      enforcePhysicalContainment: true,
    });
    expect(guarded.entries.map((entry) => entry.name)).toEqual(["own.txt"]);
  });
});

describe("the guarded download refuses anything but a real file inside the root", () => {
  it("refuses a symlinked file and a directory", async () => {
    const root = makeTree("download");
    const outside = makeTree("download-outside");
    fs.writeFileSync(path.join(outside, "secret.txt"), "not yours\n");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "escape.txt"));
    fs.mkdirSync(path.join(root, "folder"));
    fs.writeFileSync(path.join(root, "real.txt"), "mine\n");

    await expect(
      readWorkspaceFileForDownload(refFor(root), "escape.txt", {
        enforcePhysicalContainment: true,
      }),
    ).rejects.toThrow("invalid_workspace_path");
    await expect(
      readWorkspaceFileForDownload(refFor(root), "folder", {
        enforcePhysicalContainment: true,
      }),
    ).rejects.toThrow("workspace_path_not_file");

    const read = await readWorkspaceFileForDownload(refFor(root), "real.txt", {
      enforcePhysicalContainment: true,
    });
    expect(Buffer.from(read.contentBase64, "base64").toString("utf-8")).toBe("mine\n");
    expect(read.mimeType).toBe("text/plain");
  });
});

describe("directory create and delete are one exact directory at a time", () => {
  it("refuses the root, requires an existing parent and refuses an occupied path", async () => {
    const root = makeTree("mkdir");
    fs.mkdirSync(path.join(root, "taken"));

    await expect(createWorkspaceDirectory(refFor(root), "")).rejects.toThrow(
      "workspace_directory_root_forbidden",
    );
    await expect(createWorkspaceDirectory(refFor(root), "absent/child")).rejects.toThrow("ENOENT");
    await expect(createWorkspaceDirectory(refFor(root), "taken")).rejects.toThrow(
      "workspace_path_exists",
    );

    const created = await createWorkspaceDirectory(refFor(root), "fresh");
    expect(created.path).toBe("fresh");
    expect(fs.statSync(path.join(root, "fresh")).isDirectory()).toBe(true);
  });

  it("refuses to create through a directory symlink that leaves the root", async () => {
    const root = makeTree("mkdir-symlink");
    const outside = makeTree("mkdir-symlink-outside");
    fs.symlinkSync(outside, path.join(root, "elsewhere"));

    await expect(createWorkspaceDirectory(refFor(root), "elsewhere/new")).rejects.toThrow(
      "invalid_workspace_path",
    );
    expect(fs.existsSync(path.join(outside, "new"))).toBe(false);
  });

  it("deletes only an empty directory, never the root", async () => {
    const root = makeTree("rmdir");
    fs.mkdirSync(path.join(root, "full"));
    fs.writeFileSync(path.join(root, "full", "leaf.txt"), "leaf\n");
    fs.mkdirSync(path.join(root, "empty"));

    await expect(deleteWorkspaceDirectory(refFor(root), "")).rejects.toThrow(
      "workspace_directory_root_forbidden",
    );
    await expect(deleteWorkspaceDirectory(refFor(root), "full")).rejects.toThrow(
      "workspace_directory_not_empty",
    );

    const deleted = await deleteWorkspaceDirectory(refFor(root), "empty");
    expect(deleted.path).toBe("empty");
    expect(fs.existsSync(path.join(root, "empty"))).toBe(false);
  });
});

describe("file deletion is for regular files only", () => {
  it("refuses a directory and a symlink, and deletes a plain file", async () => {
    const root = makeTree("delete-file");
    const outside = makeTree("delete-file-outside");
    fs.writeFileSync(path.join(outside, "secret.txt"), "not yours\n");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "escape.txt"));
    fs.mkdirSync(path.join(root, "folder"));
    fs.writeFileSync(path.join(root, "gone.txt"), "bye\n");

    await expect(deleteWorkspaceFile(refFor(root), "folder")).rejects.toThrow(
      "workspace_path_not_file",
    );
    await expect(deleteWorkspaceFile(refFor(root), "escape.txt")).rejects.toThrow(
      "workspace_file_symlink_not_allowed",
    );
    expect(fs.existsSync(path.join(outside, "secret.txt"))).toBe(true);

    const deleted = await deleteWorkspaceFile(refFor(root), "gone.txt");
    expect(deleted.path).toBe("gone.txt");
    expect(fs.existsSync(path.join(root, "gone.txt"))).toBe(false);
  });
});

describe("rename takes a name, move takes a destination", () => {
  it("refuses a name that is a path, and an occupied name", async () => {
    const root = makeTree("rename");
    fs.writeFileSync(path.join(root, "source.txt"), "source\n");
    fs.writeFileSync(path.join(root, "taken.txt"), "taken\n");

    await expect(renameWorkspacePath(refFor(root), "source.txt", "")).rejects.toThrow(
      "invalid_name",
    );
    await expect(renameWorkspacePath(refFor(root), "source.txt", "sub/name.txt")).rejects.toThrow(
      "invalid_name",
    );
    await expect(renameWorkspacePath(refFor(root), "source.txt", "sub\\name.txt")).rejects.toThrow(
      "invalid_name",
    );
    await expect(renameWorkspacePath(refFor(root), "source.txt", "taken.txt")).rejects.toThrow(
      "name_exists",
    );

    const renamed = await renameWorkspacePath(refFor(root), "source.txt", "renamed.txt");
    expect(renamed.path).toBe("renamed.txt");
  });

  it("stops a parent-directory name at the workspace edge", async () => {
    // At the root the destination leaves the workspace and the containment guard
    // refuses it; one level down the destination is the root itself, which already
    // exists. Neither path escapes; the shapes differ, and neither a move nor the
    // guard tighten beside it may quietly unify them.
    const root = makeTree("rename-dotdot");
    fs.mkdirSync(path.join(root, "sub"));
    fs.writeFileSync(path.join(root, "top.txt"), "top\n");
    fs.writeFileSync(path.join(root, "sub", "nested.txt"), "nested\n");

    await expect(renameWorkspacePath(refFor(root), "top.txt", "..")).rejects.toThrow(
      "invalid_name",
    );
    await expect(renameWorkspacePath(refFor(root), "sub/nested.txt", "..")).rejects.toThrow(
      "name_exists",
    );
    expect(fs.existsSync(path.join(root, "sub", "nested.txt"))).toBe(true);
  });

  it("refuses to move a directory into its own subtree or onto an occupied name", async () => {
    const root = makeTree("move");
    fs.mkdirSync(path.join(root, "branch", "inner"), { recursive: true });
    fs.mkdirSync(path.join(root, "target"));
    fs.writeFileSync(path.join(root, "target", "branch"), "occupied\n");

    await expect(moveWorkspacePath(refFor(root), "branch", "branch/inner")).rejects.toThrow(
      "invalid_destination",
    );
    await expect(moveWorkspacePath(refFor(root), "branch", "target")).rejects.toThrow(
      "name_exists",
    );

    fs.rmSync(path.join(root, "target", "branch"));
    const moved = await moveWorkspacePath(refFor(root), "branch", "target");
    expect(moved.path).toBe("target/branch");
    expect(fs.existsSync(path.join(root, "target", "branch", "inner"))).toBe(true);
  });
});

describe("copy and cross-move land inside the destination workspace", () => {
  it("copies a tree into another workspace and leaves the source alone", async () => {
    const source = makeTree("copy-source");
    const destination = makeTree("copy-destination");
    fs.mkdirSync(path.join(source, "tree"));
    fs.writeFileSync(path.join(source, "tree", "leaf.txt"), "leaf\n");
    fs.mkdirSync(path.join(destination, "into"));

    const copied = await copyWorkspacePath(refFor(source), "tree", refFor(destination), "into");
    expect(copied.path).toBe("into/tree");
    expect(fs.readFileSync(path.join(destination, "into", "tree", "leaf.txt"), "utf-8")).toBe(
      "leaf\n",
    );
    expect(fs.existsSync(path.join(source, "tree", "leaf.txt"))).toBe(true);

    await expect(
      copyWorkspacePath(refFor(source), "tree", refFor(destination), "into"),
    ).rejects.toThrow("name_exists");
  });

  it("moves a file between workspaces and removes it from the source", async () => {
    const source = makeTree("cross-source");
    const destination = makeTree("cross-destination");
    fs.writeFileSync(path.join(source, "moved.txt"), "moved\n");

    const moved = await crossMoveWorkspacePath(
      refFor(source),
      "moved.txt",
      refFor(destination),
      "",
    );
    expect(moved.path).toBe("moved.txt");
    expect(fs.existsSync(path.join(source, "moved.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(destination, "moved.txt"), "utf-8")).toBe("moved\n");
  });

  it("never copies the source root, of a Workspace or of a basePath, however it is spelt", async () => {
    // The floor under the file browser's own refusal: a copy of the root
    // carries the whole Workspace (or a job folder's whole subtree, when the
    // ref is narrowed to a basePath) into the destination, and into itself
    // when the two are one Workspace.
    const source = makeTree("copy-root-source");
    const destination = makeTree("copy-root-destination");
    fs.writeFileSync(path.join(source, "AGENTS.md"), "structure\n");
    fs.mkdirSync(path.join(source, "jobs", "run"), { recursive: true });
    fs.writeFileSync(path.join(source, "jobs", "run", "out.txt"), "job output\n");
    const narrowed = refFor(path.join(source, "jobs", "run"));

    for (const spelling of ["", ".", "./", "x/..", "jobs/.."]) {
      await expect(
        copyWorkspacePath(refFor(source), spelling, refFor(destination), ""),
        `workspace root spelt ${JSON.stringify(spelling)}`,
      ).rejects.toThrow("workspace_directory_root_forbidden");
    }
    for (const spelling of ["", ".", "x/.."]) {
      await expect(
        copyWorkspacePath(narrowed, spelling, refFor(destination), ""),
        `basePath root spelt ${JSON.stringify(spelling)}`,
      ).rejects.toThrow("workspace_directory_root_forbidden");
    }
    await expect(
      copyWorkspacePath(refFor(source), "", refFor(source), "copy"),
    ).rejects.toThrow("workspace_directory_root_forbidden");

    expect(fs.readdirSync(destination)).toEqual([]);
    expect(fs.existsSync(path.join(source, "copy"))).toBe(false);
    // The control: an entry inside the basePath still copies.
    expect((await copyWorkspacePath(narrowed, "out.txt", refFor(destination), "")).path).toBe("out.txt");
  });
});

describe("workspace protection has two modes", () => {
  it("gives an agent workspace the recursive structural list", () => {
    const protection = getWorkspaceProtection(workspaceLike({ agentId: "coordinator" }));
    expect(protection.protectedPaths).toContain("AGENTS.md");
    expect(protection.protectedPaths).toContain("engram");
    expect(protection.protectedExact).toEqual([]);
  });

  it("gives a default workspace the structural list plus the exact-only jobs entry", () => {
    const protection = getWorkspaceProtection(workspaceLike({ isDefault: true }));
    expect(protection.protectedPaths).toEqual(["AGENTS.md", "engram"]);
    expect(protection.protectedExact).toEqual(["jobs"]);
  });

  // Was "protects nothing on an ordinary named workspace". The 0.3.198
  // shakedown destroyed a real AGENTS.md through exactly that gap, so the
  // structural entries now belong to every workspace kind.
  it("gives an ordinary named workspace the structural list and nothing else", () => {
    const protection = getWorkspaceProtection(workspaceLike({}));
    expect(protection).toEqual({
      protectedPaths: ["AGENTS.md", "engram"],
      protectedExact: [],
      immutablePaths: ["AGENTS.md", "engram"],
    });
  });

  it("protects children of a recursive entry but not of an exact one", () => {
    const agent = getWorkspaceProtection(workspaceLike({ agentId: "coordinator" }));
    expect(isProtectedPath(agent, "engram")).toBe(true);
    expect(isProtectedPath(agent, "engram/inbox/note.md")).toBe(true); // identity-scan-ok: synthetic protected path test
    expect(isProtectedPath(agent, "engramme.md")).toBe(false);

    const byDefault = getWorkspaceProtection(workspaceLike({ isDefault: true }));
    expect(isProtectedPath(byDefault, "jobs")).toBe(true);
    expect(isProtectedPath(byDefault, "jobs/2026/Aug/slug/report.md")).toBe(false);
  });

  it("normalises case, separators and leading slashes before deciding", () => {
    const agent = getWorkspaceProtection(workspaceLike({ agentId: "coordinator" }));
    expect(isProtectedPath(agent, "agents.md")).toBe(true);
    expect(isProtectedPath(agent, "/AGENTS.md")).toBe(true);
    // The separator fold is win32-only ON PURPOSE, and this line asserted the
    // behaviour it replaced. On POSIX a backslash is an ordinary character in a
    // filename, so folding it here matched `engram\x.txt` against the `engram`
    // tree while the writer put that file at the workspace root, OUTSIDE it --
    // rights decided on one path, the write landing on another (0.3.212
    // shakedown abnormality 1, fixed in 0.3.213). The stale expectation has
    // been failing the `tests-unit` battery lane ever since. Assert the
    // platform we are on, and pin both sides where the fold can be asked
    // directly, so neither half can drift again.
    expect(isProtectedPath(agent, "engram\\inbox\\note.md")).toBe(process.platform === "win32");
    expect(toPosixSeparators("engram\\inbox\\note.md", "win32")).toBe("engram/inbox/note.md"); // identity-scan-ok: synthetic path test
    expect(toPosixSeparators("engram\\inbox\\note.md", "linux")).toBe("engram\\inbox\\note.md");
    expect(isProtectedPath(agent, "")).toBe(false);
    expect(isProtectedPath({ protectedPaths: [], protectedExact: [], immutablePaths: [] }, "AGENTS.md")).toBe(false);
  });

  it("holds AGENTS.md and engram immutable in every kind, and nothing else", () => {
    for (const ws of [workspaceLike({ agentId: "coordinator" }), workspaceLike({ isDefault: true }), workspaceLike({})]) {
      const protection = getWorkspaceProtection(ws);
      expect(isImmutablePath(protection, "AGENTS.md")).toBe(true);
      expect(isImmutablePath(protection, "engram/inbox/note.md")).toBe(true); // identity-scan-ok: synthetic protected path test
      // Protected against deletion, but an owner still rewrites it.
      expect(isImmutablePath(protection, "ROLE.md")).toBe(false);
      expect(isImmutablePath(protection, "notes/report.md")).toBe(false);
      // A nested AGENTS.md is ordinary content: the runtime only ever loads the
      // one at the workspace root.
      expect(isImmutablePath(protection, "checkout/docs/AGENTS.md")).toBe(false);
    }
  });
});

describe("a job directory is a path inside a workspace, not a workspace of its own", () => {
  it("builds jobs/<year>/<Mon>/<slug>", () => {
    const now = new Date();
    const expected = path.join(
      "/workspaces/default",
      "jobs",
      String(now.getFullYear()),
      now.toLocaleString("en-GB", { month: "short" }),
      "acme-rollout",
    );
    expect(jobDirInWorkspace("/workspaces/default", "acme-rollout")).toBe(expected);
  });
});
