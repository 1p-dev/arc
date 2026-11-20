import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __testing } from "../knowledge/memory-space-descriptor-walk.js";
import { deleteWorkspacePath, deleteWorkspaceTree } from "./files.js";
import { pinContainedDirectorySync, type PinnedDirectory } from "./pinned-fs.js";
import { measurePinnedTree, removePinnedTree } from "./pinned-tree.js";

/**
 * A recursive delete in an agent-writable folder. These tests inject a link swap at the moment the walk is about to
 * list, open or look at a folder, from inside the filesystem call it is about to make, and check that nothing outside
 * the tree is deleted or counted.
 */

const hook = vi.hoisted(() => ({ before: undefined as undefined | ((op: string, target: string) => void) }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  function wrap<A extends unknown[], R>(op: string, fn: (...args: A) => R): (...args: A) => R {
    return (...args: A) => {
      hook.before?.(op, String(args[0]));
      return fn(...args);
    };
  }
  const wrapped = {
    lstat: wrap("lstat", actual.lstat),
    open: wrap("open", actual.open),
    readdir: wrap("readdir", actual.readdir),
  };
  return { ...actual, ...wrapped, default: { ...actual, ...wrapped } };
});

/** Where a `/proc/self/fd/<fd>/<name>` path really leads now, so a hook can match the walk's descriptor paths. */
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
let outside = "";

beforeEach(() => {
  enclosing = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-pinned-tree-")));
  root = path.join(enclosing, "workspace");
  outside = path.join(enclosing, "outside");
  fs.mkdirSync(path.join(root, "tree", "child"), { recursive: true });
  fs.mkdirSync(outside);
  for (const name of ["victim.txt", "other.txt"]) {
    fs.writeFileSync(path.join(root, "tree", "child", name), "inside");
    fs.writeFileSync(path.join(outside, name), "outside, must survive");
  }
  fs.writeFileSync(path.join(root, "tree", "top.txt"), "inside");
});

afterEach(() => {
  hook.before = undefined;
  fs.rmSync(enclosing, { recursive: true, force: true });
});

/** Moves `folder` aside and puts a link to `target` in its place, once, on the first call `match` accepts. */
function swapOnce(match: (op: string, real: string) => boolean, folder: string, target: string): () => boolean {
  let done = false;
  hook.before = (op, at) => {
    if (!done && match(op, realOf(at))) {
      done = true;
      fs.renameSync(folder, `${folder}.orig`);
      fs.symlinkSync(target, folder);
    }
  };
  return () => done;
}

const outsideIntact = () => fs.readdirSync(outside).toSorted();
const child = () => path.join(root, "tree", "child");
const ref = () => ({ provider: "local" as const, uri: root });
const pinRoot = (): PinnedDirectory => pinContainedDirectorySync(root, root);

describe.skipIf(process.platform !== "linux")("a folder swapped for a link in the middle of a recursive delete", () => {
  it("deleteWorkspaceTree follows nothing out of the tree when a child folder is swapped as it is listed", async () => {
    const swapped = swapOnce((op, real) => op === "readdir" && real === child(), child(), outside);
    await expect(deleteWorkspaceTree(ref(), "tree")).rejects.toThrow("workspace_directory_changed");
    expect(swapped()).toBe(true);
    expect(outsideIntact()).toEqual(["other.txt", "victim.txt"]);
    // What the walk held was the child folder itself: its files went, and the link was left as it is.
    expect(fs.readdirSync(`${child()}.orig`)).toEqual([]);
    expect(fs.lstatSync(child()).isSymbolicLink()).toBe(true);
  });

  it("the workspace delete RPC's recursive remove follows nothing out of the tree either", async () => {
    const swapped = swapOnce((op, real) => op === "readdir" && real === child(), child(), outside);
    await expect(deleteWorkspacePath(ref(), "tree")).rejects.toThrow("workspace_directory_changed");
    expect(swapped()).toBe(true);
    expect(outsideIntact()).toEqual(["other.txt", "victim.txt"]);
  });

  it("refuses a child folder swapped for a link between its look and its open", async () => {
    const swapped = swapOnce((op, real) => op === "open" && real === child(), child(), outside);
    const pin = pinRoot();
    try {
      await expect(removePinnedTree(pin, ["tree"])).rejects.toThrow("workspace_directory_changed");
    } finally {
      pin.close();
    }
    expect(swapped()).toBe(true);
    expect(outsideIntact()).toEqual(["other.txt", "victim.txt"]);
  });

  it("removes a link to a folder outside as the link, and leaves what it points to", async () => {
    fs.symlinkSync(outside, path.join(root, "tree", "out"));
    const pin = pinRoot();
    try {
      expect(await removePinnedTree(pin, ["tree"])).toEqual({ removed: true, entries: 3 });
    } finally {
      pin.close();
    }
    expect(fs.existsSync(path.join(root, "tree"))).toBe(false);
    expect(outsideIntact()).toEqual(["other.txt", "victim.txt"]);
  });

  it("refuses a top folder that is not the one the caller checked", async () => {
    const checked = fs.statSync(path.join(root, "tree"));
    fs.renameSync(path.join(root, "tree"), path.join(root, "tree.checked"));
    fs.mkdirSync(path.join(root, "tree"));
    const pin = pinRoot();
    try {
      await expect(
        removePinnedTree(pin, ["tree"], { expected: { dev: checked.dev, ino: checked.ino } }),
      ).rejects.toThrow("workspace_directory_changed");
    } finally {
      pin.close();
    }
    expect(fs.existsSync(path.join(root, "tree"))).toBe(true);
  });

  it("walks the folders on the way without following a link, and answers a missing entry when asked to", async () => {
    fs.symlinkSync(outside, path.join(root, "via"));
    const pin = pinRoot();
    try {
      await expect(removePinnedTree(pin, ["via", "victim.txt"])).rejects.toThrow("workspace_directory_changed");
      expect(await removePinnedTree(pin, ["tree", "gone"], { missingOk: true })).toEqual({
        removed: false,
        entries: 0,
      });
      expect(await removePinnedTree(pin, ["tree", "child"])).toEqual({ removed: true, entries: 2 });
    } finally {
      pin.close();
    }
    expect(outsideIntact()).toEqual(["other.txt", "victim.txt"]);
    expect(fs.readdirSync(path.join(root, "tree"))).toEqual(["top.txt"]);
  });
});

