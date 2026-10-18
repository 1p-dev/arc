import * as fs from "node:fs";
import type * as FsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { memorySystemPendingWork, pendingWorkSnapshot } from "./memory-space-pending-work.js";
import type { MemorySystemRow } from "./memory-systems.js";

/**
 * The pending-work walk while something else changes the Memory Space, and
 * when its caller gives up on it.
 *
 * The walk reads through fs/promises and takes seconds on a large inbox, so a
 * UI delete, an RPC, another process or the Space's own agent can move a file
 * between the listing and its check. Gone is not pending, and not a fault,
 * whether the path was removed (`ENOENT`) or a directory on the way to it is
 * now a file (`ENOTDIR`): the `*_unreadable` codes it used to throw are
 * unclassified and trip the global Engram fail-safe. A link swapped in is
 * still refused, for a zone directory as for an inbox entry, and a permission
 * error still fails closed. And a walk its deadline gave up on stops between
 * entries instead of reading on under the next scan.
 *
 * Each case changes the Space at an exact point of the real walk, through a
 * pass-through wrapper on `node:fs/promises`.
 */

const hooks = vi.hoisted(() => ({
  beforeReaddir: undefined as ((dir: string) => void) | undefined,
  afterReaddir: undefined as ((dir: string) => void) | undefined,
  beforeLstat: undefined as ((target: string) => void) | undefined,
  lstatted: [] as string[],
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  // Both are overloaded; the wrappers pass every argument through unchanged.
  const readdir = (async (...args: Parameters<typeof actual.readdir>) => {
    hooks.beforeReaddir?.(String(args[0]));
    const listing = await actual.readdir(...args);
    hooks.afterReaddir?.(String(args[0]));
    return listing;
  }) as typeof actual.readdir;
  const lstat = (async (...args: Parameters<typeof actual.lstat>) => {
    hooks.lstatted.push(String(args[0]));
    hooks.beforeLstat?.(String(args[0]));
    return await actual.lstat(...args);
  }) as typeof actual.lstat;
  return { ...actual, readdir, lstat };
});

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** A Memory Space with its contracts, an inbox and an organize-once `user` zone. */
function space(): { root: string; inbox: string; zone: string } {
  const root = tempDir("memory-pending-interleaved-");
  fs.mkdirSync(path.join(root, "system"), { recursive: true });
  fs.writeFileSync(path.join(root, "README.md"), "# Space\n");
  fs.writeFileSync(path.join(root, "READ.md"), "# Read routes\n");
  fs.writeFileSync(path.join(root, "WRITE.md"), "# Write routes\n");
  fs.writeFileSync(
    path.join(root, "system", "settings.json"),
    JSON.stringify({ zones: [{ path: "user", policy: "organize-once" }] }),
  );
  const inbox = path.join(root, "memory", "inbox");
  const zone = path.join(root, "memory", "user");
  fs.mkdirSync(inbox, { recursive: true });
  fs.mkdirSync(zone, { recursive: true });
  return { root, inbox, zone };
}

function rowFor(root: string): MemorySystemRow {
  // The walk reads only these two fields of the registry row.
  return { system_root: root, is_legacy_engram: false } as MemorySystemRow;
}

afterEach(() => {
  hooks.beforeReaddir = undefined;
  hooks.afterReaddir = undefined;
  hooks.beforeLstat = undefined;
  hooks.lstatted.length = 0;
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("the pending-work walk while the Space changes under it", () => {
  it("skips an inbox entry deleted after the listing and counts the rest", async () => {
    const { root, inbox } = space();
    fs.writeFileSync(path.join(inbox, "kept.md"), "kept\n");
    fs.writeFileSync(path.join(inbox, "deleted.md"), "deleted\n");
    hooks.afterReaddir = (dir) => {
      if (dir === fs.realpathSync(inbox)) {
        fs.rmSync(path.join(inbox, "deleted.md"));
      }
    };

    const pending = await memorySystemPendingWork(rowFor(root));

    expect(pending.inboxEntries).toEqual([{ name: "kept.md", sizeBytes: 5 }]);
    expect(pendingWorkSnapshot(pending)).toEqual(["inbox:kept.md"]);
  });

  it("skips an inbox entry deleted between its path check and its final metadata read", async () => {
    const { root, inbox } = space();
    const target = path.join(inbox, "late.md");
    fs.writeFileSync(target, "late\n");
    let checks = 0;
    hooks.beforeLstat = (candidate) => {
      // The path check lstats it once; the second lstat is the final metadata read.
      if (candidate.endsWith(`${path.sep}late.md`) && ++checks === 2) {
        fs.rmSync(target);
      }
    };

    const pending = await memorySystemPendingWork(rowFor(root));

    expect(checks).toBe(2);
    expect(pending.inboxEntries).toEqual([]);
    expect(pending.hasWork).toBe(false);
  });

  it("skips a zone directory moved away after its parent was listed", async () => {
    const { root, zone } = space();
    fs.mkdirSync(path.join(zone, "moving"));
    fs.writeFileSync(path.join(zone, "moving", "inside.md"), "inside\n");
    fs.writeFileSync(path.join(zone, "fresh.md"), "fresh\n");
    hooks.afterReaddir = (dir) => {
      if (dir === fs.realpathSync(zone)) {
        fs.renameSync(path.join(zone, "moving"), path.join(root, "moved-away"));
      }
    };

    const pending = await memorySystemPendingWork(rowFor(root));

    expect(pending.organizeOnce).toEqual([{ zone: "user", newFiles: ["user/fresh.md"] }]);
  });

  it("still refuses an inbox entry swapped for a link after the listing", async () => {
    const { root, inbox } = space();
    const outside = tempDir("memory-pending-interleaved-outside-");
    fs.writeFileSync(path.join(outside, "secret.md"), "outside\n");
    fs.writeFileSync(path.join(inbox, "swapped.md"), "inside\n");
    hooks.afterReaddir = (dir) => {
      if (dir === fs.realpathSync(inbox)) {
        fs.rmSync(path.join(inbox, "swapped.md"));
        fs.symlinkSync(path.join(outside, "secret.md"), path.join(inbox, "swapped.md"), "file");
      }
    };

    await expect(memorySystemPendingWork(rowFor(root))).rejects.toThrow("engram_pending_inbox_entry_unsafe:swapped.md");
  });

  it("refuses a zone directory swapped for a link out of the Space after its parent was listed", async () => {
    const { root, zone } = space();
    const outside = tempDir("memory-pending-interleaved-outside-");
    fs.writeFileSync(path.join(outside, "secret-name.md"), "outside\n");
    fs.mkdirSync(path.join(zone, "sub"));
    fs.writeFileSync(path.join(zone, "sub", "inside.md"), "inside\n");
    hooks.afterReaddir = (dir) => {
      if (dir === fs.realpathSync(zone)) {
        fs.rmSync(path.join(zone, "sub"), { recursive: true });
        fs.symlinkSync(outside, path.join(zone, "sub"), "dir");
      }
    };

    // Followed, the outside file's name would be reported as pending in the zone.
    await expect(memorySystemPendingWork(rowFor(root))).rejects.toThrow("engram_pending_zone_entry_unsafe:user/sub");
  });

  it("skips a zone directory replaced by a file after its parent was listed", async () => {
    const { root, zone } = space();
    fs.mkdirSync(path.join(zone, "sub"));
    fs.writeFileSync(path.join(zone, "sub", "inside.md"), "inside\n");
    fs.writeFileSync(path.join(zone, "fresh.md"), "fresh\n");
    hooks.afterReaddir = (dir) => {
      if (dir === fs.realpathSync(zone)) {
        fs.rmSync(path.join(zone, "sub"), { recursive: true });
        fs.writeFileSync(path.join(zone, "sub"), "now a file\n");
      }
    };

    const pending = await memorySystemPendingWork(rowFor(root));

    expect(pending.organizeOnce).toEqual([{ zone: "user", newFiles: ["user/fresh.md"] }]);
  });

  it("skips a zone directory replaced by a file between its recheck and its read", async () => {
    const { root, zone } = space();
    fs.mkdirSync(path.join(zone, "sub"));
    fs.writeFileSync(path.join(zone, "sub", "inside.md"), "inside\n");
    fs.writeFileSync(path.join(zone, "fresh.md"), "fresh\n");
    const sub = path.join(fs.realpathSync(zone), "sub");
    let swapped = false;
    hooks.beforeReaddir = (dir) => {
      if (dir === sub && !swapped) {
        swapped = true;
        fs.rmSync(sub, { recursive: true });
        fs.writeFileSync(sub, "now a file\n");
      }
    };

    const pending = await memorySystemPendingWork(rowFor(root));

    expect(swapped).toBe(true);
    expect(pending.organizeOnce).toEqual([{ zone: "user", newFiles: ["user/fresh.md"] }]);
  });

  it("skips the inbox's entries when the inbox is replaced by a file after its listing", async () => {
    const { root, inbox } = space();
    fs.writeFileSync(path.join(inbox, "a.md"), "a\n");
    hooks.afterReaddir = (dir) => {
      if (dir === fs.realpathSync(inbox)) {
        fs.rmSync(inbox, { recursive: true });
        fs.writeFileSync(inbox, "now a file\n");
      }
    };

    const pending = await memorySystemPendingWork(rowFor(root));

    expect(pending.inboxEntries).toEqual([]);
    expect(pending.hasWork).toBe(false);
  });

  it("skips the inbox when it is replaced by a file between its check and its read", async () => {
    const { root, inbox } = space();
    fs.writeFileSync(path.join(inbox, "a.md"), "a\n");
    const physicalInbox = fs.realpathSync(inbox);
    hooks.beforeReaddir = (dir) => {
      if (dir === physicalInbox && fs.statSync(physicalInbox).isDirectory()) {
        fs.rmSync(physicalInbox, { recursive: true });
        fs.writeFileSync(physicalInbox, "now a file\n");
      }
    };

    const pending = await memorySystemPendingWork(rowFor(root));

    expect(pending.inboxEntries).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "still fails closed on an inbox it may not read",
    async () => {
      const { root, inbox } = space();
      fs.writeFileSync(path.join(inbox, "a.md"), "a\n");
      fs.chmodSync(inbox, 0o000);
      try {
        await expect(memorySystemPendingWork(rowFor(root))).rejects.toThrow("engram_pending_inbox_unreadable");
      } finally {
        fs.chmodSync(inbox, 0o755);
      }
    },
  );
});

describe("a pending-work walk its caller gave up on", () => {
  it("stops before the next inbox entry once its signal aborts", async () => {
    const { root, inbox } = space();
    for (const name of ["a.md", "b.md", "c.md", "d.md", "e.md"]) {
      fs.writeFileSync(path.join(inbox, name), `${name}\n`);
    }
    const deadline = new AbortController();
    const reason = new Error("Engram pending-work scan for test timed out");
    const entries = () => hooks.lstatted.filter((candidate) => path.dirname(candidate) === inbox);
    hooks.beforeLstat = (candidate) => {
      if (path.dirname(candidate) === inbox) {
        deadline.abort(reason);
      }
    };

    await expect(memorySystemPendingWork(rowFor(root), [], { signal: deadline.signal })).rejects.toBe(reason);

    // The entry being checked when the deadline passed finishes; no other entry is read.
    expect(new Set(entries()).size).toBe(1);
  });

  it("stops before the next zone entry once its signal aborts", async () => {
    const { root, zone } = space();
    for (const name of ["one", "two", "three"]) {
      fs.mkdirSync(path.join(zone, name));
      fs.writeFileSync(path.join(zone, name, "note.md"), "note\n");
    }
    const deadline = new AbortController();
    const reason = new Error("deadline");
    const listed: string[] = [];
    hooks.afterReaddir = (dir) => {
      listed.push(dir);
      if (dir === fs.realpathSync(zone)) {
        deadline.abort(reason);
      }
    };

    await expect(memorySystemPendingWork(rowFor(root), [], { signal: deadline.signal })).rejects.toBe(reason);

    expect(listed.filter((dir) => dir.startsWith(`${fs.realpathSync(zone)}${path.sep}`))).toEqual([]);
  });
});
