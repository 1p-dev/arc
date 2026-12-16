import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COPY_SHARED_FILE, copyPinnedTree, CopyRefusedError } from "./pinned-copy.js";
import { pinContainedDirectorySync, type PinnedDirectory } from "./pinned-fs.js";

/**
 * The recursive copy out of, or into, an agent-writable folder (#151). These tests inject a link swap from inside the
 * filesystem call the copy is about to make, and check what reaches the destination and what reaches the folder
 * outside. The sites in `files.ts` are pinned in `files.recursive-copy.hostile.test.ts`.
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
    mkdir: wrap("mkdir", actual.mkdir),
    open: wrap("open", actual.open),
    readdir: wrap("readdir", actual.readdir),
  };
  return { ...actual, ...wrapped, default: { ...actual, ...wrapped } };
});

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
let source = "";
let destination = "";
let outside = "";

beforeEach(() => {
  enclosing = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-pinned-copy-")));
  source = path.join(enclosing, "source");
  destination = path.join(enclosing, "destination");
  outside = path.join(enclosing, "state");
  fs.mkdirSync(path.join(source, "tree", "child"), { recursive: true });
  fs.mkdirSync(destination);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(source, "tree", "child", "inside.txt"), "inside");
  fs.writeFileSync(path.join(source, "tree", "top.txt"), "inside");
  fs.writeFileSync(path.join(outside, "auth-profiles.json"), "outside secret");
});

afterEach(() => {
  hook.before = undefined;
  fs.rmSync(enclosing, { recursive: true, force: true });
});

const outsideNames = () => fs.readdirSync(outside).toSorted();
const byRealPath = (at: string): PinnedDirectory => ({
  real: at,
  self: at,
  entry: (name) => path.join(at, name),
  close: () => undefined,
});

/** Every file under `at`, relative, with its bytes, walked without following a link (`readdir`'s own walk follows). */
function contents(at: string, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of fs.readdirSync(at)) {
    const full = path.join(at, name);
    const stat = fs.lstatSync(full);
    if (stat.isDirectory()) {
      Object.assign(out, contents(full, `${prefix}${name}/`));
    } else if (stat.isFile()) {
      out[`${prefix}${name}`] = fs.readFileSync(full, "utf8");
    }
  }
  return out;
}

const walks = [
  ...(process.platform === "linux" ? [["the descriptor walk", "descriptor"] as const] : []),
  ["the walk by real paths", "real-path"] as const,
];

