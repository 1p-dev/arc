import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  rows: [] as any[],
  rowReadCount: 0,
  rowsForRead: null as null | ((read: number) => any[]),
  nestedRoots: [] as string[],
  settings: {
    sleep: { enabled: true, threshold_files: 15, threshold_minutes: 2_880 },
    memory_write_skill: null,
    zones: null as null | Array<{ path: string; policy: string; mount?: string }>,
    space_kind: "shared",
    owner_agent_id: null,
  },
}));

vi.mock("../../runtime/src/knowledge/memory-systems.js", () => ({
  listMemorySystems: vi.fn(() => {
    mocks.rowReadCount += 1;
    return mocks.rowsForRead?.(mocks.rowReadCount) ?? mocks.rows;
  }),
  readSettingsForSleep: vi.fn(() => mocks.settings),
  resolveNestedMemorySystemRoots: vi.fn(() => mocks.nestedRoots),
}));

import {
  canonicalMemorySpaceRoot,
  maintainMemorySpaceBaseline,
  MEMORY_SPACE_BASELINE_LOCK_PATHS,
  memorySpaceRootFingerprint,
} from "../../runtime/src/memory-spaces/baseline.js";
import type { MemorySystemRow } from "../../runtime/src/knowledge/memory-systems.js";

const roots: string[] = [];

function createRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `memory-baseline-${label}-`));
  roots.push(root);
  return root;
}

function rowFor(root: string, legacy = false): MemorySystemRow {
  return {
    slug: "baseline-space",
    memory_id: "11111111-1111-4111-8111-111111111111",
    binding_version: 1,
    workspace_path: dirname(root),
    system_root: root,
    is_legacy_engram: legacy,
  } as MemorySystemRow;
}

