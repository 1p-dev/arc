import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  root: "",
  workspaceRoot: "",
  unregister: vi.fn(),
  registerProvider: vi.fn(),
  readCanonicalBundledSkill: vi.fn(),
  handleSearchWithHits: vi.fn(),
  settingsError: null as Error | null,
  nestedRootsError: null as Error | null,
  rootIsLink: false,
  foldSourceId: "fold:travel-memory-fold" as string | null,
  zones: [
    { path: "inbox", policy: "curated" },
    { path: "user", policy: "organize-once" },
    { path: "drive", policy: "curated", mount: "google-drive" },
  ] as Array<{ path: string; policy: string; mount?: string }> | null,
  row: {
    memory_id: "11111111-1111-4111-8111-111111111111",
    binding_version: 4,
    slug: "travel-memory",
    title: "Travel memory",
    workspace_path: "",
    system_root: "",
    audience: "internal" as const,
    purpose: "Trip preferences",
    summary: "Useful travel facts",
    categories: ["travel", "preferences"],
    access_json: { audience: "internal", owners: [], agents: {} },
    fold_project: "travel-memory-fold",
    fold_project_id: "fold-project-id",
    fold_endpoint_url: "https://fold.example.test",
    fold_token_var: null,
    is_legacy_engram: false,
    created_at: "2026-07-01T00:00:00.000Z",
    updated_at: "2026-07-21T00:00:00.000Z",
    last_indexed: null,
    threshold_files: 12,
    threshold_minutes: 90,
    sleep_enabled: true,
    last_sleep_at: "2026-07-20T00:00:00.000Z",
    last_sleep_started_at: "2026-07-20T00:01:00.000Z",
    sleep_run_id: null,
    sleep_pending_snapshot: [],
    sleep_fault_at: null,
    sleep_fault_reason: null,
    space_kind: "agent" as const,
    owner_agent_id: "travel-agent",
  },
}));

vi.mock("../../runtime/src/knowledge/memory-systems.js", () => ({
  getMemorySystem: vi.fn((slug: string) => (slug === mocks.row.slug ? mocks.row : null)),
  listMemorySystems: vi.fn(() => [mocks.row]),
  memorySystemInboxPath: vi.fn(() =>
    mocks.row.is_legacy_engram ? join(mocks.root, "inbox") : join(mocks.root, "memory", "inbox"),
  ),
  memorySystemRootIsLink: vi.fn(() => mocks.rootIsLink),
  readMemorySystemSleepContract: vi.fn((_root: string, file: string) => `# ${file}`),
  readOptionalMemorySystemSleepSummary: vi.fn(() => "Canonical travel summary.\n"),
  readOptionalMemorySystemSleepRecall: vi.fn(() => "# Recall\n\n## Core\n"),
  readOptionalMemorySystemSleepNotes: vi.fn(() => "# Engram notes"),
  readSettingsForSleep: vi.fn(() => {
    if (mocks.settingsError) throw mocks.settingsError;
    return {
      sleep: { enabled: true, threshold_files: 12, threshold_minutes: 90 },
      memory_write_skill: "memory-style-agent-history",
      zones: mocks.zones,
      space_kind: "agent",
      owner_agent_id: "travel-agent",
    };
  }),
  readSettingsForSleepAsync: vi.fn(async () => {
    if (mocks.settingsError) throw mocks.settingsError;
    return {
      sleep: { enabled: true, threshold_files: 12, threshold_minutes: 90 },
      memory_write_skill: "memory-style-agent-history",
      zones: mocks.zones,
      space_kind: "agent",
      owner_agent_id: "travel-agent",
    };
  }),
  resolveNestedMemorySystemRoots: vi.fn(() => {
    if (mocks.nestedRootsError) throw mocks.nestedRootsError;
    return ["nested-space"];
  }),
  resolveZones: vi.fn(
    (settings: { zones: unknown[] | null }) =>
      settings.zones ?? [
        { path: "inbox", policy: "curated" },
        { path: "concepts", policy: "curated" },
        { path: "events", policy: "curated" },
        { path: "library", policy: "sharded" },
        { path: "user", policy: "organize-once" },
      ],
  ),
}));

// The pending-work check is its own module, so it has its own double: left on
// the memory-systems seam it would go inert, and the provider would run the
// real scan against the mocked registry.
vi.mock("../../runtime/src/knowledge/memory-space-pending-work.js", () => ({
  memorySystemPendingWork: vi.fn(async () => ({
    hasWork: true,
    inboxFiles: 2,
    inboxEntries: [
      { name: "flight.md", sizeBytes: 128 },
      { name: "hotel.md", sizeBytes: 256 },
    ],
    organizeOnce: [{ zone: "user", newFiles: ["user/visa.pdf"] }],
  })),
  pendingWorkSnapshot: vi.fn(() => [
    "inbox:flight.md",
    "inbox:hotel.md",
    "zone:user:user/visa.pdf",
  ]),
}));

vi.mock("../../runtime/src/context-sources/service.js", () => ({
  resolveMemorySystemFoldSourceId: vi.fn(() => mocks.foldSourceId),
}));

// TWO doubles, not one: these four names came off a single `projects` seam and
// the provider now imports them from two runtime modules. Left as one seam
// double all four go inert -- which is exactly how this suite failed on the
// first run after the move, with `projectAssociations` silently empty.
vi.mock("../../runtime/src/projects/memory-connections.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/projects/memory-connections.js")>()),
  getGlobalMemoryConnection: vi.fn(() => null),
  listProjectMemoryConnections: vi.fn(() => []),
}));
vi.mock("../../runtime/src/projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/projects/store.js")>()),
  listProjects: vi.fn(() => []),
  listProjectsForEntity: vi.fn((kind: string) =>
    kind === "agent" ? [{ id: "testing", name: "Testing" }] : [],
  ),
}));

