import { execFileSync } from "node:child_process";
import type * as Fs from "node:fs";
import * as fs from "node:fs";
import type * as FsPromises from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canonicalMemorySpaceRoot } from "../memory-spaces/baseline.js";
import { MEMORY_SPACE_READ_MAX_BYTES } from "./memory-space-bounded-read.js";
import { __testing, descriptorWalkAvailable } from "./memory-space-descriptor-walk.js";
import { hasRootOrAncestorLink } from "./memory-space-safe-path.js";
import { readSafeExistingFile, readSafeExistingFileAsync } from "./memory-space-safe-read.js";

/**
 * Reading a file inside a Memory Space with its check and its read as one look
 * at the file system (#13). The hostile cases are `resolveSafeExistingPath`'s
 * own, read through both drivers and both walks: the descriptor walk (Linux)
 * and the checked-path fallback. The interleaved cases change the Space just
 * before a path is opened, through a pass-through wrapper on `open` and
 * `openSync`: a reader whose path turns into a directory or goes away gets the
 * answer a check at that moment would give, never an unclassified read error,
 * and on the descriptor walk a directory swapped for a link after it was
 * opened is not followed. A socket, which no open reads, is refused or passed
 * over as `lstat` would have it, a file over the read limit is refused from
 * its size, and on the fallback a read through a link swapped in for a moment
 * is never returned.
 */

const hooks = vi.hoisted(() => ({
  beforeOpen: undefined as ((named: string) => void) | undefined,
  afterOpen: undefined as ((named: string) => void) | undefined,
}));

/** `/proc/self/fd/<fd>/<rest>` as the path it names now; any other path as given. */
const named = vi.hoisted(() => (target: string, readlink: (fdPath: string) => string): string => {
  const match = /^\/proc\/self\/fd\/(\d+)(\/.*)?$/.exec(target);
  return match ? `${readlink(`/proc/self/fd/${match[1]}`)}${match[2] ?? ""}` : target;
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  const realFs = await vi.importActual<typeof Fs>("node:fs");
  const open = (async (...args: Parameters<typeof actual.open>) => {
    const target = named(String(args[0]), realFs.readlinkSync);
    hooks.beforeOpen?.(target);
    const handle = await actual.open(...args);
    hooks.afterOpen?.(target);
    return handle;
  }) as typeof actual.open;
  return { ...actual, open };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>();
  const openSync = ((...args: Parameters<typeof actual.openSync>) => {
    const target = named(String(args[0]), actual.readlinkSync);
    hooks.beforeOpen?.(target);
    const fd = actual.openSync(...args);
    hooks.afterOpen?.(target);
    return fd;
  }) as typeof actual.openSync;
  return { ...actual, openSync };
});

const UNSAFE = "test_unsafe";
const UNREADABLE = "test_unreadable";
const POSIX = process.platform !== "win32";
const UNPRIVILEGED = POSIX && process.getuid?.() !== 0;

const dirs: string[] = [];

function tempDir(prefix: string): string {
  // Real, so a descriptor path's target compares equal to the path it was opened by.
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  dirs.push(dir);
  return dir;
}

const servers: net.Server[] = [];

/**
 * A Unix socket at `target`, which an agent can make with any shell. It is
 * bound at a short path and renamed into place, since a socket's own path is
 * limited to about 100 bytes.
 */
async function socketAt(target: string): Promise<void> {
  const bound = path.join(tempDir("s"), "s");
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(bound, resolve);
  });
  servers.push(server);
  fs.renameSync(bound, target);
}