describe.skipIf(process.platform !== "linux")("counting what a recursive delete would take", () => {
  it("counts a link as itself and never what it points to", async () => {
    fs.symlinkSync(outside, path.join(root, "tree", "out"));
    const pin = pinRoot();
    try {
      const measure = await measurePinnedTree(pin, "tree", 100);
      expect(measure.files).toBe(4);
      expect(measure.bytes).toBeLessThan(200);
    } finally {
      pin.close();
    }
  });

  it("counts nothing from where a subfolder swapped for a link as it is looked at points", async () => {
    fs.writeFileSync(path.join(outside, "big.bin"), Buffer.alloc(50_000));
    const swapped = swapOnce((op, real) => op === "lstat" && real === child(), child(), outside);
    const pin = pinRoot();
    try {
      const measure = await measurePinnedTree(pin, "tree", 100);
      expect(swapped()).toBe(true);
      expect(measure.bytes).toBeLessThan(1_000);
    } finally {
      pin.close();
    }
  });

  it("stops at its bound", async () => {
    const pin = pinRoot();
    try {
      expect((await measurePinnedTree(pin, "tree", 1)).files).toBeLessThanOrEqual(1);
    } finally {
      pin.close();
    }
  });
});

describe("where the descriptor walk is unavailable (off Linux, or no /proc)", () => {
  beforeEach(() => {
    __testing.setDescriptorWalk(false);
  });
  afterEach(() => {
    __testing.setDescriptorWalk(undefined);
  });

  const byName = (): PinnedDirectory => ({
    real: root,
    self: root,
    entry: (name) => path.join(root, name),
    close: () => undefined,
  });

  it("still deletes a folder, removes a link inside it as the link, and leaves its target outside untouched", async () => {
    fs.symlinkSync(outside, path.join(root, "tree", "child", "out"));
    fs.symlinkSync(path.join(outside, "victim.txt"), path.join(root, "tree", "file-link"));
    const pin = pinRoot();
    try {
      expect(await removePinnedTree(pin, ["tree"])).toEqual({ removed: true, entries: 3 });
    } finally {
      pin.close();
    }
    expect(fs.existsSync(path.join(root, "tree"))).toBe(false);
    expect(outsideIntact()).toEqual(["other.txt", "victim.txt"]);
    expect(fs.readFileSync(path.join(outside, "victim.txt"), "utf8")).toBe("outside, must survive");
  });

  it("deletes through deleteWorkspaceTree and the delete RPC, and through a pin that holds no descriptor", async () => {
    fs.mkdirSync(path.join(root, "second", "deep"), { recursive: true });
    fs.symlinkSync(outside, path.join(root, "second", "deep", "out"));
    fs.mkdirSync(path.join(root, "third"));
    expect(await deleteWorkspaceTree(ref(), "tree")).toEqual({ path: "tree", entries: 2 });
    await deleteWorkspacePath(ref(), "second");
    expect(await removePinnedTree(byName(), ["third"])).toEqual({ removed: true, entries: 0 });
    expect(fs.readdirSync(root)).toEqual([]);
    expect(outsideIntact()).toEqual(["other.txt", "victim.txt"]);
  });

  it("refuses, and deletes nothing outside, when a child folder is swapped for a link as it is listed", async () => {
    const swapped = swapOnce((op, real) => op === "readdir" && real === child(), child(), outside);
    await expect(deleteWorkspaceTree(ref(), "tree")).rejects.toThrow("workspace_directory_changed");
    expect(swapped()).toBe(true);
    expect(outsideIntact()).toEqual(["other.txt", "victim.txt"]);
  });

  it("counts a link as itself and refuses a folder swapped for one", async () => {
    fs.symlinkSync(outside, path.join(root, "tree", "out"));
    expect((await measurePinnedTree(byName(), "tree", 100)).files).toBe(4);
    const swapped = swapOnce((op, real) => op === "readdir" && real === child(), child(), outside);
    await expect(measurePinnedTree(byName(), "tree", 100)).rejects.toThrow("workspace_directory_changed");
    expect(swapped()).toBe(true);
  });
});