/**
 * The "legacy memory-style resolution must remain inert" assertion below is a
 * NEGATIVE one, and a negative assertion against an inert double is vacuous.
 * This used to name `plugin/src/skills-sync.js`, a re-export shim the provider
 * reached only while the context_search fan-out was plugin code; once that
 * moved, nothing in this graph imported the shim and the assertion could not
 * have failed. It names the REAL module now -- `agents/skills/sync.js` -- so a
 * regression that reintroduced bundled-skill resolution here would be caught.
 * `importOriginal` rather than a bare factory, because a full replacement would
 * blank that module's surface for every other importer in the graph.
 */
vi.mock("../../runtime/src/agents/skills/sync.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/skills/sync.js")>()),
  readCanonicalBundledSkill: mocks.readCanonicalBundledSkill,
}));

vi.mock("../../runtime/src/workspaces/manager.js", () => ({
  workspaceList: vi.fn(async () => [{ id: "workspace-1", localPath: mocks.workspaceRoot }]),
}));

vi.mock("../../runtime/src/search/context-search.js", () => ({
  handleSearchWithHits: mocks.handleSearchWithHits,
}));

import { assertEngramManifestWriteIsMonotonic } from "../../runtime/src/engram/mutation-policy.js";
import { targetBindingFromMemorySpaceSnapshot } from "../../runtime/src/engram/target-binding.js";
import {
  createMemorySpaceProvider,
  createMemorySpaceProviderService,
} from "../../runtime/src/knowledge/memory-space-provider.js";

