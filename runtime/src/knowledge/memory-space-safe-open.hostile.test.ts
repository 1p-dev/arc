import { execFileSync } from "node:child_process";
import type * as Fs from "node:fs";
import * as fs from "node:fs";
import type * as FsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __testing,
  descriptorWalkAvailable,
  readSafeExistingFile,
  readSafeExistingFileAsync,
} from "./memory-space-safe-open.js";

/**
 * Reading a file inside a Memory Space with its check and its read as one look
 * at the file system (#13). The hostile cases are `resolveSafeExistingPath`'s
 * own, read through both drivers and both walks: the descriptor walk (Linux)
 * and the checked-path fallback. The interleaved cases change the Space just
 * before a path is opened, through a pass-through wrapper on `open` and
 * `openSync`: a reader whose path turns into a directory or goes away gets the
 * answer a check at that moment would give, never an unclassified read error,
 * and on the descriptor walk a directory swapped for a link after it was
 * opened is not followed.
 */

const hooks = vi.hoisted(() => ({
  beforeOpen: undefined as ((named: string) => void) | undefined,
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
    hooks.beforeOpen?.(named(String(args[0]), realFs.readlinkSync));
    return await actual.open(...args);
  }) as typeof actual.open;
  return { ...actual, open };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>();
  const openSync = ((...args: Parameters<typeof actual.openSync>) => {
    hooks.beforeOpen?.(named(String(args[0]), actual.readlinkSync));
    return actual.openSync(...args);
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

afterEach(() => {
  hooks.beforeOpen = undefined;
  __testing.setDescriptorWalk(undefined);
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

function readSync(root: string, candidate: string): Outcome {
  try {
    return { text: readSafeExistingFile(root, candidate, UNSAFE, UNREADABLE) };
  } catch (error) {
    return outcomeOf(error);
  }
}

async function readAsync(root: string, candidate: string): Promise<Outcome> {
  try {
    return { text: await readSafeExistingFileAsync(root, candidate, UNSAFE, UNREADABLE) };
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

  it("reads through a Space root that is itself reached through a link", async () => {
    useWalk();
    const space = layout();
    const alias = path.join(tempDir("memory-safe-open-alias-"), "space");
    fs.symlinkSync(space.root, alias, "junction");

    expect(readSync(alias, path.join(alias, "READ.md"))).toEqual({ text: "read\n" });
    await expect(readAsync(alias, path.join(alias, "READ.md"))).resolves.toEqual({ text: "read\n" });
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
