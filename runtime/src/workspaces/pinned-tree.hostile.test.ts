import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pinContainedDirectorySync, type PinnedDirectory } from "./pinned-fs.js";
import { measurePinnedTree } from "./pinned-measure.js";
import { PINNED_TREE_MAX_DEPTH, removePinnedTree, removeTreeAt } from "./pinned-tree.js";

/**
 * The recursive delete inside an agent-writable folder (#151). These tests inject a link swap at the moment the walk
 * is about to look at, open, list or remove an entry, from inside the filesystem call it is about to make, and check
 * that nothing outside the tree is deleted. The walk's own sites in `files.ts` are pinned in
 * `files.recursive-delete.hostile.test.ts`.
 */

const hook = vi.hoisted(() => ({ before: undefined as undefined | ((op: string, target: string) => void) }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  function wrap<A extends unknown[], R>(op: string, fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
    return (...args: A) => {
      try {
        hook.before?.(op, String(args[0]));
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
    unlink: wrap("unlink", actual.unlink),
    rmdir: wrap("rmdir", actual.rmdir),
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

/** Moves `folder` to `aside` and puts a link to `target` in its place, once, on the first call `match` accepts. */
function swapOnce(
  match: (op: string, real: string) => boolean,
  folder: string,
  target: string,
  aside = `${folder}.orig`,
): () => boolean {
  let done = false;
  hook.before = (op, at) => {
    if (!done && match(op, realOf(at))) {
      done = true;
      fs.renameSync(folder, aside);
      fs.symlinkSync(target, folder);
    }
  };
  return () => done;
}

const outsideIntact = () => fs.readdirSync(outside).toSorted();
const child = () => path.join(root, "tree", "child");
const tree = () => path.join(root, "tree");

/** A pin of the workspace root, as the walk's callers make one: through a descriptor on Linux. */
async function withRootPin<T>(use: (pin: PinnedDirectory) => Promise<T>): Promise<T> {
  const pin = pinContainedDirectorySync(root, root);
  try {
    return await use(pin);
  } finally {
    pin.close();
  }
}

/** A pin that holds no descriptor, as off Linux: the walk goes by re-checked real paths. */
const byRealPath = (): PinnedDirectory => ({
  real: root,
  self: root,
  entry: (name) => path.join(root, name),
  close: () => undefined,
});

describe.skipIf(process.platform !== "linux")("the descriptor walk: a folder swapped for a link mid-delete", () => {
  it("refuses a child folder swapped as it is listed, having followed nothing out of the tree", async () => {
    const swapped = swapOnce((op, real) => op === "readdir" && real === child(), child(), outside);
    await withRootPin((pin) => expect(removePinnedTree(pin, ["tree"])).rejects.toThrow("workspace_directory_changed"));
    expect(swapped()).toBe(true);
    expect(outsideIntact()).toEqual(["other.txt", "victim.txt"]);
    // What the walk held was the child folder itself: its files went through it, and the link was left as it is.
    expect(fs.readdirSync(`${child()}.orig`)).toEqual([]);
    expect(fs.lstatSync(child()).isSymbolicLink()).toBe(true);
  });

  it("refuses a child folder swapped between its look and its open", async () => {
    const swapped = swapOnce((op, real) => op === "open" && real === child(), child(), outside);
    await withRootPin((pin) => expect(removePinnedTree(pin, ["tree"])).rejects.toThrow("workspace_directory_changed"));
    expect(swapped()).toBe(true);
    expect(outsideIntact()).toEqual(["other.txt", "victim.txt"]);
  });

  it("removes a child folder swapped just before its look as the link it now is", async () => {
    const swapped = swapOnce(
      (op, real) => op === "lstat" && real === child(),
      child(),
      outside,
      path.join(enclosing, "moved-child"),
    );
    await withRootPin(async (pin) =>
      expect(await removePinnedTree(pin, ["tree"])).toEqual({ removed: true, entries: 2 }),
    );
    expect(swapped()).toBe(true);
    expect(fs.existsSync(tree())).toBe(false);
    expect(outsideIntact()).toEqual(["other.txt", "victim.txt"]);
    expect(fs.readdirSync(path.join(enclosing, "moved-child")).toSorted()).toEqual(["other.txt", "victim.txt"]);
  });

  it("refuses a file swapped for a folder between its look and its unlink", async () => {
    const file = path.join(tree(), "top.txt");
    let done = false;
    hook.before = (op, at) => {
      if (!done && op === "unlink" && realOf(at) === file) {
        done = true;
        fs.rmSync(file);
        fs.mkdirSync(file);
        fs.writeFileSync(path.join(file, "planted.txt"), "planted");
      }
    };
    await withRootPin((pin) => expect(removePinnedTree(pin, ["tree"])).rejects.toThrow("workspace_directory_changed"));
    expect(done).toBe(true);
    expect(fs.readFileSync(path.join(file, "planted.txt"), "utf8")).toBe("planted");
  });

  it("treats a folder someone else removed mid-walk as gone, not as a refusal", async () => {
    let done = false;
    hook.before = (op, at) => {
      if (!done && op === "open" && realOf(at) === child()) {
        done = true;
        fs.rmSync(child(), { recursive: true });
      }
    };
    await withRootPin(async (pin) =>
      expect(await removePinnedTree(pin, ["tree"])).toEqual({ removed: true, entries: 2 }),
    );
    expect(done).toBe(true);
    expect(fs.existsSync(tree())).toBe(false);
  });

  it("refuses a top folder that is not the one the caller checked", async () => {
    const checked = fs.statSync(tree());
    fs.renameSync(tree(), path.join(root, "tree.checked"));
    fs.mkdirSync(tree());
    await withRootPin((pin) =>
      expect(removePinnedTree(pin, ["tree"], { expected: { dev: checked.dev, ino: checked.ino } })).rejects.toThrow(
        "workspace_directory_changed",
      ),
    );
    expect(fs.existsSync(tree())).toBe(true);
  });

  it("walks the folders on the way without following a link, and answers a missing entry when asked to", async () => {
    fs.symlinkSync(outside, path.join(root, "via"));
    await withRootPin(async (pin) => {
      await expect(removePinnedTree(pin, ["via", "victim.txt"])).rejects.toThrow("workspace_directory_changed");
      expect(await removePinnedTree(pin, ["tree", "gone"], { missingOk: true })).toEqual({
        removed: false,
        entries: 0,
      });
      await expect(removePinnedTree(pin, ["tree", "gone"])).rejects.toMatchObject({ code: "ENOENT" });
      expect(await removePinnedTree(pin, ["tree", "child"])).toEqual({ removed: true, entries: 2 });
    });
    expect(outsideIntact()).toEqual(["other.txt", "victim.txt"]);
    expect(fs.readdirSync(tree())).toEqual(["top.txt"]);
  });

  it(`refuses a tree deeper than ${PINNED_TREE_MAX_DEPTH} folders, and what lies past the bound stays`, async () => {
    const deepest = path.join(tree(), ...Array.from({ length: PINNED_TREE_MAX_DEPTH + 1 }, () => "d"));
    fs.mkdirSync(deepest, { recursive: true });
    fs.writeFileSync(path.join(deepest, "leaf.txt"), "deep");
    await withRootPin((pin) => expect(removePinnedTree(pin, ["tree"])).rejects.toThrow("workspace_tree_too_deep"));
    expect(fs.readFileSync(path.join(deepest, "leaf.txt"), "utf8")).toBe("deep");
  });
});

describe("links and names inside the tree, in both walks", () => {
  const walks = [
    ...(process.platform === "linux" ? [["the descriptor walk", "descriptor"] as const] : []),
    ["the walk by real paths", "real-path"] as const,
  ];

  for (const [label, walk] of walks) {
    const run = (segments: string[]) =>
      walk === "descriptor"
        ? withRootPin((pin) => removePinnedTree(pin, segments))
        : removePinnedTree(byRealPath(), segments);

    it(`${label} removes a link to a folder or a file outside as the link, and leaves what it points to`, async () => {
      fs.symlinkSync(outside, path.join(child(), "out"));
      fs.symlinkSync(path.join(outside, "victim.txt"), path.join(tree(), "file-link"));
      expect(await run(["tree"])).toEqual({ removed: true, entries: 3 });
      expect(fs.existsSync(tree())).toBe(false);
      expect(outsideIntact()).toEqual(["other.txt", "victim.txt"]);
      expect(fs.readFileSync(path.join(outside, "victim.txt"), "utf8")).toBe("outside, must survive");
    });

    it(`${label} removes a hard link to a file outside as one name, and the file keeps its bytes`, async () => {
      fs.linkSync(path.join(outside, "victim.txt"), path.join(child(), "hard.txt"));
      expect(fs.statSync(path.join(outside, "victim.txt")).nlink).toBe(2);
      expect((await run(["tree"])).removed).toBe(true);
      expect(fs.statSync(path.join(outside, "victim.txt")).nlink).toBe(1);
      expect(fs.readFileSync(path.join(outside, "victim.txt"), "utf8")).toBe("outside, must survive");
    });

    it.skipIf(process.platform !== "linux")(`${label} removes a name that is not valid UTF-8`, async () => {
      // Bytes a UTF-8 decoder turns into U+FFFD: named back as a string, the name would not be found.
      const name = Buffer.concat([Buffer.from(path.join(child(), "bad-")), Buffer.from([0xff, 0xfe])]);
      fs.writeFileSync(name, "inside");
      fs.mkdirSync(Buffer.concat([Buffer.from(path.join(tree(), "dir-")), Buffer.from([0xc3, 0x28])]));
      expect((await run(["tree"])).removed).toBe(true);
      expect(fs.existsSync(tree())).toBe(false);
    });

    it(`${label} refuses a name that is not one entry`, async () => {
      for (const segments of [[".."], ["tree", ".."], ["tree/child"], [""], []]) {
        await expect(run(segments)).rejects.toThrow("invalid_workspace_path");
      }
      expect(fs.existsSync(path.join(child(), "victim.txt"))).toBe(true);
    });
  }
});

describe("the walk by real paths, where the pin holds no descriptor (off Linux)", () => {
  it("refuses a child folder swapped as it is listed, and deletes nothing outside", async () => {
    const swapped = swapOnce((op, at) => op === "readdir" && at === child(), child(), outside);
    await expect(removePinnedTree(byRealPath(), ["tree"])).rejects.toThrow("workspace_directory_changed");
    expect(swapped()).toBe(true);
    expect(outsideIntact()).toEqual(["other.txt", "victim.txt"]);
  });

  it("refuses at the next check when the tree itself is swapped for a link between two of its entries", async () => {
    // The stated limit off Linux: the one call made in the gap between a check and its use follows the swap (here an
    // unlink of the tree's own file, moved). The check before the next call refuses, so the walk goes no further.
    let done = false;
    hook.before = (op, at) => {
      if (!done && op === "unlink" && path.dirname(at) === tree()) {
        done = true;
        fs.renameSync(tree(), path.join(enclosing, "tree.moved"));
        fs.symlinkSync(path.join(enclosing, "tree.moved"), tree());
      }
    };
    await expect(removePinnedTree(byRealPath(), ["tree"])).rejects.toThrow("workspace_directory_changed");
    expect(done).toBe(true);
    expect(outsideIntact()).toEqual(["other.txt", "victim.txt"]);
  });

  describe("on Windows, a read-only file", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform") ?? { value: process.platform };
    beforeEach(() => {
      Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    });
    afterEach(() => {
      Object.defineProperty(process, "platform", platform);
    });

    /** Windows refuses to unlink a read-only file with EPERM; this stands in for it, once per file. */
    function refuseOnceAsReadOnly(file: string): () => boolean {
      let refused = false;
      hook.before = (op, at) => {
        if (!refused && op === "unlink" && at === file) {
          refused = true;
          throw Object.assign(new Error(`EPERM: operation not permitted, unlink '${at}'`), { code: "EPERM" });
        }
      };
      return () => refused;
    }

    it("is made writable and removed, as fs.rm did", async () => {
      const refused = refuseOnceAsReadOnly(path.join(child(), "victim.txt"));
      expect((await removePinnedTree(byRealPath(), ["tree"])).removed).toBe(true);
      expect(refused()).toBe(true);
      expect(fs.existsSync(tree())).toBe(false);
    });

    it("that shares its inode with another name is left as it is, since its mode is the other name's too", async () => {
      fs.linkSync(path.join(outside, "victim.txt"), path.join(child(), "hard.txt"));
      fs.chmodSync(path.join(outside, "victim.txt"), 0o444);
      const refused = refuseOnceAsReadOnly(path.join(child(), "hard.txt"));
      await expect(removePinnedTree(byRealPath(), ["tree"])).rejects.toMatchObject({ code: "EPERM" });
      expect(refused()).toBe(true);
      expect(fs.statSync(path.join(outside, "victim.txt")).mode & 0o777).toBe(0o444);
    });
  });
});

describe("counting what a recursive delete would take (the apps remove's dry run)", () => {
  it.skipIf(process.platform !== "linux")("counts a link as itself and never what it points to", async () => {
    fs.symlinkSync(outside, path.join(tree(), "out"));
    const measure = await withRootPin((pin) => measurePinnedTree(pin, "tree", 100));
    expect(measure.files).toBe(4);
    expect(measure.bytes).toBeLessThan(200);
  });

  it.skipIf(process.platform !== "linux")(
    "counts nothing from where a subfolder swapped for a link as it is looked at points",
    async () => {
      fs.writeFileSync(path.join(outside, "big.bin"), Buffer.alloc(50_000));
      const swapped = swapOnce((op, real) => op === "lstat" && real === child(), child(), outside);
      const measure = await withRootPin((pin) => measurePinnedTree(pin, "tree", 100));
      expect(swapped()).toBe(true);
      expect(measure.bytes).toBeLessThan(1_000);
    },
  );

  it.skipIf(process.platform !== "linux")("stops at its bound", async () => {
    expect((await withRootPin((pin) => measurePinnedTree(pin, "tree", 1))).files).toBeLessThanOrEqual(1);
  });

  it("by real paths, counts a link as itself and refuses a folder swapped for one as it is listed", async () => {
    fs.symlinkSync(outside, path.join(tree(), "out"));
    expect((await measurePinnedTree(byRealPath(), "tree", 100)).files).toBe(4);
    const swapped = swapOnce((op, at) => op === "readdir" && at === child(), child(), outside);
    await expect(measurePinnedTree(byRealPath(), "tree", 100)).rejects.toThrow("workspace_directory_changed");
    expect(swapped()).toBe(true);
  });
});

describe("removeTreeAt, for a caller holding a path (#152)", () => {
  it("removes a tree under its root, and answers removed: false for one already gone", async () => {
    expect(await removeTreeAt(path.join(root, "tree"), root)).toEqual({ removed: true, entries: 2 });
    expect(await removeTreeAt(path.join(root, "tree", "child"), root)).toEqual({ removed: false, entries: 0 });
  });

  it("refuses a folder on the way that a link leads out of the root", async () => {
    fs.renameSync(path.join(root, "tree"), path.join(enclosing, "aside"));
    fs.symlinkSync(outside, path.join(root, "tree"));
    await expect(removeTreeAt(path.join(root, "tree", "victim.txt"), root)).rejects.toThrow();
    expect(outsideIntact()).toEqual(["other.txt", "victim.txt"]);
  });

  it("never answers 'not there' for a tree whose folder went mid-walk", async () => {
    const child = path.join(root, "tree", "child");
    hook.before = (op, at) => {
      if (op === "readdir" && realOf(at) === child) {
        hook.before = undefined;
        fs.rmSync(child, { recursive: true });
      }
    };
    const answer = await removeTreeAt(path.join(root, "tree"), root).catch(() => "refused");
    expect(answer === "refused" || !fs.existsSync(path.join(root, "tree"))).toBe(true);
  });
});

describe("expected identity, for an entry that is not a folder (a failed copy's top file, #152)", () => {
  it("refuses a file swapped for a folder since it was made, and leaves the folder", async () => {
    const made = fs.lstatSync(path.join(root, "tree", "top.txt"));
    // Moved aside, not deleted: a freed inode can be reused at once by the folder made in its place.
    fs.renameSync(path.join(root, "tree", "top.txt"), path.join(enclosing, "top-aside.txt"));
    fs.mkdirSync(path.join(root, "tree", "top.txt"));
    fs.writeFileSync(path.join(root, "tree", "top.txt", "kept.txt"), "an agent's");
    const pin = pinContainedDirectorySync(root, path.join(root, "tree"));
    try {
      await expect(removePinnedTree(pin, ["top.txt"], { missingOk: true, expected: made })).rejects.toThrow(
        "workspace_directory_changed",
      );
    } finally {
      pin.close();
    }
    expect(fs.readdirSync(path.join(root, "tree", "top.txt"))).toEqual(["kept.txt"]);
  });
});
