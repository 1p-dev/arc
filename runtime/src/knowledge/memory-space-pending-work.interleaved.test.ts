import * as fs from "node:fs";
import type * as FsPromises from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __testing as safeOpenTesting, descriptorWalkAvailable } from "./memory-space-descriptor-walk.js";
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
 * error still fails closed. A socket, which no open can read, is what `lstat`
 * would make of it: refused where the inbox or a zone should be, and passed
 * over where a listed directory was. And a walk its deadline gave up on stops
 * between entries instead of reading on under the next scan.
 *
 * Each case changes the Space at an exact point of the real walk, through a
 * pass-through wrapper on `node:fs/promises`, and runs on both walks: through
 * open descriptors (Linux) and by path. A descriptor path a hook sees is given
 * as the path it names, so one hook fits both. On the descriptor walk a link
 * swapped in at any moment is never followed, because each directory is listed
 * through the descriptor it was opened as; by path, what is reported is
 * checked again from the Space root.
 */

const hooks = vi.hoisted(() => ({
  beforeReaddir: undefined as ((dir: string) => void) | undefined,
  afterReaddir: undefined as ((dir: string) => void) | undefined,
  beforeLstat: undefined as ((target: string) => void) | undefined,
  lstatted: [] as string[],
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  const { readlinkSync } = await vi.importActual<typeof fs>("node:fs");
  /** `/proc/self/fd/<fd>/<rest>` as the path it names now; any other path as given. */
  const named = (target: string): string => {
    const match = /^\/proc\/self\/fd\/(\d+)(\/.*)?$/.exec(target);
    return match ? `${readlinkSync(`/proc/self/fd/${match[1]}`)}${match[2] ?? ""}` : target;
  };
  // The walk reads a directory a batch at a time. This one reads the listing
  // whole first, as one batch would, so a hook can change the Space after the
  // listing named its entries and before the walk handles any of them.
  const opendir = (async (...args: Parameters<typeof actual.opendir>) => {
    const dir = named(String(args[0]));
    hooks.beforeReaddir?.(dir);
    const real = await actual.opendir(...args);
    // fs.Dir#read is overloaded (its callback form returns void), so the entry
    // type is named rather than taken from ReturnType.
    const listed: fs.Dirent[] = [];
    try {
      for (let entry = await real.read(); entry !== null; entry = await real.read()) {
        listed.push(entry);
      }
    } finally {
      await real.close();
    }
    hooks.afterReaddir?.(dir);
    return {
      read: async () => listed.shift() ?? null,
      close: async () => {},
    } as unknown as Awaited<ReturnType<typeof actual.opendir>>;
  }) as typeof actual.opendir;
  // Overloaded; the wrapper passes every argument through unchanged.
  const lstat = (async (...args: Parameters<typeof actual.lstat>) => {
    const target = named(String(args[0]));
    hooks.lstatted.push(target);
    hooks.beforeLstat?.(target);
    return await actual.lstat(...args);
  }) as typeof actual.lstat;
  return { ...actual, opendir, lstat };
});

const dirs: string[] = [];

function tempDir(prefix: string): string {
  // Real, so a descriptor path's target compares equal to the path it was opened by.
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  dirs.push(dir);
  return dir;
}

/** A Memory Space with its contracts, an inbox and an organize-once `user` zone. */
function layout(): { root: string; inbox: string; zone: string } {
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

const servers: net.Server[] = [];

/**
 * A Unix socket, which an agent can make with any shell, bound at a short path
 * (a socket's own path is limited to about 100 bytes) for the caller to rename
 * into place.
 */
async function boundSocket(): Promise<string> {
  const bound = path.join(tempDir("s"), "s");
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(bound, resolve);
  });
  servers.push(server);
  return bound;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  hooks.beforeReaddir = undefined;
  hooks.afterReaddir = undefined;
  hooks.beforeLstat = undefined;
  hooks.lstatted.length = 0;
  safeOpenTesting.setDescriptorWalk(undefined);
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Both walks where the platform has the descriptor walk; the path walk alone elsewhere. */
const walks = [
  ...(descriptorWalkAvailable() ? [{ walk: "through open descriptors", descriptor: true }] : []),
  { walk: "by path", descriptor: false },
];

describe.each(walks)("the pending-work walk $walk while the Space changes under it", ({ descriptor }) => {
  /** A Memory Space walked the way this block runs. */
  const space = () => {
    safeOpenTesting.setDescriptorWalk(descriptor);
    return layout();
  };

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

  it("skips an inbox entry deleted just before its final metadata read", async () => {
    const { root, inbox } = space();
    const target = path.join(inbox, "late.md");
    fs.writeFileSync(target, "late\n");
    // By path, the path check lstats it first; through the inbox's descriptor
    // the final metadata read is the only one.
    const finalRead = descriptor ? 1 : 2;
    let checks = 0;
    hooks.beforeLstat = (candidate) => {
      if (candidate.endsWith(`${path.sep}late.md`) && ++checks === finalRead) {
        fs.rmSync(target);
      }
    };

    const pending = await memorySystemPendingWork(rowFor(root));

    expect(checks).toBe(finalRead);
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

  it.skipIf(process.platform === "win32")(
    "skips a zone directory replaced by a socket after its parent was listed, never unreadable",
    async () => {
      const { root, zone } = space();
      fs.mkdirSync(path.join(zone, "sub"));
      fs.writeFileSync(path.join(zone, "sub", "inside.md"), "inside\n");
      fs.writeFileSync(path.join(zone, "fresh.md"), "fresh\n");
      const socket = await boundSocket();
      hooks.afterReaddir = (dir) => {
        if (dir === fs.realpathSync(zone)) {
          fs.rmSync(path.join(zone, "sub"), { recursive: true });
          fs.renameSync(socket, path.join(zone, "sub"));
        }
      };

      // Opened as it was listed, a directory, the socket gave ENXIO, an unclassified unreadable code.
      const pending = await memorySystemPendingWork(rowFor(root));

      expect(pending.organizeOnce).toEqual([{ zone: "user", newFiles: ["user/fresh.md"] }]);
    },
  );

  it.skipIf(process.platform === "win32").each([
    ["the zone", "user", "engram_pending_zone_unsafe:user"],
    ["the inbox", "inbox", "engram_pending_inbox_unsafe"],
  ])("refuses a socket where %s should be as unsafe, never unreadable", async (_label, name, code) => {
    const { root } = space();
    const target = path.join(root, "memory", name);
    fs.rmSync(target, { recursive: true });
    fs.renameSync(await boundSocket(), target);

    await expect(memorySystemPendingWork(rowFor(root))).rejects.toThrow(new Error(code));
  });

  it("skips a zone directory replaced by a file just before it is listed", async () => {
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

describe.each(walks)("a pending-work walk $walk its caller gave up on", ({ descriptor }) => {
  const space = () => {
    safeOpenTesting.setDescriptorWalk(descriptor);
    return layout();
  };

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

describe.skipIf(!descriptorWalkAvailable())("the pending-work walk through open descriptors", () => {
  const space = () => {
    safeOpenTesting.setDescriptorWalk(true);
    return layout();
  };

  it("lists a zone directory it opened, not a link swapped in for it just before its listing", async () => {
    const { root, zone } = space();
    const outside = tempDir("memory-pending-interleaved-outside-");
    fs.writeFileSync(path.join(outside, "secret-name.md"), "outside\n");
    fs.mkdirSync(path.join(zone, "sub"));
    fs.writeFileSync(path.join(zone, "sub", "inside.md"), "inside\n");
    fs.writeFileSync(path.join(zone, "fresh.md"), "fresh\n");
    const sub = path.join(zone, "sub");
    let swapped = false;
    hooks.beforeReaddir = (dir) => {
      if (dir === sub && !swapped) {
        swapped = true;
        fs.renameSync(sub, path.join(root, "sub-moved"));
        fs.symlinkSync(outside, sub, "dir");
      }
    };

    const pending = await memorySystemPendingWork(rowFor(root));

    // Read by path, this listing is the outside directory's (#13).
    expect(swapped).toBe(true);
    expect(pending.organizeOnce.flatMap((entry) => entry.newFiles).toSorted()).toEqual([
      "user/fresh.md",
      "user/sub/inside.md",
    ]);
  });

  it("lists the zone it opened when the zone itself is swapped for a link, and then refuses the link", async () => {
    const { root, zone } = space();
    const outside = tempDir("memory-pending-interleaved-outside-");
    fs.writeFileSync(path.join(outside, "secret-name.md"), "outside\n");
    fs.writeFileSync(path.join(zone, "fresh.md"), "fresh\n");
    let swapped = false;
    hooks.afterReaddir = (dir) => {
      if (dir === zone && !swapped) {
        swapped = true;
        fs.renameSync(zone, path.join(root, "memory", "user-moved"));
        fs.symlinkSync(outside, zone, "dir");
      }
    };

    // The listing named only fresh.md; the manifest read after it meets the link.
    await expect(memorySystemPendingWork(rowFor(root))).rejects.toThrow("engram_pending_manifest_unsafe:user");
    expect(swapped).toBe(true);
  });

  it("lists an inbox it opened, not a link swapped in for it just before its listing", async () => {
    const { root, inbox } = space();
    const outside = tempDir("memory-pending-interleaved-outside-");
    fs.writeFileSync(path.join(outside, "secret.md"), "outside\n");
    fs.writeFileSync(path.join(inbox, "a.md"), "a\n");
    let swapped = false;
    hooks.beforeReaddir = (dir) => {
      if (dir === inbox && !swapped) {
        swapped = true;
        fs.renameSync(inbox, path.join(root, "memory", "inbox-moved"));
        fs.symlinkSync(outside, inbox, "dir");
      }
    };

    const pending = await memorySystemPendingWork(rowFor(root));

    expect(swapped).toBe(true);
    expect(pending.inboxEntries).toEqual([{ name: "a.md", sizeBytes: 2 }]);
  });
});

describe("the pending-work walk by path, where there is no descriptor walk", () => {
  it("refuses a file a zone directory's listing named once a link was swapped in for that directory", async () => {
    safeOpenTesting.setDescriptorWalk(false);
    const { root, zone } = layout();
    const outside = tempDir("memory-pending-interleaved-outside-");
    fs.writeFileSync(path.join(outside, "secret-name.md"), "outside\n");
    fs.mkdirSync(path.join(zone, "sub"));
    fs.writeFileSync(path.join(zone, "sub", "inside.md"), "inside\n");
    const sub = path.join(zone, "sub");
    let swapped = false;
    hooks.beforeReaddir = (dir) => {
      if (dir === sub && !swapped) {
        swapped = true;
        fs.rmSync(sub, { recursive: true });
        fs.symlinkSync(outside, sub, "dir");
      }
    };

    // The listing went through the link; the name is checked again from the
    // Space root before it is reported, and the link on its way is refused.
    await expect(memorySystemPendingWork(rowFor(root))).rejects.toThrow(
      "engram_pending_zone_entry_unsafe:user/sub/secret-name.md",
    );
  });
});