for (const [label, walk] of walks) {
  const pin = (at: string): PinnedDirectory =>
    walk === "descriptor" ? pinContainedDirectorySync(at, at) : byRealPath(at);
  async function copy(options: Parameters<typeof copyPinnedTree>[2] = {}, name = "tree"): Promise<void> {
    const from = pin(source);
    const into = pin(destination);
    try {
      await copyPinnedTree({ pin: from, name }, { pin: into, segments: [name] }, options);
    } finally {
      from.close();
      into.close();
    }
  }

  describe(`a recursive copy under ${label}`, () => {
    it("copies a tree, a link as a link with its target bytes, and drops the setuid bit", async () => {
      fs.symlinkSync("../top.txt", path.join(source, "tree", "child", "relative-link"));
      fs.symlinkSync(outside, path.join(source, "tree", "state-link"));
      fs.chmodSync(path.join(source, "tree", "top.txt"), 0o4755);
      await copy();
      expect(contents(path.join(destination, "tree"))).toEqual({ "child/inside.txt": "inside", "top.txt": "inside" });
      expect(fs.readlinkSync(path.join(destination, "tree", "child", "relative-link"))).toBe("../top.txt");
      expect(fs.readlinkSync(path.join(destination, "tree", "state-link"))).toBe(outside);
      expect(fs.statSync(path.join(destination, "tree", "top.txt")).mode & 0o7777).toBe(0o755);
      expect(outsideNames()).toEqual(["auth-profiles.json"]);
    });

    it("reads nothing from outside when a source folder is swapped for a link as it is listed", async () => {
      const child = path.join(source, "tree", "child");
      let swapped = false;
      hook.before = (op, at) => {
        if (!swapped && op === "readdir" && realOf(at) === child) {
          swapped = true;
          fs.renameSync(child, `${child}.orig`);
          fs.symlinkSync(outside, child);
        }
      };
      const copied = copy();
      if (walk === "descriptor") {
        // The walk holds the folder it opened, so it lists and copies that folder and never the link.
        await copied;
        expect(contents(path.join(destination, "tree"))).toEqual({ "child/inside.txt": "inside", "top.txt": "inside" });
      } else {
        await expect(copied).rejects.toThrow("workspace_directory_changed");
        expect(fs.existsSync(path.join(destination, "tree"))).toBe(false);
      }
      expect(swapped).toBe(true);
      expect(JSON.stringify(contents(destination))).not.toContain("outside secret");
    });

    it("refuses a source folder swapped for a link between its look and its open", async () => {
      const child = path.join(source, "tree", "child");
      let swapped = false;
      hook.before = (op, at) => {
        const real = realOf(at);
        const opening = walk === "descriptor" ? op === "open" : op === "lstat";
        if (!swapped && opening && real === child && fs.lstatSync(child).isDirectory()) {
          swapped = true;
          fs.renameSync(child, `${child}.orig`);
          fs.symlinkSync(outside, child);
        }
      };
      // The real-path walk looks at the child once to list it and again to open it: the swap lands on the second look.
      let looks = 0;
      if (walk === "real-path") {
        const swap = hook.before;
        hook.before = (op, at) => {
          if (op === "lstat" && at === child && ++looks === 1) {
            return;
          }
          swap(op, at);
        };
      }
      await expect(copy()).rejects.toThrow(/workspace_directory_changed/);
      expect(swapped).toBe(true);
      expect(JSON.stringify(contents(destination))).not.toContain("outside secret");
      expect(fs.existsSync(path.join(destination, "tree"))).toBe(false);
    });

    it("writes nothing outside when a folder it made is swapped for a link before a file goes in", async () => {
      const made = path.join(destination, "tree", "child");
      let swapped = false;
      hook.before = (op, at) => {
        if (!swapped && op === "open" && realOf(at) === path.join(made, "inside.txt")) {
          swapped = true;
          fs.renameSync(made, `${made}.orig`);
          fs.symlinkSync(outside, made);
        }
      };
      const copied = copy();
      if (walk === "descriptor") {
        // The file goes into the folder the copy made and holds, wherever it has been moved.
        await copied;
        expect(fs.readFileSync(path.join(`${made}.orig`, "inside.txt"), "utf8")).toBe("inside");
        expect(outsideNames()).toEqual(["auth-profiles.json"]);
      } else {
        // The stated limit off Linux: the one call in the gap (the create) follows the swap, and the re-check after it
        // refuses before a byte is written, so at most an empty file lands there.
        await expect(copied).rejects.toThrow("workspace_directory_changed");
        expect(fs.readFileSync(path.join(outside, "auth-profiles.json"), "utf8")).toBe("outside secret");
        for (const name of outsideNames().filter((entry) => entry !== "auth-profiles.json")) {
          expect(fs.statSync(path.join(outside, name)).size).toBe(0);
        }
      }
      expect(swapped).toBe(true);
    });

    it("copies a file that grows while it is copied only up to the size it had when opened", async () => {
      const grown = path.join(source, "tree", "top.txt");
      let appended = false;
      hook.before = (op, at) => {
        // The copy opens the source and reads its size before it creates the copy: the file grows then.
        if (!appended && op === "open" && realOf(at) === path.join(destination, "tree", "top.txt")) {
          appended = true;
          fs.appendFileSync(grown, "x".repeat(200_000));
        }
      };
      await copy();
      expect(appended).toBe(true);
      expect(fs.readFileSync(path.join(destination, "tree", "top.txt"), "utf8")).toBe("inside");
    });

    it("refuses a file another name shares by its path, and leaves nothing of the copy behind", async () => {
      fs.linkSync(path.join(outside, "auth-profiles.json"), path.join(source, "tree", "child", "hard.json"));
      const refused = await copy({ refuseSharedFiles: true }).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(CopyRefusedError);
      expect(refused).toMatchObject({ message: COPY_SHARED_FILE, entryPath: "tree/child/hard.json" });
      expect(fs.readdirSync(destination)).toEqual([]);
    });

    describe("a failed copy's folders on the way", () => {
      async function copyTo(segments: string[]): Promise<unknown> {
        const from = pin(source);
        const into = pin(destination);
        try {
          await copyPinnedTree({ pin: from, name: "tree" }, { pin: into, segments }, { refuseSharedFiles: true });
          return undefined;
        } catch (error) {
          return error;
        } finally {
          from.close();
          into.close();
        }
      }
      beforeEach(() => {
        fs.linkSync(path.join(outside, "auth-profiles.json"), path.join(source, "tree", "child", "hard.json"));
      });

      it("are removed when the copy made them (the instance.example.com case: a new destination folder left empty)", async () => {
        expect(await copyTo(["t151-copy", "deeper", "tree"])).toBeInstanceOf(CopyRefusedError);
        expect(fs.readdirSync(destination)).toEqual([]);
      });

      it("stay when they were there before the copy", async () => {
        fs.mkdirSync(path.join(destination, "kept"));
        expect(await copyTo(["kept", "made", "tree"])).toBeInstanceOf(CopyRefusedError);
        expect(fs.readdirSync(destination)).toEqual(["kept"]);
        expect(fs.readdirSync(path.join(destination, "kept"))).toEqual([]);
      });

      it("stay when something else put a name in one while the copy ran", async () => {
        let added = false;
        hook.before = (op, at) => {
          // The walk looks at the shared file and refuses it there, after it has made `made` and `made/tree`.
          if (!added && op === "lstat" && realOf(at) === path.join(source, "tree", "child", "hard.json")) {
            added = true;
            fs.writeFileSync(path.join(destination, "made", "other.txt"), "another copy's file");
          }
        };
        expect(await copyTo(["made", "tree"])).toBeInstanceOf(CopyRefusedError);
        expect(added).toBe(true);
        expect(fs.readdirSync(path.join(destination, "made"))).toEqual(["other.txt"]);
      });

      it("stay when an agent swaps its own folder in under a name the copy made", async () => {
        let swapped = false;
        hook.before = (op, at) => {
          if (!swapped && op === "lstat" && realOf(at) === path.join(source, "tree", "child", "hard.json")) {
            swapped = true;
            fs.renameSync(path.join(destination, "made"), path.join(destination, "made.orig"));
            fs.mkdirSync(path.join(destination, "made"));
          }
        };
        expect(await copyTo(["made", "tree"])).toBeInstanceOf(CopyRefusedError);
        expect(swapped).toBe(true);
        // The folder now under the name is not the one the copy made, so the cleanup leaves it.
        expect(fs.lstatSync(path.join(destination, "made")).isDirectory()).toBe(true);
      });
    });

    it("refuses to copy into itself when it meets a folder it made", async () => {
      // The destination is the source's own child: the callers refuse that up front, and the walk refuses it too.
      const from = pin(source);
      const into = pin(path.join(source, "tree"));
      try {
        await expect(copyPinnedTree({ pin: from, name: "tree" }, { pin: into, segments: ["copy"] })).rejects.toThrow(
          "invalid_destination",
        );
      } finally {
        from.close();
        into.close();
      }
      expect(fs.existsSync(path.join(source, "tree", "copy"))).toBe(false);
    });

    it("leaves out what the filter refuses, refuses a link where a folder must be, and makes folders on the way", async () => {
      await copy({ filter: (relative) => relative !== "child" });
      expect(contents(path.join(destination, "tree"))).toEqual({ "top.txt": "inside" });
      fs.symlinkSync(path.join(source, "tree"), path.join(source, "tree-link"));
      await expect(copy({ folderOnly: true }, "tree-link")).rejects.toThrow("invalid_workspace_path");
      const from = pin(source);
      const into = pin(destination);
      try {
        await copyPinnedTree({ pin: from, name: "tree" }, { pin: into, segments: ["a", "b", "tree"] });
      } finally {
        from.close();
        into.close();
      }
      expect(contents(path.join(destination, "a", "b", "tree"))).toEqual({
        "child/inside.txt": "inside",
        "top.txt": "inside",
      });
    });

    it.skipIf(process.platform !== "linux")("copies a name that is not valid UTF-8 byte for byte", async () => {
      const name = Buffer.concat([Buffer.from(path.join(source, "tree", "bad-")), Buffer.from([0xff, 0xfe])]);
      fs.writeFileSync(name, "odd name");
      await copy();
      const copied = Buffer.concat([Buffer.from(path.join(destination, "tree", "bad-")), Buffer.from([0xff, 0xfe])]);
      expect(fs.readFileSync(copied, "utf8")).toBe("odd name");
    });
  });
}