function useRow(row: MemorySystemRow): void {
  mocks.rows = [row];
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.rows = [];
  mocks.rowReadCount = 0;
  mocks.rowsForRead = null;
  mocks.nestedRoots = [];
  mocks.settings = {
    sleep: { enabled: true, threshold_files: 15, threshold_minutes: 2_880 },
    memory_write_skill: null,
    zones: null,
    space_kind: "shared",
    owner_agent_id: null,
  };
});

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("Memory Space structural baseline", () => {
  it("creates the modern baseline from the registered modern layout and is idempotent", async () => {
    const root = createRoot("modern");
    const row = rowFor(root);
    useRow(row);
    mkdirSync(join(root, "inbox"));
    writeFileSync(join(root, "inbox", "legacy.md"), "a note on the old root inbox route\n");

    const repaired = await maintainMemorySpaceBaseline(row);

    expect(repaired).toEqual({
      version: 1,
      status: "repaired",
      identity: {
        id: row.memory_id,
        bindingVersion: 1,
        rootFingerprint: memorySpaceRootFingerprint(root),
      },
      layout: "modern",
      paths: {
        system: "system",
        inbox: "memory/inbox",
        library: "memory/library",
      },
      createdDirectories: ["system", "memory", "memory/inbox", "memory/library"],
      code: null,
      reason: null,
    });
    // The old route is admitted, never moved: the original stays for rollback
    // and the active inbox gets a verified copy (old tracker #900).
    expect(readFileSync(join(root, "inbox", "legacy.md"), "utf8")).toBe(
      "a note on the old root inbox route\n",
    );
    expect(readFileSync(join(root, "memory", "inbox", "legacy.md"), "utf8")).toBe(
      "a note on the old root inbox route\n",
    );

    await expect(maintainMemorySpaceBaseline(row)).resolves.toMatchObject({
      status: "healthy",
      layout: "modern",
      createdDirectories: [],
    });
  });

  it("admits notes stranded on a modern Space's old engram/inbox route and reports what it cannot (#900)", async () => {
    const root = createRoot("stranded");
    const row = rowFor(root);
    useRow(row);
    mkdirSync(join(root, "system"));
    mkdirSync(join(root, "memory", "inbox"), { recursive: true });
    mkdirSync(join(root, "memory", "library"));
    mkdirSync(join(root, "engram", "inbox", "attachments"), { recursive: true });
    writeFileSync(join(root, "engram", "inbox", "2026-07-08-note.md"), "stranded\n");

    const first = await maintainMemorySpaceBaseline(row);

    expect(first).toMatchObject({
      status: "repaired",
      createdDirectories: [],
      code: "memory_space_legacy_inbox_unadmitted",
      reason: expect.stringContaining("engram/inbox/attachments"), // identity-scan-ok: synthetic legacy inbox test path
    });
    expect(readFileSync(join(root, "memory", "inbox", "2026-07-08-note.md"), "utf8")).toBe(
      "stranded\n",
    );
    expect(readFileSync(join(root, "engram", "inbox", "2026-07-08-note.md"), "utf8")).toBe(
      "stranded\n",
    );

    // The finding holds while the folder is there, and never stops the Space.
    await expect(maintainMemorySpaceBaseline(row)).resolves.toMatchObject({
      status: "healthy",
      code: "memory_space_legacy_inbox_unadmitted",
    });

    rmSync(join(root, "engram", "inbox", "attachments"), { recursive: true });
    await expect(maintainMemorySpaceBaseline(row)).resolves.toMatchObject({
      status: "healthy",
      code: null,
      reason: null,
    });
  });

  it("never admits into a legacy Space, whose old route is its active inbox", async () => {
    const root = createRoot("legacy-active");
    const row = rowFor(root, true);
    useRow(row);
    mkdirSync(join(root, "engram", "inbox"), { recursive: true });
    writeFileSync(join(root, "engram", "inbox", "active.md"), "pending\n");

    await expect(maintainMemorySpaceBaseline(row)).resolves.toMatchObject({
      layout: "legacy-wrapped",
      code: null,
    });
    expect(existsSync(join(root, "memory"))).toBe(false);
  });

  it("preserves an established modern inbox and creates only missing directories", async () => {
    const root = createRoot("modern-existing");
    const row = rowFor(root);
    useRow(row);
    mkdirSync(join(root, "system"));
    mkdirSync(join(root, "memory", "inbox"), { recursive: true });
    writeFileSync(join(root, "memory", "inbox", "kept.md"), "keep\n");

    await expect(maintainMemorySpaceBaseline(row)).resolves.toMatchObject({
      status: "repaired",
      createdDirectories: ["memory/library"],
    });
    expect(readFileSync(join(root, "memory", "inbox", "kept.md"), "utf8")).toBe("keep\n");
  });

  it("backfills the wrapped legacy library without creating a modern tree", async () => {
    const root = createRoot("wrapped");
    const row = rowFor(root, true);
    useRow(row);
    mkdirSync(join(root, "engram", "inbox"), { recursive: true });
    writeFileSync(join(root, "engram", "inbox", "kept.md"), "legacy\n");

    await expect(maintainMemorySpaceBaseline(row)).resolves.toMatchObject({
      status: "repaired",
      layout: "legacy-wrapped",
      paths: {
        system: "system",
        inbox: "engram/inbox",
        library: "engram/library",
      },
      createdDirectories: ["system", "engram/library"],
    });
    expect(existsSync(join(root, "memory"))).toBe(false);
    expect(existsSync(join(root, "library"))).toBe(false);
    expect(readFileSync(join(root, "engram", "inbox", "kept.md"), "utf8")).toBe("legacy\n");
  });

  it("backfills the oldest root legacy library without creating modern or wrapped routes", async () => {
    const root = createRoot("root-legacy");
    const row = rowFor(root, true);
    useRow(row);
    mkdirSync(join(root, "inbox"));
    writeFileSync(join(root, "inbox", "kept.md"), "oldest\n");

    await expect(maintainMemorySpaceBaseline(row)).resolves.toMatchObject({
      status: "repaired",
      layout: "legacy-root",
      paths: {
        system: "system",
        inbox: "inbox",
        library: "library",
      },
      createdDirectories: ["system", "library"],
    });
    expect(existsSync(join(root, "memory"))).toBe(false);
    expect(existsSync(join(root, "engram"))).toBe(false);
    expect(readFileSync(join(root, "inbox", "kept.md"), "utf8")).toBe("oldest\n");
  });

  it("makes no change when two legacy routes genuinely hold content, or none is established", async () => {
    const cases = [
      {
        label: "both",
        setup(root: string) {
          mkdirSync(join(root, "engram", "inbox"), { recursive: true });
          writeFileSync(join(root, "engram", "inbox", "wrapped.md"), "wrapped\n");
          mkdirSync(join(root, "inbox"));
          writeFileSync(join(root, "inbox", "rooted.md"), "rooted\n");
        },
        code: "memory_space_baseline_layout_ambiguous",
      },
      {
        label: "missing",
        setup(_root: string) {},
        code: "memory_space_baseline_layout_missing",
      },
      {
        label: "mixed-modern",
        setup(root: string) {
          mkdirSync(join(root, "engram", "inbox"), { recursive: true });
          writeFileSync(join(root, "engram", "inbox", "wrapped.md"), "wrapped\n");
          mkdirSync(join(root, "memory", "inbox"), { recursive: true });
          writeFileSync(join(root, "memory", "inbox", "modern.md"), "modern\n");
        },
        code: "memory_space_baseline_layout_ambiguous",
      },
      {
        label: "mixed-modern-library",
        setup(root: string) {
          mkdirSync(join(root, "engram", "inbox"), { recursive: true });
          writeFileSync(join(root, "engram", "inbox", "wrapped.md"), "wrapped\n");
          mkdirSync(join(root, "memory", "inbox"), { recursive: true });
          mkdirSync(join(root, "memory", "library"), { recursive: true });
          writeFileSync(join(root, "memory", "library", "consolidated.md"), "modern\n");
        },
        code: "memory_space_baseline_layout_ambiguous",
      },
    ];

    for (const fixture of cases) {
      const root = createRoot(fixture.label);
      const row = rowFor(root, true);
      useRow(row);
      fixture.setup(root);

      await expect(maintainMemorySpaceBaseline(row)).rejects.toMatchObject({
        name: "MemorySpacePermanentFaultError",
        engramFailure: {
          scope: "memory_space",
          permanence: "permanent",
          code: fixture.code,
        },
      });
      expect(existsSync(join(root, "system"))).toBe(false);
      expect(existsSync(join(root, "library"))).toBe(false);
      expect(existsSync(join(root, "engram", "library"))).toBe(false);
    }
  });

  // Issue #308: nine legacy Spaces were permanently faulted by bare directories
  // sitting beside their real inbox, with no product capability able to clear it.
  it("ignores an empty companion route and keeps the layout that holds the content", async () => {
    const cases = [
      {
        label: "stray-root",
        setup(root: string) {
          mkdirSync(join(root, "engram", "inbox"), { recursive: true });
          writeFileSync(join(root, "engram", "inbox", "kept.md"), "wrapped\n");
          mkdirSync(join(root, "inbox"));
        },
        layout: "legacy-wrapped",
        inbox: "engram/inbox",
        kept: ["engram", "inbox", "kept.md"],
      },
      {
        label: "stray-wrapped",
        setup(root: string) {
          mkdirSync(join(root, "inbox"));
          writeFileSync(join(root, "inbox", "kept.md"), "rooted\n");
          mkdirSync(join(root, "engram", "inbox"), { recursive: true });
        },
        layout: "legacy-root",
        inbox: "inbox",
        kept: ["inbox", "kept.md"],
      },
      {
        label: "stray-modern",
        setup(root: string) {
          mkdirSync(join(root, "inbox"));
          writeFileSync(join(root, "inbox", "kept.md"), "rooted\n");
          mkdirSync(join(root, "memory", "inbox"), { recursive: true });
        },
        layout: "legacy-root",
        inbox: "inbox",
        kept: ["inbox", "kept.md"],
      },
      {
        // A Space that has consolidated carries its history in the library and
        // an empty inbox, so a drained route must not lose to an empty stray.
        label: "drained-library",
        setup(root: string) {
          mkdirSync(join(root, "inbox"));
          mkdirSync(join(root, "library"));
          writeFileSync(join(root, "library", "kept.md"), "consolidated\n");
          mkdirSync(join(root, "engram", "inbox"), { recursive: true });
        },
        layout: "legacy-root",
        inbox: "inbox",
        kept: ["library", "kept.md"],
      },
    ];

    for (const fixture of cases) {
      const root = createRoot(fixture.label);
      const row = rowFor(root, true);
      useRow(row);
      fixture.setup(root);

      await expect(maintainMemorySpaceBaseline(row)).resolves.toMatchObject({
        status: "repaired",
        layout: fixture.layout,
        paths: { inbox: fixture.inbox },
      });
      expect(existsSync(join(root, ...fixture.kept))).toBe(true);
    }
  });

  it("settles on the wrapped route when both legacy routes are empty", async () => {
    const root = createRoot("both-empty");
    const row = rowFor(root, true);
    useRow(row);
    mkdirSync(join(root, "engram", "inbox"), { recursive: true });
    mkdirSync(join(root, "inbox"));

    await expect(maintainMemorySpaceBaseline(row)).resolves.toMatchObject({
      status: "repaired",
      layout: "legacy-wrapped",
      createdDirectories: ["system", "engram/library"],
    });
    // Stable across checks: an empty pair must not alternate between layouts.
    await expect(maintainMemorySpaceBaseline(row)).resolves.toMatchObject({
      status: "healthy",
      layout: "legacy-wrapped",
    });
  });

  it("preflights files and linked directories before creating anything", async () => {
    const fileRoot = createRoot("unsafe-file");
    const fileRow = rowFor(fileRoot);
    useRow(fileRow);
    mkdirSync(join(fileRoot, "memory", "inbox"), { recursive: true });
    writeFileSync(join(fileRoot, "memory", "library"), "not a directory\n");

    await expect(maintainMemorySpaceBaseline(fileRow)).rejects.toMatchObject({
      engramFailure: { code: "memory_space_baseline_path_unsafe" },
    });
    expect(existsSync(join(fileRoot, "system"))).toBe(false);

    const linkRoot = createRoot("unsafe-link");
    const outside = createRoot("outside");
    const linkRow = rowFor(linkRoot);
    useRow(linkRow);
    mkdirSync(join(linkRoot, "memory", "inbox"), { recursive: true });
    symlinkSync(
      outside,
      join(linkRoot, "memory", "library"),
      process.platform === "win32" ? "junction" : "dir",
    );

    await expect(maintainMemorySpaceBaseline(linkRow)).rejects.toMatchObject({
      engramFailure: { code: "memory_space_baseline_path_unsafe" },
    });
    expect(existsSync(join(linkRoot, "system"))).toBe(false);
  });

  it("rejects configured mounts and nested Memory Spaces at structural paths", async () => {
    const mountRoot = createRoot("mount");
    const mountRow = rowFor(mountRoot);
    useRow(mountRow);
    mkdirSync(join(mountRoot, "memory", "inbox"), { recursive: true });
    mocks.settings.zones = [{ path: "library", policy: "sharded", mount: "drive:reference" }];

    await expect(maintainMemorySpaceBaseline(mountRow)).rejects.toMatchObject({
      engramFailure: { code: "memory_space_baseline_mounted_path_conflict" },
    });
    expect(existsSync(join(mountRoot, "system"))).toBe(false);

    const nestedRoot = createRoot("nested");
    const nestedRow = rowFor(nestedRoot);
    useRow(nestedRow);
    mocks.settings.zones = null;
    mocks.nestedRoots = ["memory/library"];
    mkdirSync(join(nestedRoot, "memory", "inbox"), { recursive: true });

    await expect(maintainMemorySpaceBaseline(nestedRow)).rejects.toMatchObject({
      engramFailure: { code: "memory_space_baseline_nested_space_conflict" },
    });
    expect(existsSync(join(nestedRoot, "system"))).toBe(false);
  });

  it("defers without writing when the registry binding changes before commit", async () => {
    const root = createRoot("binding-race");
    const row = rowFor(root);
    useRow(row);
    mocks.rowsForRead = (read) =>
      read === 1 ? [row] : [{ ...row, binding_version: row.binding_version + 1 }];

    await expect(maintainMemorySpaceBaseline(row)).resolves.toMatchObject({
      version: 1,
      status: "deferred",
      identity: {
        id: row.memory_id,
        bindingVersion: row.binding_version,
        rootFingerprint: memorySpaceRootFingerprint(root),
      },
      layout: "modern",
      paths: {
        system: "system",
        inbox: "memory/inbox",
        library: "memory/library",
      },
      createdDirectories: [],
      code: "memory_space_baseline_target_changed",
      reason: expect.any(String),
    });
    expect(existsSync(join(root, "system"))).toBe(false);
    expect(existsSync(join(root, "memory"))).toBe(false);
  });

  it("defers before writing when the caller's expected identity is stale", async () => {
    const cases = [
      {
        label: "id",
        expected: {
          id: "22222222-2222-4222-8222-222222222222",
          bindingVersion: 1,
        },
      },
      {
        label: "binding",
        expected: {
          id: "11111111-1111-4111-8111-111111111111",
          bindingVersion: 2,
        },
      },
      {
        label: "root",
        expected: {
          id: "11111111-1111-4111-8111-111111111111",
          bindingVersion: 1,
          rootFingerprint: "stale-root-fingerprint",
        },
      },
    ];

    for (const fixture of cases) {
      const root = createRoot(`expected-${fixture.label}`);
      const row = rowFor(root);
      useRow(row);

      await expect(maintainMemorySpaceBaseline(row, fixture.expected)).resolves.toMatchObject({
        version: 1,
        status: "deferred",
        identity: {
          id: row.memory_id,
          bindingVersion: row.binding_version,
          rootFingerprint: memorySpaceRootFingerprint(root),
        },
        layout: null,
        paths: null,
        createdDirectories: [],
        code: "memory_space_baseline_target_changed",
        reason: expect.any(String),
      });
      expect(existsSync(join(root, "system"))).toBe(false);
      expect(existsSync(join(root, "memory"))).toBe(false);
    }
  });
});

