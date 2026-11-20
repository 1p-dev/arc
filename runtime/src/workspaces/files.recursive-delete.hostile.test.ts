import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Recursive deletes of workspace paths (`deleteWorkspacePath`, `deleteWorkspaceTree`, refused-copy cleanup, and
 * cross-workspace move source removal), tested with a folder swapped for a link mid-delete (#151). Each walks through
 * `removePinnedTree`; swaps are injected from inside the `fs/promises` call the walk is about to make.
 *
 * Each site is checked with the descriptor walk (Linux) and with the walk by re-checked real paths forced on, which is
 * what macOS, Windows and a Linux without /proc get.
 */

const fsHook = vi.hoisted(() => {
  const state = { before: undefined as undefined | ((op: string, target: string) => void) };
  function wrapFsPromises(actual: typeof import("node:fs/promises")) {
    function wrap<A extends unknown[], R>(op: string, fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
      return (...args: A) => {
        try {
          state.before?.(op, String(args[0]));
        } catch (error) {
          return Promise.reject(error);
        }
        return fn(...args);
      };
    }
    const wrapped = {
      lstat: wrap("lstat", actual.lstat),
      open: wrap("open", actual.open),
      readdir: wrap("readdir", actual.readdir),
      rename: wrap("rename", actual.rename),
      rmdir: wrap("rmdir", actual.rmdir),
      unlink: wrap("unlink", actual.unlink),
    };
    return { ...actual, ...wrapped, default: { ...actual, ...wrapped } };
  }
  return { state, wrapFsPromises };
});

// `files.ts` imports `fs/promises` and the walk `node:fs/promises`: both spellings get the hook.
vi.mock("node:fs/promises", async (importOriginal) =>
  fsHook.wrapFsPromises(await importOriginal<typeof import("node:fs/promises")>()),
);
vi.mock("fs/promises", async (importOriginal) =>
  fsHook.wrapFsPromises(await importOriginal<typeof import("node:fs/promises")>()),
);

let toolRoot = "";

vi.mock("./access.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireWorkspaceFileAccess: async (workspaceId: string) => ({
    workspace: { id: workspaceId, localPath: toolRoot },
    basePath: undefined,
    entitlement: "workspace" as const,
  }),
}));

const { copyWorkspacePath, crossMoveWorkspacePath, deleteWorkspacePath, deleteWorkspaceTree } =
  await import("./files.js");
const { __testing: pinnedFs } = await import("./pinned-fs.js");
const { COPY_SHARED_FILE } = await import("./pinned-copy.js");
const { createWorkspaceDeleteFileTool } = await import("./tools.js");

/** Where a `/proc/self/fd/<fd>/<name>` path really leads now; any other path as it is. */
function realOf(at: string): string {
  const match = /^\/proc\/self\/fd\/(\d+)(\/.*)?$/.exec(at);
  if (!match) {
    return at;
  }
  try {
    return fs.readlinkSync(`/proc/self/fd/${match[1]}`) + (match[2] ?? "");
  } catch {
    return at;
  }
}

let enclosing = "";
let root = "";
let other = "";
let outside = "";

/** `tree/child/{victim,other}.txt` and `tree/top.txt` under `at`. */
function plantTree(at: string): void {
  fs.mkdirSync(path.join(at, "tree", "child"), { recursive: true });
  fs.writeFileSync(path.join(at, "tree", "child", "victim.txt"), "inside");
  fs.writeFileSync(path.join(at, "tree", "child", "other.txt"), "inside");
  fs.writeFileSync(path.join(at, "tree", "top.txt"), "inside");
}

beforeEach(() => {
  enclosing = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-recursive-delete-")));
  root = path.join(enclosing, "workspace");
  other = path.join(enclosing, "other-workspace");
  outside = path.join(enclosing, "state");
  fs.mkdirSync(root);
  fs.mkdirSync(other);
  fs.mkdirSync(outside);
  plantTree(root);
  // What an agent would aim the link at: the state dir, with its secrets and auth store.
  for (const name of ["victim.txt", "other.txt", ".env", "auth-profiles.json"]) {
    fs.writeFileSync(path.join(outside, name), "outside, must survive");
  }
  toolRoot = root;
});

afterEach(() => {
  fsHook.state.before = undefined;
  pinnedFs.setPinByRealPath(false);
  fs.rmSync(enclosing, { recursive: true, force: true });
});

const OUTSIDE_NAMES = [".env", "auth-profiles.json", "other.txt", "victim.txt"];
const outsideIntact = () => fs.readdirSync(outside).toSorted();
const refFor = (at: string) => ({ provider: "local" as const, uri: at });

