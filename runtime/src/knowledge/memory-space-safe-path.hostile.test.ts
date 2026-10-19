import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveSafeExistingPath, resolveSafeExistingPathAsync, type SafePathKind } from "./memory-space-safe-path.js";

const UNSAFE = "test_unsafe";
const UNREADABLE = "test_unreadable";

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

type Layout = { root: string; outside: string };

function layout(): Layout {
  const root = tempDir("memory-safe-path-root-");
  const outside = tempDir("memory-safe-path-outside-");
  fs.mkdirSync(path.join(root, "memory", "inbox"), { recursive: true });
  fs.writeFileSync(path.join(root, "READ.md"), "read\n");
  fs.writeFileSync(path.join(outside, "secret.md"), "outside\n");
  return { root, outside };
}

type Outcome = { path: string | null } | { error: string };

function runSync(root: string, candidate: string, kind: SafePathKind): Outcome {
  try {
    return { path: resolveSafeExistingPath(root, candidate, kind, UNSAFE, UNREADABLE) };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

async function runAsync(root: string, candidate: string, kind: SafePathKind): Promise<Outcome> {
  try {
    return { path: await resolveSafeExistingPathAsync(root, candidate, kind, UNSAFE, UNREADABLE) };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

const cases: Array<{
  name: string;
  candidate: (layout: Layout) => string;
  kind: SafePathKind;
  arrange?: (layout: Layout) => void;
  expected: (layout: Layout) => Outcome;
}> = [
  {
    name: "a regular file inside the Space resolves to its real path",
    candidate: ({ root }) => path.join(root, "READ.md"),
    kind: "file",
    expected: ({ root }) => ({ path: fs.realpathSync(path.join(root, "READ.md")) }),
  },
  {
    name: "the Space root itself resolves as a directory",
    candidate: ({ root }) => root,
    kind: "directory",
    expected: ({ root }) => ({ path: fs.realpathSync(root) }),
  },
  {
    name: "a missing file is null, not a refusal",
    candidate: ({ root }) => path.join(root, "WRITE.md"),
    kind: "file",
    expected: () => ({ path: null }),
  },
  {
    name: "../ out of the root is refused",
    candidate: ({ root }) => path.join(root, "..", path.basename(root) + "-sibling", "x.md"),
    kind: "file",
    expected: () => ({ error: UNSAFE }),
  },
  {
    name: "a path that climbs back out through a subdirectory is refused",
    candidate: ({ root }) => `${root}/memory/../../outside.md`,
    kind: "file",
    expected: () => ({ error: UNSAFE }),
  },
  {
    name: "an absolute path elsewhere is refused",
    candidate: ({ outside }) => path.join(outside, "secret.md"),
    kind: "file",
    expected: () => ({ error: UNSAFE }),
  },
  {
    name: "a percent-encoded traversal is a literal name, never decoded",
    candidate: ({ root }) => path.join(root, "%2e%2e", "secret.md"),
    kind: "file",
    expected: () => ({ path: null }),
  },
  {
    name: "a backslash traversal is a literal name on POSIX",
    candidate: ({ root }) => path.join(root, "..\\secret.md"),
    kind: "file",
    expected: () => (process.platform === "win32" ? { error: UNSAFE } : { path: null }),
  },
  {
    name: "a final link to a file outside is refused",
    candidate: ({ root }) => path.join(root, "linked.md"),
    kind: "file",
    arrange: ({ root, outside }) =>
      fs.symlinkSync(path.join(outside, "secret.md"), path.join(root, "linked.md"), "file"),
    expected: () => ({ error: UNSAFE }),
  },
  {
    name: "a final link to a file inside is refused too",
    candidate: ({ root }) => path.join(root, "alias.md"),
    kind: "file",
    arrange: ({ root }) => fs.symlinkSync(path.join(root, "READ.md"), path.join(root, "alias.md"), "file"),
    expected: () => ({ error: UNSAFE }),
  },
  {
    name: "a broken link is refused, not treated as missing",
    candidate: ({ root }) => path.join(root, "broken.md"),
    kind: "file",
    arrange: ({ root }) => fs.symlinkSync(path.join(root, "gone.md"), path.join(root, "broken.md"), "file"),
    expected: () => ({ error: UNSAFE }),
  },
  {
    name: "a linked directory on the way to the file is refused",
    candidate: ({ root }) => path.join(root, "hop", "secret.md"),
    kind: "file",
    arrange: ({ root, outside }) => fs.symlinkSync(outside, path.join(root, "hop"), "junction"),
    expected: () => ({ error: UNSAFE }),
  },
  {
    name: "a directory where a file is expected is refused",
    candidate: ({ root }) => path.join(root, "memory"),
    kind: "file",
    expected: () => ({ error: UNSAFE }),
  },
  {
    name: "a file where a directory is expected is refused",
    candidate: ({ root }) => path.join(root, "READ.md"),
    kind: "directory",
    expected: () => ({ error: UNSAFE }),
  },
  {
    // ENOTDIR: a Space's agent can turn a directory into a file under the
    // pending-work walk, and an unreadable code is unclassified, so it reached
    // the global Engram fail-safe. Nothing is there, as if it were deleted.
    name: "a path below a file is missing, not unreadable",
    candidate: ({ root }) => path.join(root, "READ.md", "child.md"),
    kind: "file",
    expected: () => ({ path: null }),
  },
];

describe("Memory Space safe-path resolution, both drivers", () => {
  it.each(cases)("$name", async ({ candidate, kind, arrange, expected }) => {
    const space = layout();
    arrange?.(space);
    const target = candidate(space);

    const outcome = runSync(space.root, target, kind);
    expect(outcome).toEqual(expected(space));
    await expect(runAsync(space.root, target, kind)).resolves.toEqual(outcome);
  });

  it("a Space root below a linked directory (a home-directory alias) still resolves inside it, on both drivers", async () => {
    const space = layout();
    const alias = path.join(tempDir("memory-safe-path-alias-"), "home");
    fs.symlinkSync(path.dirname(space.root), alias, "junction");
    const root = path.join(alias, path.basename(space.root));
    const target = path.join(root, "READ.md");

    const expected = { path: fs.realpathSync(path.join(space.root, "READ.md")) };
    expect(runSync(root, target, "file")).toEqual(expected);
    await expect(runAsync(root, target, "file")).resolves.toEqual(expected);
  });

  it("a Space root that is itself a link is refused, on both drivers", async () => {
    const space = layout();
    const root = path.join(tempDir("memory-safe-path-workspace-"), "memory");
    fs.symlinkSync(space.root, root, "junction");

    for (const [candidate, kind] of [
      [path.join(root, "READ.md"), "file"],
      [root, "directory"],
    ] as const) {
      expect(runSync(root, candidate, kind)).toEqual({ error: UNSAFE });
      await expect(runAsync(root, candidate, kind)).resolves.toEqual({ error: UNSAFE });
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a directory on the way that may not be searched is unreadable, not missing, on both drivers",
    async () => {
      const space = layout();
      const memory = path.join(space.root, "memory");
      fs.chmodSync(memory, 0o000);
      try {
        const target = path.join(memory, "inbox");
        expect(runSync(space.root, target, "directory")).toEqual({ error: UNREADABLE });
        await expect(runAsync(space.root, target, "directory")).resolves.toEqual({ error: UNREADABLE });
      } finally {
        fs.chmodSync(memory, 0o755);
      }
    },
  );
});