describe("Memory Space provider", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.unregister.mockReset();
    mocks.registerProvider.mockImplementation(() => mocks.unregister);
    mocks.readCanonicalBundledSkill.mockRejectedValue(
      new Error("legacy memory-style resolution must remain inert"),
    );
    mocks.handleSearchWithHits.mockResolvedValue({
      text: "fold_search: 1 result",
      hits: [{ provider: "fold", path: "events/trip.md", snippet: "Lisbon" }],
    });
    mocks.settingsError = null;
    mocks.nestedRootsError = null;
    mocks.rootIsLink = false;
    mocks.foldSourceId = "fold:travel-memory-fold";
    mocks.row.is_legacy_engram = false;
    mocks.zones = [
      { path: "inbox", policy: "curated" },
      { path: "user", policy: "organize-once" },
      { path: "drive", policy: "curated", mount: "google-drive" },
    ];
    mocks.workspaceRoot = mkdtempSync(join(tmpdir(), "memory-provider-"));
    mocks.root = join(mocks.workspaceRoot, "memory-spaces", "travel-memory");
    mocks.row.workspace_path = mocks.workspaceRoot;
    mocks.row.system_root = mocks.root;
    mkdirSync(join(mocks.root, "memory", "inbox"), { recursive: true });
  });

  afterEach(() => {
    rmSync(mocks.workspaceRoot, { recursive: true, force: true });
  });

  it("returns generic classification, contracts, pending inputs and project names", async () => {
    const provider = createMemorySpaceProvider();
    const spaces = await provider.listSpaces();
    const snapshot = await provider.getSnapshot({ slug: mocks.row.slug });

    expect(spaces).toEqual([
      expect.objectContaining({
        id: mocks.row.memory_id,
        bindingVersion: 4,
        slug: "travel-memory",
        kind: "agent",
        ownerAgentId: "travel-agent",
        projectAssociations: [{ id: "testing", name: "Testing" }],
        createdAt: "2026-07-01T00:00:00.000Z",
        legacySleep: expect.objectContaining({ enabled: true, thresholdFiles: 12 }),
      }),
    ]);
    expect(snapshot).toEqual(
      expect.objectContaining({
        id: mocks.row.memory_id,
        layout: "two-zone",
        indexedRoot: "memory",
        nestedRoots: ["nested-space"],
        zoneRootsExplicit: true,
        pending: {
          hasWork: true,
          inboxPath: "memory/inbox",
          inboxFiles: 2,
          inboxEntries: [
            { name: "flight.md", sizeBytes: 128 },
            { name: "hotel.md", sizeBytes: 256 },
          ],
          organizeOnce: [{ zone: "user", newFiles: ["user/visa.pdf"] }],
          pendingKeys: ["inbox:flight.md", "inbox:hotel.md", "zone:user:user/visa.pdf"],
        },
        contracts: {
          readme: "# README.md",
          summary: "Canonical travel summary.\n",
          recall: "# Recall\n\n## Core\n",
          read: "# READ.md",
          write: "# WRITE.md",
          notes: "# Engram notes",
          writeSkill: null,
        },
        projectAssociations: [{ id: "testing", name: "Testing" }],
      }),
    );
    expect(snapshot?.workspace).toEqual(
      expect.objectContaining({
        id: "workspace-1",
        basePath: "memory-spaces/travel-memory",
        canonicalRoot: realpathSync.native(mocks.root),
      }),
    );
    expect(snapshot?.zones).toContainEqual({
      path: "drive",
      policy: "untouched",
      mount: "google-drive",
    });
    expect(mocks.readCanonicalBundledSkill).not.toHaveBeenCalled();
  });

  it("maintains the structural baseline through the provider boundary", async () => {
    const provider = createMemorySpaceProvider();
    if (!provider.maintainBaseline) throw new Error("baseline maintenance unavailable");
    const snapshot = await provider.getSnapshot({ id: mocks.row.memory_id });
    if (!snapshot) throw new Error("memory space snapshot unavailable");

    await expect(
      provider.maintainBaseline({
        selector: { id: mocks.row.memory_id },
        expectedIdentity: snapshot.identity,
      }),
    ).resolves.toMatchObject({
      version: 1,
      status: "repaired",
      identity: {
        id: mocks.row.memory_id,
        bindingVersion: 4,
        rootFingerprint: expect.any(String),
      },
      layout: "modern",
      paths: {
        system: "system",
        inbox: "memory/inbox",
        library: "memory/library",
      },
      createdDirectories: ["system", "memory/library"],
      code: null,
      reason: null,
    });
    expect(existsSync(join(mocks.root, "system"))).toBe(true);
    expect(existsSync(join(mocks.root, "memory", "library"))).toBe(true);

    await expect(
      provider.maintainBaseline({ selector: { slug: mocks.row.slug } }),
    ).resolves.toMatchObject({
      status: "healthy",
      createdDirectories: [],
    });
  });

  it("threads an expected identity mismatch into a pre-write deferral", async () => {
    const provider = createMemorySpaceProvider();
    if (!provider.maintainBaseline) throw new Error("baseline maintenance unavailable");

    await expect(
      provider.maintainBaseline({
        selector: { id: mocks.row.memory_id },
        expectedIdentity: {
          id: mocks.row.memory_id,
          bindingVersion: mocks.row.binding_version + 1,
        },
      }),
    ).resolves.toMatchObject({
      version: 1,
      status: "deferred",
      identity: {
        id: mocks.row.memory_id,
        bindingVersion: mocks.row.binding_version,
        rootFingerprint: expect.any(String),
      },
      layout: null,
      paths: null,
      createdDirectories: [],
      code: "memory_space_baseline_target_changed",
      reason: expect.any(String),
    });
    expect(existsSync(join(mocks.root, "system"))).toBe(false);
    expect(existsSync(join(mocks.root, "memory", "library"))).toBe(false);
  });

  it("searches only the target's attached Fold source", async () => {
    const result = await createMemorySpaceProvider().searchContext(
      { id: mocks.row.memory_id },
      { query: "October travel decisions", query2: "Portugal plans", limit: 7 },
    );

    expect(result.text).toBe("fold_search: 1 result");
    expect(mocks.handleSearchWithHits).toHaveBeenCalledWith(
      "memory-space-provider",
      expect.objectContaining({
        query: "October travel decisions",
        query2: "Portugal plans",
        sources: ["fold:travel-memory-fold"],
        limit: 7,
        providers: {
          fold: 7,
          fts5: 0,
          skills: 0,
          tools: 0,
          flows: 0,
          triggers: 0,
          forge_templates: 0,
          agents: 0,
        },
      }),
      undefined,
      undefined,
      { kind: "operator_memory", sourceId: "fold:travel-memory-fold" },
    );
  });

  it("marks compatibility fallback zone roots as non-explicit", async () => {
    mocks.zones = null;

    const snapshot = await createMemorySpaceProvider().getSnapshot({ slug: mocks.row.slug });

    expect(snapshot?.zoneRootsExplicit).toBe(false);
    expect(snapshot?.zones.map((zone) => zone.path)).toEqual([
      "inbox",
      "concepts",
      "events",
      "library",
      "user",
    ]);
  });

  it("admits the engram compatibility subtree only for a root-indexed legacy fallback", async () => {
    mocks.row.is_legacy_engram = true;
    mocks.zones = null;

    const fallback = await createMemorySpaceProvider().getSnapshot({ slug: mocks.row.slug });

    expect(fallback?.layout).toBe("legacy");
    expect(fallback?.indexedRoot).toBe(".");
    expect(fallback?.zoneRootsExplicit).toBe(false);
    expect(fallback?.zones).toContainEqual({
      path: "engram",
      policy: "curated",
      mount: null,
    });

    mocks.zones = [{ path: "inbox", policy: "curated" }];
    const explicit = await createMemorySpaceProvider().getSnapshot({ slug: mocks.row.slug });
    expect(explicit?.zoneRootsExplicit).toBe(true);
    expect(explicit?.zones.map((zone) => zone.path)).toEqual(["inbox"]);
  });

  it("provides target-scoped file mutations and runs the commit guard", async () => {
    const provider = createMemorySpaceProvider();
    const beforeCommit = vi.fn();

    await provider.files.write({
      selector: { id: mocks.row.memory_id },
      path: "memory/concepts/travel.md",
      content: "Lisbon",
      overwrite: false,
      beforeCommit,
    });
    await provider.files.edit({
      selector: { slug: mocks.row.slug },
      path: "memory/concepts/travel.md",
      oldString: "Lisbon",
      newString: "Lisbon in October",
      beforeCommit,
    });
    const moved = await provider.files.move({
      selector: { slug: mocks.row.slug },
      path: "memory/concepts/travel.md",
      destinationPath: "memory/concepts/portugal.md",
      beforeCommit,
    });

    expect(moved).toEqual({
      from: "memory/concepts/travel.md",
      path: "memory/concepts/portugal.md",
    });
    expect(readFileSync(join(mocks.root, "memory", "concepts", "portugal.md"), "utf8")).toBe(
      "Lisbon in October",
    );
    expect(beforeCommit).toHaveBeenCalledTimes(3);

    await provider.files.delete({
      selector: { slug: mocks.row.slug },
      path: "memory/concepts/portugal.md",
      beforeCommit,
    });
    expect(beforeCommit).toHaveBeenCalledTimes(4);
  });

  it.each(["$'", "$`", "$&", "$$", "$1"])("writes %s in an edit's new text exactly as given", async (sequence) => {
    const provider = createMemorySpaceProvider();
    const selector = { id: mocks.row.memory_id };
    const beforeCommit = vi.fn();
    const newString = `a${sequence}b`;
    const single = join(mocks.root, "memory", "inbox", "single.md");
    const every = join(mocks.root, "memory", "inbox", "every.md");
    writeFileSync(single, "before\nbeacon\nafter\n");
    writeFileSync(every, "beacon\nmiddle\nbeacon\n");

    await provider.files.edit({
      selector,
      path: "memory/inbox/single.md",
      oldString: "beacon",
      newString,
      beforeCommit,
    });
    await provider.files.edit({
      selector,
      path: "memory/inbox/every.md",
      oldString: "beacon",
      newString,
      replaceAll: true,
      beforeCommit,
    });

    expect(readFileSync(single, "utf8")).toBe(`before\n${newString}\nafter\n`);
    expect(readFileSync(every, "utf8")).toBe(`${newString}\nmiddle\n${newString}\n`);
  });

  it("refuses to edit a file that is not UTF-8 and leaves it as it was", async () => {
    const provider = createMemorySpaceProvider();
    const beforeCommit = vi.fn();
    const file = join(mocks.root, "memory", "inbox", "latin1.md");
    const bytes = Buffer.from("caf\u00e9\nbeacon\n", "latin1");
    writeFileSync(file, bytes);

    for (const replaceAll of [false, true]) {
      await expect(
        provider.files.edit({
          selector: { id: mocks.row.memory_id },
          path: "memory/inbox/latin1.md",
          oldString: "beacon",
          newString: "light",
          replaceAll,
          beforeCommit,
        }),
      ).rejects.toMatchObject({
        code: "file_not_utf8",
        message: expect.stringContaining("'memory/inbox/latin1.md' was not edited"),
      });
    }

    expect(readFileSync(file).equals(bytes)).toBe(true);
    expect(beforeCommit).not.toHaveBeenCalled();
  });

  it("creates and deletes one exact directory and runs the commit guard", async () => {
    const provider = createMemorySpaceProvider();
    const beforeCommit = vi.fn();
    const concepts = join(mocks.root, "memory", "concepts");
    const directory = join(concepts, "people");
    mkdirSync(concepts, { recursive: true });

    await expect(
      provider.files.createDirectory({
        selector: { id: mocks.row.memory_id },
        path: "memory/concepts/people",
        beforeCommit,
      }),
    ).resolves.toEqual({ path: "memory/concepts/people" });
    expect(existsSync(directory)).toBe(true);

    await expect(
      provider.files.deleteDirectory({
        selector: { slug: mocks.row.slug },
        path: "memory/concepts/people",
        beforeCommit,
      }),
    ).resolves.toEqual({ path: "memory/concepts/people" });
    expect(existsSync(directory)).toBe(false);
    expect(beforeCommit).toHaveBeenCalledTimes(2);
  });

  it("inspects the target in one pass without entering nested Memory Spaces", async () => {
    const provider = createMemorySpaceProvider();
    if (!provider.files.inspect) throw new Error("workspace inspection unavailable");
    mkdirSync(join(mocks.root, "memory", "concepts", "unused", "deep"), { recursive: true });
    mkdirSync(join(mocks.root, "nested-space", "private-empty"), { recursive: true });

    const result = await provider.files.inspect({ selector: { id: mocks.row.memory_id } });

    expect(result.removableEmptyDirectories).toEqual(
      expect.arrayContaining([
        "memory/concepts/unused/deep",
        "memory/concepts/unused",
        "memory/concepts",
      ]),
    );
    expect(result.removableEmptyDirectories).not.toContain("nested-space/private-empty");
    expect(result.counts.excluded).toBe(1);
    expect(result.truncated).toBe(false);
  });

  it("requires the exact parent and rejects an existing directory path", async () => {
    const provider = createMemorySpaceProvider();
    const concepts = join(mocks.root, "memory", "concepts");
    mkdirSync(join(concepts, "existing"), { recursive: true });

    await expect(
      provider.files.createDirectory({
        selector: { slug: mocks.row.slug },
        path: "memory/missing/child",
      }),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(existsSync(join(mocks.root, "memory", "missing"))).toBe(false);

    await expect(
      provider.files.createDirectory({
        selector: { slug: mocks.row.slug },
        path: "memory/concepts/existing",
      }),
    ).rejects.toThrow("workspace_path_exists");
  });

  it("rejects creation when the parent identity changes during the commit guard", async () => {
    const provider = createMemorySpaceProvider();
    const parent = join(mocks.root, "memory", "concepts", "parent");
    const displacedParent = join(mocks.root, "memory", "concepts", "displaced-parent");
    const target = join(parent, "child");
    mkdirSync(parent, { recursive: true });
    const beforeCommit = vi.fn(() => {
      renameSync(parent, displacedParent);
      mkdirSync(parent);
    });

    await expect(
      provider.files.createDirectory({
        selector: { slug: mocks.row.slug },
        path: "memory/concepts/parent/child",
        beforeCommit,
      }),
    ).rejects.toThrow("workspace_directory_parent_changed");
    expect(beforeCommit).toHaveBeenCalledOnce();
    expect(existsSync(target)).toBe(false);
    expect(existsSync(join(displacedParent, "child"))).toBe(false);
  });

  it("rejects deletion of a non-empty directory before the commit guard", async () => {
    const provider = createMemorySpaceProvider();
    const beforeCommit = vi.fn();
    const directory = join(mocks.root, "memory", "concepts", "occupied");
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "note.md"), "keep");

    await expect(
      provider.files.deleteDirectory({
        selector: { slug: mocks.row.slug },
        path: "memory/concepts/occupied",
        beforeCommit,
      }),
    ).rejects.toThrow("workspace_directory_not_empty");
    expect(beforeCommit).not.toHaveBeenCalled();
    expect(existsSync(directory)).toBe(true);
  });

  it("rechecks directory emptiness after the commit guard", async () => {
    const provider = createMemorySpaceProvider();
    const directory = join(mocks.root, "memory", "concepts", "raced");
    const racedFile = join(directory, "late.md");
    mkdirSync(directory, { recursive: true });
    const beforeCommit = vi.fn(() => writeFileSync(racedFile, "arrived during commit"));

    await expect(
      provider.files.deleteDirectory({
        selector: { slug: mocks.row.slug },
        path: "memory/concepts/raced",
        beforeCommit,
      }),
    ).rejects.toThrow("workspace_directory_not_empty");
    expect(beforeCommit).toHaveBeenCalledOnce();
    expect(readFileSync(racedFile, "utf8")).toBe("arrived during commit");
  });

  it("refuses directory creation and deletion through symlinks or junctions", async () => {
    const provider = createMemorySpaceProvider();
    const concepts = join(mocks.root, "memory", "concepts");
    const outside = join(mocks.workspaceRoot, "outside-directories");
    const alias = join(concepts, "outside-directory");
    mkdirSync(concepts, { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, alias, process.platform === "win32" ? "junction" : "dir");

    await expect(
      provider.files.createDirectory({
        selector: { slug: mocks.row.slug },
        path: "memory/concepts/outside-directory/escaped",
      }),
    ).rejects.toThrow("invalid_workspace_path");
    expect(existsSync(join(outside, "escaped"))).toBe(false);

    await expect(
      provider.files.deleteDirectory({
        selector: { slug: mocks.row.slug },
        path: "memory/concepts/outside-directory",
      }),
    ).rejects.toThrow("invalid_workspace_path");
    expect(existsSync(outside)).toBe(true);
  });

  it("serialises competing organize-once manifest guards through commit", async () => {
    const provider = createMemorySpaceProvider();
    const manifestPath = "memory/user/.organized.json";
    mkdirSync(join(mocks.root, "memory", "user"), { recursive: true });
    writeFileSync(join(mocks.root, manifestPath), JSON.stringify(["user/settled.md"]));
    writeFileSync(join(mocks.root, "memory", "user", "a.md"), "a");
    writeFileSync(join(mocks.root, "memory", "user", "b.md"), "b");
    const current = await provider.getSnapshot({ id: mocks.row.memory_id });
    if (!current) throw new Error("missing Memory Space snapshot");
    const target = {
      slug: current.slug,
      sessionKey: "agent:engram:sleep:travel-memory:manifest-race",
      targetBinding: targetBindingFromMemorySpaceSnapshot(current),
      pendingSnapshot: ["zone:user:user/a.md", "zone:user:user/b.md"],
    };
    const contentA = JSON.stringify(["user/settled.md", "user/a.md"]);
    const contentB = JSON.stringify(["user/settled.md", "user/b.md"]);
    const guardedWrite = (content: string) =>
      provider.files.write({
        selector: { id: current.id },
        path: manifestPath,
        content,
        beforeCommit: () =>
          assertEngramManifestWriteIsMonotonic(target, mocks.root, manifestPath, content),
      });

    const results = await Promise.allSettled([guardedWrite(contentA), guardedWrite(contentB)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected).toMatchObject({
      status: "rejected",
      reason: expect.objectContaining({ message: "engram_manifest_history_removal" }),
    });
    const manifest = JSON.parse(readFileSync(join(mocks.root, manifestPath), "utf8"));
    expect(manifest).toHaveLength(2);
    expect([contentA, contentB]).toContain(JSON.stringify(manifest));
  });

  it("lists the instance's own spaces from the one registry, each with its provider, and never a connected one, so Engram sleeps exactly them", async () => {
    const { saveConnectedMemorySpace } = await import("../../runtime/src/memory-space-registry/store.js");
    const { keptInOrderHere } = await import("../../runtime/src/memory-providers/sleep.js");
    saveConnectedMemorySpace({
      provider: "fold-cloud",
      spaceId: "launch-notes",
      title: "Launch notes",
      account: "fold-cloud:1",
      indexSource: "manual-fold:launch-notes",
    });

    const spaces = await createMemorySpaceProvider().listSpaces();
    expect(spaces.map((space) => space.id)).toEqual([mocks.row.memory_id]);
    expect(spaces[0]?.provider).toBe("fold-community");
    expect(spaces.filter(keptInOrderHere).map((space) => space.slug)).toEqual(["travel-memory"]);
  });

  it("seeds sleep from the Space's own settings, not the registry mirror an emergency trigger pins off", async () => {
    // tenant-1a2b3c4e still carries the 2026-07-21 memory_sleep_emergency_disable
    // trigger, so every registry row reads sleep_enabled 0 while the Space's
    // settings.json says what its create asked for.
    mocks.row.sleep_enabled = false;
    try {
      expect(await createMemorySpaceProvider().listSpaces()).toEqual([
        expect.objectContaining({
          slug: "travel-memory",
          legacySleep: expect.objectContaining({ enabled: true, faultReason: null }),
        }),
      ]);
    } finally {
      mocks.row.sleep_enabled = true;
    }
  });

  it("fails closed per space when strict legacy settings cannot be read", async () => {
    mocks.settingsError = new Error("engram_sleep_settings_unsafe");

    expect(await createMemorySpaceProvider().listSpaces()).toEqual([
      expect.objectContaining({
        slug: "travel-memory",
        legacySleep: expect.objectContaining({
          enabled: false,
          faultReason: "engram_sleep_settings_unsafe",
        }),
      }),
    ]);
  });

  it("exposes structured classifications for certainly local provider faults", async () => {
    const provider = createMemorySpaceProvider();
    mocks.settingsError = new Error("engram_sleep_settings_invalid_json");

    await expect(provider.getSnapshot({ slug: mocks.row.slug })).rejects.toMatchObject({
      name: "MemorySpacePermanentFaultError",
      engramFailure: {
        scope: "memory_space",
        permanence: "permanent",
        category: "configuration",
        code: "memory_settings_invalid",
        reason: expect.any(String),
        remediation: expect.any(String),
      },
    });

    mocks.settingsError = null;
    mocks.foldSourceId = null;
    await expect(provider.getSnapshot({ slug: mocks.row.slug })).rejects.toMatchObject({
      name: "MemorySpacePermanentFaultError",
      engramFailure: {
        scope: "memory_space",
        permanence: "permanent",
        category: "fold",
        code: "memory_fold_source_missing",
        reason: expect.any(String),
        remediation: expect.any(String),
      },
    });

    mocks.foldSourceId = "fold:travel-memory-fold";
    rmSync(mocks.root, { recursive: true, force: true });
    await expect(provider.getSnapshot({ slug: mocks.row.slug })).rejects.toMatchObject({
      name: "MemorySpacePermanentFaultError",
      engramFailure: {
        scope: "memory_space",
        permanence: "permanent",
        category: "target_access",
        code: "memory_space_root_missing",
        reason: expect.any(String),
        remediation: expect.any(String),
      },
    });
  });

  it("classifies an unresolvable registered root as a per-space fault, not a global failure", async () => {
    const provider = createMemorySpaceProvider();
    mocks.nestedRootsError = new Error("memory_system_physical_root_unavailable");

    await expect(provider.getSnapshot({ slug: mocks.row.slug })).rejects.toMatchObject({
      name: "MemorySpacePermanentFaultError",
      engramFailure: {
        scope: "memory_space",
        permanence: "permanent",
        category: "target_access",
        code: "memory_space_root_missing",
        reason: expect.any(String),
        remediation: expect.any(String),
      },
    });

    mocks.nestedRootsError = new Error("memory_system_physical_root_ambiguous:holiday-memory");
    await expect(provider.getSnapshot({ slug: mocks.row.slug })).rejects.toMatchObject({
      name: "MemorySpacePermanentFaultError",
      engramFailure: {
        scope: "memory_space",
        permanence: "permanent",
        category: "configuration",
        code: "memory_space_root_ambiguous",
        reason: expect.stringContaining("holiday-memory"),
        remediation: expect.any(String),
      },
    });
  });

  // Issue #342 was a token the classifier did not know about: it escaped
  // unclassified, counted against the GLOBAL Engram circuit and safety-locked
  // every Memory Space on a live tenant for three weeks. The same shape then
  // turned up twice more. This guard reads the source rather than a hand-kept
  // list, so a NEW machine code cannot be added without someone deciding which
  // side of the line it belongs on.
  //
  // Adding a token here is a real decision, not a formality:
  //   - permanent and specific to ONE Space (bad layout, missing root, unsafe
  //     contract) -> classify it in permanentTargetFaultDetails
  //   - transient, or not a property of the Space at all (a failed read, a
  //     registration-time conflict, a file-operation error) -> add it below
  //     with the reason, and it stays global
  const INTENTIONALLY_UNCLASSIFIED = new Map([
    // A read that failed is not a permanent property of the Space. Disabling a
    // Space on one EACCES/EIO would be wrong; these must stay retryable. They
    // are classified per-space and transient instead (the tests after this
    // one), unless their cause is one the machine produces (EIO, EMFILE,
    // ENFILE, ENOMEM, ENOSPC, ESTALE), which stays global.
    ["engram_pending_inbox_entry_unreadable", "transient read failure"],
    ["engram_pending_inbox_unreadable", "transient read failure"],
    ["engram_pending_manifest_unreadable", "transient read failure"],
    ["engram_pending_zone_unreadable", "transient read failure"],
    ["engram_sleep_contract_unreadable", "transient read failure"],
    ["engram_sleep_settings_unreadable", "transient read failure"],
    // Raised by registerMemorySystem at registration time, never from a
    // snapshot, so it never reaches the coordinator as a run fault.
    ["memory_system_physical_root_conflict", "registration-time validation"],
    ["memory_system_root_is_link", "registration-time validation"],
    ["memory_system_slug_is_a_registry_id", "registration-time validation"],
    // Internal marker thrown inside physicalMemorySystemRoot's own try block.
    // Its catch converts it to memory_system_physical_root_unavailable, so it
    // never escapes to a caller.
    ["not_directory", "never escapes its own catch"],
    // File-operation and lookup errors from the files API. They answer one
    // request; they say nothing about the Space's health.
    ["memory_recall_root_missing", "file-operation error"],
    ["memory_space_edit_noop", "file-operation error"],
    ["memory_space_edit_old_string_empty", "file-operation error"],
    ["memory_space_edit_old_string_not_found", "file-operation error"],
    ["memory_space_edit_old_string_not_unique", "file-operation error"],
    ["memory_space_not_found", "lookup error"],
    ["memory_space_path_belongs_to_nested_space", "file-operation error"],
  ]);

  it("classifies every machine code the Memory Space path can throw, or explicitly does not", async () => {
    // Repo-relative, one entry per file: the registry is the runtime's since
    // chunk 08 moved it, while the provider is still in the plugin. A shared
    // "plugin/src" root here would read a file that no longer exists and this
    // suite would fail for the wrong reason.
    const sources = [
      "runtime/src/knowledge/memory-systems.ts",
      "runtime/src/knowledge/memory-space-provider.ts",
    ].map((file) => readFileSync(join(import.meta.dirname, "..", "..", file), "utf8"));
    // `throw new Error("token")` / `throw new Error(`token:${detail}`)`. Machine
    // codes are snake_case with no spaces; prose messages are ignored.
    const tokens = new Set<string>();
    for (const source of sources) {
      for (const match of source.matchAll(/throw new Error\(\s*[`"]([a-z][a-z0-9_]{6,})[`":]/g)) {
        tokens.add(match[1]);
      }
    }
    expect(tokens.size).toBeGreaterThan(15);

    const provider = createMemorySpaceProvider();
    const misclassified: string[] = [];
    for (const token of tokens) {
      // Any error out of the snapshot path reaches the same boundary, and the
      // classifier keys off the leading token, so one throw site exercises them
      // all without pretending to know where each is raised.
      mocks.nestedRootsError = new Error(token);
      // getSnapshot's type admits a synchronous arm, so the result is settled
      // before the rejection is read rather than assumed to be a promise.
      const error = await Promise.resolve(provider.getSnapshot({ slug: mocks.row.slug })).then(
        () => null,
        (thrown: unknown) => thrown,
      );
      const failure = (error as { engramFailure?: { scope?: string; permanence?: string } })
        ?.engramFailure;
      const classified =
        failure?.scope === "memory_space" && failure?.permanence === "permanent";
      if (classified === INTENTIONALLY_UNCLASSIFIED.has(token)) {
        misclassified.push(
          classified
            ? `${token} is classified per-space but listed as intentionally global`
            : `${token} escapes unclassified and would count against the GLOBAL Engram circuit`,
        );
      }
    }
    mocks.nestedRootsError = null;

    expect(misclassified).toEqual([]);
  });

  // An agent with a shell in its own Space can chmod a folder there, and the
  // walk then fails with an unreadable code caused by EACCES. Unclassified, one
  // agent could stop sleep for every Space through the global circuit (#13).
  it.each([
    ["engram_pending_zone_unreadable:user", "EACCES"],
    ["engram_pending_inbox_unreadable", "EACCES"],
    ["engram_pending_inbox_entry_unreadable:note.md", "EPERM"],
    ["engram_pending_manifest_unreadable:user", "EACCES"],
    ["engram_sleep_contract_unreadable:READ.md", "EACCES"],
    ["engram_sleep_settings_unreadable", "EACCES"],
    ["engram_pending_zone_unreadable:user", "ENAMETOOLONG"],
  ])("classifies %s caused by %s as a transient fault of that Space", async (token, cause) => {
    const provider = createMemorySpaceProvider();
    mocks.nestedRootsError = new Error(token, { cause: Object.assign(new Error(cause), { code: cause }) });

    await expect(provider.getSnapshot({ slug: mocks.row.slug })).rejects.toMatchObject({
      name: "MemorySpaceTransientFaultError",
      engramFailure: {
        scope: "memory_space",
        permanence: "transient",
        category: "target_access",
        code: "memory_space_unreadable",
        reason: expect.stringContaining(cause),
        remediation: expect.any(String),
      },
    });
    mocks.nestedRootsError = null;
  });

  // The list of causes an agent can produce kept proving short (#13): a socket
  // in place of a file (ENXIO), a write lease held on one (EAGAIN), a sparse
  // file over the read limit (EFBIG), a string too long to decode, an error with
  // no code at all. So every cause is the Space's unless it is the machine's.
  it.each([
    ["engram_sleep_settings_unreadable", "ENXIO"],
    ["engram_sleep_settings_unreadable", "EAGAIN"],
    ["engram_sleep_contract_unreadable:WRITE.md", "EFBIG"],
    ["engram_pending_manifest_unreadable:user", "ERR_STRING_TOO_LONG"],
    ["engram_pending_zone_unreadable:user", "EINVAL"],
    ["engram_pending_inbox_entry_unreadable:note.md", "ERR_MEMORY_SPACE_FILE_CHANGED"],
  ])("classifies %s caused by %s as a transient fault of that Space too", async (token, cause) => {
    const provider = createMemorySpaceProvider();
    mocks.nestedRootsError = new Error(token, {
      cause: Object.assign(new Error(cause), { code: cause }),
    });

    await expect(provider.getSnapshot({ slug: mocks.row.slug })).rejects.toMatchObject({
      name: "MemorySpaceTransientFaultError",
      engramFailure: {
        scope: "memory_space",
        permanence: "transient",
        code: "memory_space_unreadable",
      },
    });
    mocks.nestedRootsError = null;
  });

  it.each([
    ["with a cause that has no code", new Error("engram_sleep_settings_unreadable", { cause: new Error("no code") })],
    ["with no cause", new Error("engram_pending_inbox_entry_unreadable:note.md")],
  ])("classifies an unreadable code %s as a transient fault of that Space", async (_label, error) => {
    const provider = createMemorySpaceProvider();
    mocks.nestedRootsError = error;

    await expect(provider.getSnapshot({ slug: mocks.row.slug })).rejects.toMatchObject({
      name: "MemorySpaceTransientFaultError",
      engramFailure: {
        scope: "memory_space",
        permanence: "transient",
        code: "memory_space_unreadable",
      },
    });
    mocks.nestedRootsError = null;
  });

  // An agent can swap its own Space root (`<agent-ws>/memory`) for a link, and
  // every reader then refuses the root under its own code; the operator is told
  // once what is wrong, as a fault of that Space alone (#13).
  it.each([
    new Error("engram_sleep_settings_unsafe"),
    new Error("engram_sleep_contract_unsafe:READ.md"),
    new Error("memory_system_physical_root_ambiguous:victim-memory"),
  ])("names a registered root that is itself a link as that Space's permanent fault: $message", async (error) => {
    const provider = createMemorySpaceProvider();
    mocks.rootIsLink = true;
    mocks.settingsError = error;

    await expect(provider.getSnapshot({ slug: mocks.row.slug })).rejects.toMatchObject({
      name: "MemorySpacePermanentFaultError",
      engramFailure: {
        scope: "memory_space",
        permanence: "permanent",
        category: "target_access",
        code: "memory_space_root_link",
        reason: expect.stringContaining(mocks.row.slug),
      },
    });
  });

  it.each(["EIO", "EMFILE", "ENFILE", "ENOMEM", "ENOSPC", "ESTALE"])(
    "leaves an unreadable code caused by %s to the global path",
    async (cause) => {
      const provider = createMemorySpaceProvider();
      const error = new Error("engram_pending_zone_unreadable:user", {
        cause: Object.assign(new Error(cause), { code: cause }),
      });
      mocks.nestedRootsError = error;

      await expect(provider.getSnapshot({ slug: mocks.row.slug })).rejects.toBe(error);
      expect(error).not.toHaveProperty("engramFailure");
      mocks.nestedRootsError = null;
    },
  );

  it("leaves an unknown ENOENT read error unclassified while the root still exists", async () => {
    const transientReadError = Object.assign(new Error("temporary settings read failure"), {
      code: "ENOENT",
    });
    mocks.settingsError = transientReadError;

    await expect(createMemorySpaceProvider().getSnapshot({ slug: mocks.row.slug })).rejects.toBe(
      transientReadError,
    );
    expect(transientReadError).not.toHaveProperty("engramFailure");
  });

  it("refuses reads and writes into a nested Memory Space", async () => {
    const provider = createMemorySpaceProvider();
    mkdirSync(join(mocks.root, "nested-space"), { recursive: true });
    writeFileSync(join(mocks.root, "nested-space", "private.md"), "nested");

    await expect(
      provider.files.read({
        selector: { slug: mocks.row.slug },
        path: "nested-space/private.md",
      }),
    ).rejects.toThrow("memory_space_path_belongs_to_nested_space");
    await expect(
      provider.files.write({
        selector: { slug: mocks.row.slug },
        path: "nested-space/new.md",
        content: "blocked",
      }),
    ).rejects.toThrow("memory_space_path_belongs_to_nested_space");
  });

  it("refuses reads through file symlinks, directory symlinks and Windows junctions", async () => {
    const provider = createMemorySpaceProvider();
    const concepts = join(mocks.root, "memory", "concepts");
    const outside = join(mocks.workspaceRoot, "outside-memory");
    mkdirSync(concepts, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.md"), "outside secret");
    symlinkSync(
      outside,
      join(concepts, "outside-directory"),
      process.platform === "win32" ? "junction" : "dir",
    );

    await expect(
      provider.files.read({
        selector: { slug: mocks.row.slug },
        path: "memory/concepts/outside-directory/secret.md",
      }),
    ).rejects.toThrow("invalid_workspace_path");

    if (process.platform !== "win32") {
      symlinkSync(join(outside, "secret.md"), join(concepts, "outside-file.md"), "file");
      await expect(
        provider.files.read({
          selector: { slug: mocks.row.slug },
          path: "memory/concepts/outside-file.md",
        }),
      ).rejects.toThrow("invalid_workspace_path");
    }
  });

  it("refuses mutation escapes even when no commit guard is supplied", async () => {
    const provider = createMemorySpaceProvider();
    const concepts = join(mocks.root, "memory", "concepts");
    const outside = join(mocks.workspaceRoot, "outside-mutation");
    mkdirSync(concepts, { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(
      outside,
      join(concepts, "outside-directory"),
      process.platform === "win32" ? "junction" : "dir",
    );

    await expect(
      provider.files.write({
        selector: { slug: mocks.row.slug },
        path: "memory/concepts/outside-directory/escaped.md",
        content: "must not land",
      }),
    ).rejects.toThrow("invalid_workspace_path");
    expect(existsSync(join(outside, "escaped.md"))).toBe(false);
  });

  it("registers and unregisters through the neutral runtime", async () => {
    const service = createMemorySpaceProviderService({
      runtime: { memorySpaces: { registerProvider: mocks.registerProvider } },
      logger: { info: vi.fn() },
    } as never);

    await service.start();
    expect(mocks.registerProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        listSpaces: expect.any(Function),
        getSnapshot: expect.any(Function),
        maintainBaseline: expect.any(Function),
        files: expect.any(Object),
      }),
    );
    await service.stop();
    expect(mocks.unregister).toHaveBeenCalledOnce();
  });
});