/** Moves `folder` aside and puts a link to the state dir in its place, on the `nth` walk `readdir` of `folder`. */
function swapWhenListed(folder: string, nth = 1): () => boolean {
  let done = false;
  let listings = 0;
  fsHook.state.before = (op, at) => {
    if (!done && op === "readdir" && realOf(at) === folder && ++listings === nth) {
      done = true;
      fs.renameSync(folder, `${folder}.orig`);
      fs.symlinkSync(outside, folder);
    }
  };
  return () => done;
}

/**
 * As `swapWhenListed`, and every rename fails as it does across devices, so a move takes its copy-then-remove path.
 * The copy lists the source first, through held folders too, so the swap is made on the removal's listing, the second.
 */
function crossDeviceAndSwapWhenListed(folder: string): () => boolean {
  const swapped = swapWhenListed(folder, 2);
  const swap = fsHook.state.before;
  fsHook.state.before = (op, at) => {
    if (op === "rename") {
      throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
    }
    swap?.(op, at);
  };
  return swapped;
}

/** `tree/child/hard.txt` shares an inode with a file in the workspace, so a copy of `tree` is refused partway. */
function plantSharedFile(): void {
  fs.writeFileSync(path.join(root, "keep.txt"), "kept");
  fs.linkSync(path.join(root, "keep.txt"), path.join(root, "tree", "child", "hard.txt"));
}

const walks = [
  ...(process.platform === "linux" ? [["the descriptor walk", false] as const] : []),
  ["the walk by real paths (off Linux)", true] as const,
];

for (const [label, byRealPath] of walks) {
  describe(`a child folder swapped for a link mid-delete, under ${label}`, () => {
    beforeEach(() => {
      pinnedFs.setPinByRealPath(byRealPath);
    });

    it("deleteWorkspaceTree refuses and deletes nothing it points to", async () => {
      const swapped = swapWhenListed(path.join(root, "tree", "child"));
      await expect(deleteWorkspaceTree(refFor(root), "tree")).rejects.toThrow("workspace_directory_changed");
      expect(swapped()).toBe(true);
      expect(outsideIntact()).toEqual(OUTSIDE_NAMES);
    });

    it("the delete RPC's deleteWorkspacePath refuses and deletes nothing it points to", async () => {
      const swapped = swapWhenListed(path.join(root, "tree", "child"));
      await expect(deleteWorkspacePath(refFor(root), "tree")).rejects.toThrow("workspace_directory_changed");
      expect(swapped()).toBe(true);
      expect(outsideIntact()).toEqual(OUTSIDE_NAMES);
    });

    it("a refused copy's cleanup deletes nothing it points to, and the copy keeps its own refusal", async () => {
      plantSharedFile();
      const swapped = swapWhenListed(path.join(other, "tree", "child"));
      await expect(copyWorkspacePath(refFor(root), "tree", refFor(other), "")).rejects.toThrow(COPY_SHARED_FILE);
      expect(swapped()).toBe(true);
      expect(outsideIntact()).toEqual(OUTSIDE_NAMES);
      expect(fs.readFileSync(path.join(root, "tree", "child", "victim.txt"), "utf8")).toBe("inside");
    });

    it("a cross-workspace move's source removal refuses and deletes nothing it points to", async () => {
      const swapped = crossDeviceAndSwapWhenListed(path.join(root, "tree", "child"));
      await expect(crossMoveWorkspacePath(refFor(root), "tree", refFor(other), "")).rejects.toThrow(
        "workspace_directory_changed",
      );
      expect(swapped()).toBe(true);
      expect(outsideIntact()).toEqual(OUTSIDE_NAMES);
      // The copy landed before the removal was refused.
      expect(fs.readFileSync(path.join(other, "tree", "child", "victim.txt"), "utf8")).toBe("inside");
    });
  });

  describe(`every recursive delete still works, under ${label}`, () => {
    beforeEach(() => {
      pinnedFs.setPinByRealPath(byRealPath);
      // A link to the state dir and a hard link to its auth store, inside the tree: each goes as a name.
      fs.symlinkSync(outside, path.join(root, "tree", "child", "state-link"));
      fs.linkSync(path.join(outside, "auth-profiles.json"), path.join(root, "tree", "auth-hard-link.json"));
    });

    const untouchedOutside = () => {
      expect(outsideIntact()).toEqual(OUTSIDE_NAMES);
      expect(fs.readFileSync(path.join(outside, "auth-profiles.json"), "utf8")).toBe("outside, must survive");
      expect(fs.statSync(path.join(outside, "auth-profiles.json")).nlink).toBe(1);
    };

    it("deleteWorkspaceTree removes the tree, counts its names and leaves what its links point to", async () => {
      expect(await deleteWorkspaceTree(refFor(root), "tree")).toEqual({ path: "tree", entries: 3 });
      expect(fs.existsSync(path.join(root, "tree"))).toBe(false);
      untouchedOutside();
    });

    it("deleteWorkspacePath removes a tree, a link to a folder as the link, and a file", async () => {
      fs.symlinkSync(outside, path.join(root, "state-link"));
      await deleteWorkspacePath(refFor(root), "state-link");
      await deleteWorkspacePath(refFor(root), "tree/top.txt");
      await deleteWorkspacePath(refFor(root), "tree");
      expect(fs.readdirSync(root)).toEqual([]);
      untouchedOutside();
    });

    it("a refused copy leaves no partial tree behind", async () => {
      plantSharedFile();
      await expect(copyWorkspacePath(refFor(root), "tree", refFor(other), "")).rejects.toThrow(COPY_SHARED_FILE);
      expect(fs.readdirSync(other)).toEqual([]);
      // The source keeps its hard link to the auth store, so the store still has two names.
      expect(outsideIntact()).toEqual(OUTSIDE_NAMES);
      expect(fs.readFileSync(path.join(outside, "auth-profiles.json"), "utf8")).toBe("outside, must survive");
    });

    it("a cross-workspace move that copies removes the source as it goes", async () => {
      // A copy refuses a file another name shares, so the hard link stays behind here.
      fs.rmSync(path.join(root, "tree", "auth-hard-link.json"));
      fsHook.state.before = (op) => {
        if (op === "rename") {
          throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
        }
      };
      expect(await crossMoveWorkspacePath(refFor(root), "tree", refFor(other), "")).toEqual({ path: "tree" });
      expect(fs.existsSync(path.join(root, "tree"))).toBe(false);
      expect(fs.lstatSync(path.join(other, "tree", "child", "state-link")).isSymbolicLink()).toBe(true);
      expect(outsideIntact()).toEqual(OUTSIDE_NAMES);
    });
  });
}