/**
 * The two exports the eleven cases above never named, added before the module
 * moves to the runtime. Both are load-bearing for identity: the canonical root
 * is what the fingerprint is taken over, and the fingerprint is what makes a
 * Space swapped underneath a caller detectable.
 */
describe("the canonical Memory Space root", () => {
  it("refuses a Space root that is itself a link instead of following it", () => {
    const real = createRoot("canonical-real");
    const linkParent = createRoot("canonical-link");
    const link = join(linkParent, "via-symlink");
    symlinkSync(real, link, "dir");

    // A linked root could be swapped to point at any Space-shaped folder, so it
    // has no identity of its own to take a fingerprint over.
    expect(() => canonicalMemorySpaceRoot(link)).toThrow("memory_space_root_link");
    expect(() => memorySpaceRootFingerprint(link)).toThrow("memory_space_root_link");
  });

  it("refuses a link between the workspace root and a deeper Space root", () => {
    const outside = createRoot("canonical-outside");
    mkdirSync(join(outside, "team-space"));
    const workspace = createRoot("canonical-workspace");
    symlinkSync(outside, join(workspace, "memories"), "dir");
    const deeper = join(workspace, "memories", "team-space");

    expect(() => canonicalMemorySpaceRoot(deeper, workspace)).toThrow("memory_space_root_link");
  });

  it("gives one identity to a Space reached through a link above its workspace", () => {
    const home = createRoot("canonical-home");
    const workspace = join(home, "workspace");
    const space = join(workspace, "memories", "team-space");
    mkdirSync(space, { recursive: true });
    const alias = join(createRoot("canonical-alias"), "home");
    symlinkSync(home, alias, "dir");
    const aliasWorkspace = join(alias, "workspace");
    const aliasSpace = join(aliasWorkspace, "memories", "team-space");

    // A home-directory alias sits above the workspace and is still followed, so
    // both spellings have to answer with the same canonical path, or the same
    // Space reached two ways looks like two Spaces and the baseline is
    // maintained twice.
    expect(canonicalMemorySpaceRoot(aliasSpace, aliasWorkspace)).toBe(
      canonicalMemorySpaceRoot(space, workspace),
    );
    expect(memorySpaceRootFingerprint(aliasSpace, aliasWorkspace)).toBe(
      memorySpaceRootFingerprint(space, workspace),
    );
  });

  it("refuses a root that is a file rather than a directory", () => {
    const parent = createRoot("canonical-file");
    const file = join(parent, "not-a-dir");
    writeFileSync(file, "hello\n");
    expect(() => canonicalMemorySpaceRoot(file)).toThrow("memory_space_root_not_directory");
  });

  it("throws rather than inventing a path when the root does not exist", () => {
    const parent = createRoot("canonical-missing");
    // Fails closed: a missing root must not resolve to something nearby that
    // the baseline would then write into.
    expect(() => canonicalMemorySpaceRoot(join(parent, "no-such-dir"))).toThrow();
  });
});

describe("the baseline lock paths", () => {
  it("cover all three layouts, because a Space can be in any of them", () => {
    const paths = new Set<string>(MEMORY_SPACE_BASELINE_LOCK_PATHS);
    // Modern (memory/), wrapped legacy (engram/) and the oldest root legacy
    // layout are all live shapes -- the eleven cases above exercise each of
    // them -- so the lock list has to name the structural directories of all
    // three or a baseline pass could write into an unlocked route.
    for (const modern of ["system", "memory", "memory/inbox", "memory/library"]) {
      expect(paths.has(modern), `missing modern path ${modern}`).toBe(true);
    }
    for (const wrapped of ["engram", "engram/inbox", "engram/library"]) {
      expect(paths.has(wrapped), `missing wrapped path ${wrapped}`).toBe(true);
    }
    for (const bare of ["inbox", "library"]) {
      expect(paths.has(bare), `missing root-legacy path ${bare}`).toBe(true);
    }
  });
});
