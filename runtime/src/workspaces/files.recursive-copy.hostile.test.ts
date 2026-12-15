import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The workspace copy and the copy half of a cross-workspace move, tested with a folder swapped for a link mid-copy
 * (#151). Both copy through `copyPinnedTree`; each swap is injected from inside the `fs/promises` call the walk is
 * about to make.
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
      open: wrap("open", actual.open),
      readdir: wrap("readdir", actual.readdir),
      rename: wrap("rename", actual.rename),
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

const { copyWorkspacePath, crossMoveWorkspacePath } = await import("./files.js");
const { __testing: pinnedFs } = await import("./pinned-fs.js");
const { COPY_SHARED_FILE, CopyRefusedError } = await import("./pinned-copy.js");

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

beforeEach(() => {
  enclosing = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-recursive-copy-")));
  root = path.join(enclosing, "workspace");
  other = path.join(enclosing, "other-workspace");
  outside = path.join(enclosing, "state");
  fs.mkdirSync(path.join(root, "tree", "child"), { recursive: true });
  fs.mkdirSync(other);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(root, "tree", "child", "inside.txt"), "inside");
  fs.writeFileSync(path.join(root, "tree", "top.txt"), "inside");
  // What an agent would aim a link at: the state dir, with its secrets.
  fs.writeFileSync(path.join(outside, ".env"), "OUTSIDE_SECRET=1");
  fs.writeFileSync(path.join(outside, "auth-profiles.json"), "outside secret");
});

afterEach(() => {
  fsHook.state.before = undefined;
  pinnedFs.setPinByRealPath(false);
  fs.rmSync(enclosing, { recursive: true, force: true });
});

const OUTSIDE_NAMES = new Set([".env", "auth-profiles.json"]);
const refFor = (at: string) => ({ provider: "local" as const, uri: at });

/** Every file's bytes under `at`, joined, walked without following a link (`readdir`'s own walk follows). */
function allBytes(at: string): string {
  return fs
    .readdirSync(at)
    .map((name) => path.join(at, name))
    .map((full) => {
      const stat = fs.lstatSync(full);
      return stat.isDirectory() ? allBytes(full) : stat.isFile() ? fs.readFileSync(full, "utf8") : "";
    })
    .join("\n");
}

function crossDevice(): void {
  const swap = fsHook.state.before;
  fsHook.state.before = (op, at) => {
    if (op === "rename") {
      throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
    }
    swap?.(op, at);
  };
}

/** The two copies, each as one call: the workspace copy, and a cross-workspace move that has to copy. */
const copies = [
  ["copyWorkspacePath", () => copyWorkspacePath(refFor(root), "tree", refFor(other), "")],
  [
    "crossMoveWorkspacePath's copy half",
    () => {
      crossDevice();
      return crossMoveWorkspacePath(refFor(root), "tree", refFor(other), "");
    },
  ],
] as const;

const walks = [
  ...(process.platform === "linux" ? [["the descriptor walk", false] as const] : []),
  ["the walk by real paths (off Linux)", true] as const,
];

for (const [label, byRealPath] of walks) {
  for (const [site, run] of copies) {
    describe(`${site}, under ${label}`, () => {
      beforeEach(() => {
        pinnedFs.setPinByRealPath(byRealPath);
      });

      it("brings nothing from the state dir into the destination when a source folder is swapped for a link", async () => {
        const child = path.join(root, "tree", "child");
        let swapped = false;
        const swap = (op: string, at: string) => {
          if (!swapped && op === "readdir" && realOf(at) === child) {
            swapped = true;
            fs.renameSync(child, `${child}.orig`);
            fs.symlinkSync(outside, child);
          }
        };
        fsHook.state.before = swap;
        await run().catch(() => undefined);
        expect(swapped).toBe(true);
        expect(allBytes(other)).not.toMatch(/OUTSIDE_SECRET|outside secret/);
      });

      it("writes nothing into the state dir when a destination folder is swapped for a link", async () => {
        const made = path.join(other, "tree", "child");
        let swapped = false;
        fsHook.state.before = (op, at) => {
          if (!swapped && op === "open" && realOf(at) === path.join(made, "inside.txt")) {
            swapped = true;
            fs.renameSync(made, `${made}.orig`);
            fs.symlinkSync(outside, made);
          }
        };
        await run().catch(() => undefined);
        expect(swapped).toBe(true);
        // Off Linux the one create in the gap may leave an empty file there (the stated limit); never a byte.
        const landed = fs.readdirSync(outside).filter((name) => !OUTSIDE_NAMES.has(name));
        expect(landed.map((name) => fs.statSync(path.join(outside, name)).size).filter((size) => size > 0)).toEqual([]);
        if (!byRealPath) {
          expect(landed).toEqual([]);
        }
        expect(fs.readFileSync(path.join(outside, "auth-profiles.json"), "utf8")).toBe("outside secret");
      });

      it("still copies the tree, a link as a link, and refuses a file another name shares", async () => {
        fs.symlinkSync(outside, path.join(root, "tree", "state-link"));
        await run();
        expect(fs.readFileSync(path.join(other, "tree", "child", "inside.txt"), "utf8")).toBe("inside");
        expect(fs.readlinkSync(path.join(other, "tree", "state-link"))).toBe(outside);
        fs.rmSync(path.join(other, "tree"), { recursive: true });
        if (!fs.existsSync(path.join(root, "tree"))) {
          return; // the move took the source with it
        }
        fs.linkSync(path.join(outside, "auth-profiles.json"), path.join(root, "tree", "child", "hard.json"));
        await expect(run()).rejects.toThrow(COPY_SHARED_FILE);
        expect(fs.readdirSync(other)).toEqual([]);
      });
    });
  }

  describe(`a copy refused by a hard link, under ${label}`, () => {
    beforeEach(() => {
      pinnedFs.setPinByRealPath(byRealPath);
      fs.mkdirSync(path.join(root, "nest"));
      fs.renameSync(path.join(root, "tree"), path.join(root, "nest", "tree"));
      fs.linkSync(path.join(outside, "auth-profiles.json"), path.join(root, "nest", "tree", "child", "hard.json"));
    });

    it("names the file by its path in the source workspace", async () => {
      const refused = await copyWorkspacePath(refFor(root), "nest/tree", refFor(other), "").catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(CopyRefusedError);
      expect(refused).toMatchObject({ message: COPY_SHARED_FILE, entryPath: "nest/tree/child/hard.json" });
    });

    it("removes the destination folder it made, and keeps one that was there (instance.example.com, 2026-11-20)", async () => {
      await expect(copyWorkspacePath(refFor(root), "nest/tree", refFor(other), "t151-copy")).rejects.toThrow(
        COPY_SHARED_FILE,
      );
      expect(fs.readdirSync(other)).toEqual([]);
      fs.mkdirSync(path.join(other, "kept"));
      await expect(copyWorkspacePath(refFor(root), "nest/tree", refFor(other), "kept/new")).rejects.toThrow(
        COPY_SHARED_FILE,
      );
      expect(fs.readdirSync(other)).toEqual(["kept"]);
      expect(fs.readdirSync(path.join(other, "kept"))).toEqual([]);
    });
  });

  describe(`a copy into itself, under ${label}`, () => {
    beforeEach(() => {
      pinnedFs.setPinByRealPath(byRealPath);
    });

    it("is refused before anything is made", async () => {
      await expect(copyWorkspacePath(refFor(root), "tree", refFor(root), "tree/child")).rejects.toThrow(
        "invalid_destination",
      );
      expect(fs.readdirSync(path.join(root, "tree", "child"))).toEqual(["inside.txt"]);
    });
  });
}