afterEach(async () => {
  hooks.beforeOpen = undefined;
  hooks.afterOpen = undefined;
  __testing.setDescriptorWalk(undefined);
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

type Layout = { root: string; outside: string };

function layout(): Layout {
  const root = tempDir("memory-safe-open-root-");
  const outside = tempDir("memory-safe-open-outside-");
  fs.mkdirSync(path.join(root, "memory", "inbox"), { recursive: true });
  fs.mkdirSync(path.join(root, "system"));
  fs.writeFileSync(path.join(root, "READ.md"), "read\n");
  fs.writeFileSync(path.join(root, "system", "settings.json"), "inside\n");
  fs.writeFileSync(path.join(outside, "secret.md"), "outside\n");
  fs.writeFileSync(path.join(outside, "settings.json"), "outside\n");
  return { root, outside };
}

type Outcome = { text: string | null } | { error: string; cause?: string };

function outcomeOf(error: unknown): Outcome {
  const cause = ((error as Error).cause as NodeJS.ErrnoException | undefined)?.code;
  return cause ? { error: (error as Error).message, cause } : { error: (error as Error).message };
}

function readSync(root: string, candidate: string, anchorRoot?: string): Outcome {
  try {
    return { text: readSafeExistingFile(root, candidate, UNSAFE, UNREADABLE, undefined, anchorRoot) };
  } catch (error) {
    return outcomeOf(error);
  }
}

async function readAsync(root: string, candidate: string, anchorRoot?: string): Promise<Outcome> {
  try {
    return { text: await readSafeExistingFileAsync(root, candidate, UNSAFE, UNREADABLE, undefined, anchorRoot) };
  } catch (error) {
    return outcomeOf(error);
  }
}

/** Both walks where the platform has the descriptor walk; the fallback alone elsewhere. */
const walks = [
  ...(descriptorWalkAvailable() ? [{ walk: "the descriptor walk", descriptor: true }] : []),
  { walk: "the checked-path fallback", descriptor: false },
];

const cases: Array<{
  name: string;
  candidate: (layout: Layout) => string;
  arrange?: (layout: Layout) => void;
  expected: Outcome;
  posixOnly?: boolean;
}> = [
  {
    name: "a regular file inside the Space is read",
    candidate: ({ root }) => path.join(root, "READ.md"),
    expected: { text: "read\n" },
  },
  {
    name: "a missing file is null, not a refusal",
    candidate: ({ root }) => path.join(root, "WRITE.md"),
    expected: { text: null },
  },
  {
    name: "../ out of the root is refused",
    candidate: ({ root }) => path.join(root, "..", `${path.basename(root)}-sibling`, "x.md"),
    expected: { error: UNSAFE },
  },
  {
    name: "a path that climbs back out through a subdirectory is refused",
    candidate: ({ root }) => `${root}/memory/../../outside.md`,
    expected: { error: UNSAFE },
  },
  {
    name: "an absolute path elsewhere is refused",
    candidate: ({ outside }) => path.join(outside, "secret.md"),
    expected: { error: UNSAFE },
  },
  {
    name: "a percent-encoded traversal is a literal name, never decoded",
    candidate: ({ root }) => path.join(root, "%2e%2e", "secret.md"),
    expected: { text: null },
  },
  {
    name: "a backslash traversal is a literal name on POSIX",
    candidate: ({ root }) => path.join(root, "..\\secret.md"),
    expected: POSIX ? { text: null } : { error: UNSAFE },
  },
  {
    name: "a final link to a file outside is refused",
    candidate: ({ root }) => path.join(root, "linked.md"),
    arrange: ({ root, outside }) =>
      fs.symlinkSync(path.join(outside, "secret.md"), path.join(root, "linked.md"), "file"),
    expected: { error: UNSAFE },
  },
  {
    name: "a final link to a file inside is refused too",
    candidate: ({ root }) => path.join(root, "alias.md"),
    arrange: ({ root }) => fs.symlinkSync(path.join(root, "READ.md"), path.join(root, "alias.md"), "file"),
    expected: { error: UNSAFE },
  },
  {
    name: "a broken link is refused, not treated as missing",
    candidate: ({ root }) => path.join(root, "broken.md"),
    arrange: ({ root }) => fs.symlinkSync(path.join(root, "gone.md"), path.join(root, "broken.md"), "file"),
    expected: { error: UNSAFE },
  },
  {
    name: "a linked directory on the way to the file is refused",
    candidate: ({ root }) => path.join(root, "hop", "secret.md"),
    arrange: ({ root, outside }) => fs.symlinkSync(outside, path.join(root, "hop"), "junction"),
    expected: { error: UNSAFE },
  },
  {
    name: "a directory where a file is expected is refused",
    candidate: ({ root }) => path.join(root, "memory"),
    expected: { error: UNSAFE },
  },
  {
    name: "a path below a file is missing, not unreadable",
    candidate: ({ root }) => path.join(root, "READ.md", "child.md"),
    expected: { text: null },
  },
  {
    name: "a FIFO is refused without waiting for a writer",
    candidate: ({ root }) => path.join(root, "fifo.md"),
    arrange: ({ root }) => execFileSync("mkfifo", [path.join(root, "fifo.md")]),
    expected: { error: UNSAFE },
    posixOnly: true,
  },
];

describe.each(walks)("reading a Memory Space file through $walk", ({ descriptor }) => {
  const useWalk = () => __testing.setDescriptorWalk(descriptor);

  it.each(cases.filter((entry) => POSIX || !entry.posixOnly))("$name", async ({ candidate, arrange, expected }) => {
    useWalk();
    const space = layout();
    arrange?.(space);
    const target = candidate(space);

    expect(readSync(space.root, target)).toEqual(expected);
    await expect(readAsync(space.root, target)).resolves.toEqual(expected);
  });

  it("reads through a Space root below a linked directory (a home-directory alias)", async () => {
    useWalk();
    const space = layout();
    const alias = path.join(tempDir("memory-safe-open-alias-"), "home");
    fs.symlinkSync(path.dirname(space.root), alias, "junction");
    const root = path.join(alias, path.basename(space.root));

    expect(readSync(root, path.join(root, "READ.md"))).toEqual({ text: "read\n" });
    await expect(readAsync(root, path.join(root, "READ.md"))).resolves.toEqual({ text: "read\n" });
  });

  it("refuses a Space root that is itself a link, so an agent's renamed root reads nothing it names", async () => {
    useWalk();
    const space = layout();
    const workspace = tempDir("memory-safe-open-workspace-");
    // The agent's own root, renamed aside and replaced by a link to a Space-shaped folder elsewhere.
    fs.mkdirSync(path.join(workspace, "memory.real"));
    const root = path.join(workspace, "memory");
    fs.symlinkSync(space.root, root, "junction");

    expect(readSync(root, path.join(root, "READ.md"))).toEqual({ error: UNSAFE });
    await expect(readAsync(root, path.join(root, "READ.md"))).resolves.toEqual({ error: UNSAFE });
    expect(readSync(root, path.join(root, "system", "settings.json"))).toEqual({ error: UNSAFE });
    await expect(readAsync(root, path.join(root, "system", "settings.json"))).resolves.toEqual({ error: UNSAFE });
    expect(() => canonicalMemorySpaceRoot(root)).toThrow("memory_space_root_link");
  });

  it("refuses an ancestor symlink between workspace root and a deeper Space root while allowing links above the workspace", async () => {
    useWalk();
    const externalParent = tempDir("memory-safe-open-ext-parent-");
    const externalSpace = path.join(externalParent, "team-space");
    fs.mkdirSync(path.join(externalSpace, "system"), { recursive: true });
    fs.writeFileSync(path.join(externalSpace, "READ.md"), "outside read\n");
    fs.writeFileSync(path.join(externalSpace, "system", "settings.json"), "outside\n");

    const workspace = tempDir("memory-safe-open-deeper-ws-");
    fs.symlinkSync(externalParent, path.join(workspace, "memories"), "junction");
    const deeperRoot = path.join(workspace, "memories", "team-space");

    expect(readSync(deeperRoot, path.join(deeperRoot, "READ.md"), workspace)).toEqual({ error: UNSAFE });
    await expect(readAsync(deeperRoot, path.join(deeperRoot, "READ.md"), workspace)).resolves.toEqual({
      error: UNSAFE,
    });
    expect(hasRootOrAncestorLink(deeperRoot, workspace)).toBe(true);
    expect(() => canonicalMemorySpaceRoot(deeperRoot, workspace)).toThrow("memory_space_root_link");

    // A symlink above the workspace root (e.g. a home alias) is still allowed when segments inside the workspace are real directories.
    const realWorkspace = tempDir("memory-safe-open-real-ws-");
    const realSpace = path.join(realWorkspace, "memories", "team-space");
    fs.mkdirSync(path.join(realSpace, "system"), { recursive: true });
    fs.writeFileSync(path.join(realSpace, "READ.md"), "inside read\n");
    const homeAlias = path.join(tempDir("memory-safe-open-home-alias-"), "home");
    fs.symlinkSync(path.dirname(realWorkspace), homeAlias, "junction");
    const aliasedWorkspace = path.join(homeAlias, path.basename(realWorkspace));
    const aliasedSpace = path.join(aliasedWorkspace, "memories", "team-space");

    expect(readSync(aliasedSpace, path.join(aliasedSpace, "READ.md"), aliasedWorkspace)).toEqual({
      text: "inside read\n",
    });
    await expect(readAsync(aliasedSpace, path.join(aliasedSpace, "READ.md"), aliasedWorkspace)).resolves.toEqual({
      text: "inside read\n",
    });
    expect(hasRootOrAncestorLink(aliasedSpace, aliasedWorkspace)).toBe(false);
    expect(canonicalMemorySpaceRoot(aliasedSpace, aliasedWorkspace)).toBe(fs.realpathSync.native(realSpace));
  });

  it.skipIf(!UNPRIVILEGED)(
    "a directory on the way that may not be searched is unreadable, with its cause",
    async () => {
      useWalk();
      const space = layout();
      const system = path.join(space.root, "system");
      fs.chmodSync(system, 0o000);
      try {
        const target = path.join(system, "settings.json");
        const expected = { error: UNREADABLE, cause: "EACCES" };
        expect(readSync(space.root, target)).toEqual(expected);
        await expect(readAsync(space.root, target)).resolves.toEqual(expected);
      } finally {
        fs.chmodSync(system, 0o755);
      }
    },
  );

  it.skipIf(!POSIX)("a socket where a file is expected is refused, never unreadable", async () => {
    useWalk();
    const space = layout();
    const target = path.join(space.root, "system", "settings.json");
    fs.rmSync(target);
    await socketAt(target);

    expect(readSync(space.root, target)).toEqual({ error: UNSAFE });
    await expect(readAsync(space.root, target)).resolves.toEqual({ error: UNSAFE });
  });

  it.skipIf(!POSIX)("a socket where a directory on the way should be is a path that is not there", async () => {
    useWalk();
    const space = layout();
    const system = path.join(space.root, "system");
    fs.rmSync(system, { recursive: true });
    await socketAt(system);
    const target = path.join(system, "settings.json");

    expect(readSync(space.root, target)).toEqual({ text: null });
    await expect(readAsync(space.root, target)).resolves.toEqual({ text: null });
  });

  it("a file over the read limit is refused from its size, a sparse one included", async () => {
    useWalk();
    const space = layout();
    const target = path.join(space.root, "system", "settings.json");
    // Sparse: the agent pays no disk for it, and nothing is read.
    fs.truncateSync(target, MEMORY_SPACE_READ_MAX_BYTES + 1);
    const expected = { error: UNREADABLE, cause: "EFBIG" };

    expect(readSync(space.root, target)).toEqual(expected);
    await expect(readAsync(space.root, target)).resolves.toEqual(expected);
  });

  it("a file at the read limit is read whole", async () => {
    useWalk();
    const space = layout();
    const target = path.join(space.root, "READ.md");
    fs.writeFileSync(target, "x".repeat(200_000));

    expect(readSafeExistingFile(space.root, target, UNSAFE, UNREADABLE, 200_000)).toHaveLength(200_000);
    await expect(readSafeExistingFileAsync(space.root, target, UNSAFE, UNREADABLE, 200_000)).resolves.toHaveLength(
      200_000,
    );
    expect(() => readSafeExistingFile(space.root, target, UNSAFE, UNREADABLE, 199_999)).toThrow(UNREADABLE);
  });

  describe("while the Space changes just before a path is opened", () => {
    /** Run `change` once, the first time `suffix` is about to be opened. */
    const onceBeforeOpening = (suffix: string, change: () => void) => {
      let done = false;
      hooks.beforeOpen = (target) => {
        if (!done && target.endsWith(suffix)) {
          done = true;
          change();
        }
      };
    };

    it.each(["sync", "async"] as const)(
      "a file turned into a directory is refused as unsafe, never unreadable (%s)",
      async (driver) => {
        useWalk();
        const space = layout();
        const target = path.join(space.root, "READ.md");
        onceBeforeOpening(`${path.sep}READ.md`, () => {
          fs.rmSync(target);
          fs.mkdirSync(target);
        });

        const outcome = driver === "sync" ? readSync(space.root, target) : await readAsync(space.root, target);

        expect(outcome).toEqual({ error: UNSAFE });
      },
    );

    it.each(["sync", "async"] as const)("a file removed is null (%s)", async (driver) => {
      useWalk();
      const space = layout();
      const target = path.join(space.root, "system", "settings.json");
      onceBeforeOpening("settings.json", () => fs.rmSync(target));

      const outcome = driver === "sync" ? readSync(space.root, target) : await readAsync(space.root, target);

      expect(outcome).toEqual({ text: null });
    });

    it.each(["sync", "async"] as const)("a directory on the way replaced by a file is null (%s)", async (driver) => {
      useWalk();
      const space = layout();
      const system = path.join(space.root, "system");
      onceBeforeOpening("settings.json", () => {
        fs.rmSync(system, { recursive: true });
        fs.writeFileSync(system, "now a file\n");
      });

      const outcome =
        driver === "sync"
          ? readSync(space.root, path.join(system, "settings.json"))
          : await readAsync(space.root, path.join(system, "settings.json"));

      expect(outcome).toEqual({ text: null });
    });
  });
});

describe.skipIf(!descriptorWalkAvailable())("the descriptor walk never follows a link swapped in", () => {
  it.each(["sync", "async"] as const)(
    "for a directory on the way after it was opened: the opened directory is read (%s)",
    async (driver) => {
      __testing.setDescriptorWalk(true);
      const space = layout();
      const system = path.join(space.root, "system");
      let swapped = false;
      hooks.beforeOpen = (target) => {
        if (!swapped && target.endsWith(`${path.sep}system${path.sep}settings.json`)) {
          swapped = true;
          fs.renameSync(system, path.join(space.root, "system-moved"));
          fs.symlinkSync(space.outside, system, "junction");
        }
      };
      const target = path.join(system, "settings.json");

      const outcome = driver === "sync" ? readSync(space.root, target) : await readAsync(space.root, target);

      // Followed, the outside settings.json would be read as the Space's own.
      expect(swapped).toBe(true);
      expect(outcome).toEqual({ text: "inside\n" });
    },
  );

  it.each(["sync", "async"] as const)(
    "for a directory on the way before it is opened: refused (%s)",
    async (driver) => {
      __testing.setDescriptorWalk(true);
      const space = layout();
      const system = path.join(space.root, "system");
      let swapped = false;
      hooks.beforeOpen = (target) => {
        if (!swapped && target === system) {
          swapped = true;
          fs.renameSync(system, path.join(space.root, "system-moved"));
          fs.symlinkSync(space.outside, system, "junction");
        }
      };
      const target = path.join(system, "settings.json");

      const outcome = driver === "sync" ? readSync(space.root, target) : await readAsync(space.root, target);

      expect(swapped).toBe(true);
      expect(outcome).toEqual({ error: UNSAFE });
    },
  );
});

describe.skipIf(!POSIX)("the checked-path fallback never returns a read through a link swapped in", () => {
  /** Swap system/ for a link to the outside directory just before settings.json is opened by path. */
  const swapSystemBeforeOpen = (space: Layout, swapBack: boolean) => {
    const system = path.join(space.root, "system");
    const moved = path.join(space.root, "system-moved");
    let swapped = false;
    hooks.beforeOpen = (target) => {
      if (!swapped && target === path.join(system, "settings.json")) {
        swapped = true;
        fs.renameSync(system, moved);
        fs.symlinkSync(space.outside, system, "junction");
      }
    };
    if (swapBack) {
      let restored = false;
      hooks.afterOpen = (target) => {
        if (swapped && !restored && target === path.join(system, "settings.json")) {
          restored = true;
          fs.rmSync(system);
          fs.renameSync(moved, system);
        }
      };
    }
    return () => swapped;
  };

  it.each(["sync", "async"] as const)(
    "while the link is still there, the read is refused as the check refuses it (%s)",
    async (driver) => {
      __testing.setDescriptorWalk(false);
      const space = layout();
      const swapped = swapSystemBeforeOpen(space, false);
      const target = path.join(space.root, "system", "settings.json");

      const outcome = driver === "sync" ? readSync(space.root, target) : await readAsync(space.root, target);

      // Before the recheck the outside settings.json was returned as the Space's own.
      expect(swapped()).toBe(true);
      expect(outcome).toEqual({ error: UNSAFE });
    },
  );

  it.each(["sync", "async"] as const)(
    "once the link is gone again, the file is read again from the Space (%s)",
    async (driver) => {
      __testing.setDescriptorWalk(false);
      const space = layout();
      const swapped = swapSystemBeforeOpen(space, true);
      const target = path.join(space.root, "system", "settings.json");

      const outcome = driver === "sync" ? readSync(space.root, target) : await readAsync(space.root, target);

      expect(swapped()).toBe(true);
      expect(outcome).toEqual({ text: "inside\n" });
    },
  );
});

describe.skipIf(process.platform !== "linux")("whether the descriptor walk is available", () => {
  it("is probed again after a failure that can pass, never kept as unavailable", () => {
    __testing.setDescriptorWalk(undefined);
    hooks.beforeOpen = (target) => {
      if (target === "/") {
        throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
      }
    };

    // This call reads by path; it used to keep that answer for the life of the process.
    expect(descriptorWalkAvailable()).toBe(false);
    hooks.beforeOpen = undefined;
    expect(descriptorWalkAvailable()).toBe(true);
  });
});