describe("a recursive delete aimed outside the workspace by its path", () => {
  // `..`, an absolute path, percent-encoded and double-encoded traversal, and a backslash: none reaches the state dir
  // beside the workspace. The encoded and backslashed spellings are names that do not exist here, never decoded.
  const ABSOLUTE = "<the state dir's absolute path>";
  const spellings = [
    "../state",
    "tree/../../state",
    ABSOLUTE,
    "%2e%2e/state",
    "%2e%2e%2fstate",
    "%252e%252e%252fstate",
    "..\\state",
  ];

  for (const spelling of spellings) {
    it(`refuses ${spelling} through both delete entry points`, async () => {
      const aimed = spelling === ABSOLUTE ? outside : spelling;
      await expect(deleteWorkspacePath(refFor(root), aimed)).rejects.toThrow();
      await expect(deleteWorkspaceTree(refFor(root), aimed)).rejects.toThrow();
      expect(outsideIntact()).toEqual(OUTSIDE_NAMES);
      expect(fs.existsSync(path.join(root, "tree", "child", "victim.txt"))).toBe(true);
    });
  }

  it("refuses a path that runs through a link to the state dir", async () => {
    fs.symlinkSync(outside, path.join(root, "state-link"));
    for (const aimed of ["state-link/.env", "state-link/auth-profiles.json"]) {
      await expect(deleteWorkspacePath(refFor(root), aimed)).rejects.toThrow();
    }
    await expect(deleteWorkspaceTree(refFor(root), "state-link")).rejects.toThrow();
    expect(outsideIntact()).toEqual(OUTSIDE_NAMES);
  });
});

describe("the recursive workspace_delete_file tool over the new walk", () => {
  async function deleteTree(relPath: string): Promise<string> {
    const result = await createWorkspaceDeleteFileTool({}).execute("call-1", {
      workspaceId: "ws-recursive-delete",
      path: relPath,
      recursive: true,
      confirm: relPath,
    });
    return JSON.stringify(result);
  }

  it("still refuses the protected trees and files", async () => {
    fs.mkdirSync(path.join(root, "engram", "inbox"), { recursive: true });
    fs.writeFileSync(path.join(root, "engram", "inbox", "note.md"), "memory");
    fs.writeFileSync(path.join(root, "AGENTS.md"), "standing orders");
    expect(await deleteTree("engram")).toContain("protected_path");
    expect(await deleteTree("engram/inbox")).toContain("protected_path");
    expect(await deleteTree("AGENTS.md")).toContain("protected_path");
    expect(fs.readFileSync(path.join(root, "engram", "inbox", "note.md"), "utf8")).toBe("memory");
    expect(fs.readFileSync(path.join(root, "AGENTS.md"), "utf8")).toBe("standing orders");
  });

  it.skipIf(process.platform !== "linux")(
    "answers a swap mid-delete as a refusal that names no host or descriptor path",
    async () => {
      const swapped = swapWhenListed(path.join(root, "tree", "child"));
      const text = await deleteTree("tree");
      expect(swapped()).toBe(true);
      expect(text).toContain("workspace_delete_file_failed");
      expect(text).not.toContain(enclosing);
      expect(text).not.toContain("/proc/self/fd");
      expect(outsideIntact()).toEqual(OUTSIDE_NAMES);
    },
  );
});
