import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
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
  settingsError: null as Error | null,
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

vi.mock("../../plugin/src/memory-systems.js", () => ({
  getMemorySystem: vi.fn((slug: string) => (slug === mocks.row.slug ? mocks.row : null)),
  listMemorySystems: vi.fn(() => [mocks.row]),
  memorySystemInboxPath: vi.fn(() => join(mocks.root, "memory", "inbox")),
  memorySystemPendingWork: vi.fn(() => ({
    hasWork: true,
    inboxFiles: 2,
    inboxEntries: ["flight.md", "hotel.md"],
    organizeOnce: [{ zone: "user", newFiles: ["user/visa.pdf"] }],
  })),
  pendingWorkSnapshot: vi.fn(() => [
    "inbox:flight.md",
    "inbox:hotel.md",
    "zone:user:user/visa.pdf",
  ]),
  readMemorySystemSleepContract: vi.fn((_root: string, file: string) => `# ${file}`),
  readOptionalMemorySystemSleepNotes: vi.fn(() => "# Engram notes"),
  readSettingsForSleep: vi.fn(() => {
    if (mocks.settingsError) throw mocks.settingsError;
    return {
      sleep: { enabled: true, threshold_files: 12, threshold_minutes: 90 },
      memory_write_skill: "memory-style-agent-history",
      zones: [
        { path: "inbox", policy: "curated" },
        { path: "user", policy: "organize-once" },
        { path: "drive", policy: "curated", mount: "google-drive" },
      ],
      space_kind: "agent",
      owner_agent_id: "travel-agent",
    };
  }),
  resolveNestedMemorySystemRoots: vi.fn(() => ["nested-space"]),
  resolveZones: vi.fn((settings: { zones: unknown[] }) => settings.zones),
}));

vi.mock("../../plugin/src/context-sources.js", () => ({
  resolveMemorySystemFoldSourceId: vi.fn(() => "fold:travel-memory-fold"),
}));

vi.mock("../../plugin/src/projects.js", () => ({
  getGlobalMemoryConnection: vi.fn(() => null),
  listProjectMemoryConnections: vi.fn(() => []),
  listProjects: vi.fn(() => []),
  listProjectsForEntity: vi.fn((kind: string) =>
    kind === "agent" ? [{ id: "testing", name: "Testing" }] : [],
  ),
}));

vi.mock("../../plugin/src/skills-sync.js", () => ({
  readCanonicalBundledSkill: mocks.readCanonicalBundledSkill,
}));

vi.mock("../../plugin/src/tools/workspace-manager.js", () => ({
  workspaceList: vi.fn(async () => [
    { id: "workspace-1", localPath: mocks.workspaceRoot },
  ]),
}));

vi.mock("../../plugin/src/tools/context-search.js", () => ({
  handleSearchWithHits: vi.fn(async () => ({
    text: "context_search: 1 result",
    hits: [{ provider: "fold", path: "events/trip.md", snippet: "Lisbon" }],
  })),
}));

import {
  createMemorySpaceProvider,
  createMemorySpaceProviderService,
} from "../../plugin/src/memory-space-provider.js";
import { assertEngramManifestWriteIsMonotonic } from "../../easyclaw/src/engram/mutation-policy.js";
import { targetBindingFromMemorySpaceSnapshot } from "../../easyclaw/src/engram/target-binding.js";

describe("Memory Space provider", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.unregister.mockReset();
    mocks.registerProvider.mockImplementation(() => mocks.unregister);
    mocks.readCanonicalBundledSkill.mockResolvedValue("File durable travel facts by subject.");
    mocks.settingsError = null;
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
        slug: "travel-memory",
        kind: "agent",
        ownerAgentId: "travel-agent",
        projectAssociations: [{ id: "testing", name: "Testing" }],
        createdAt: "2026-07-01T00:00:00.000Z",
        legacySleep: expect.objectContaining({ enabled: true, thresholdFiles: 12 }),
      }),
    ]);
    expect(snapshot).toEqual(expect.objectContaining({
      id: mocks.row.memory_id,
      layout: "two-zone",
      indexedRoot: "memory",
      nestedRoots: ["nested-space"],
      pending: {
        hasWork: true,
        inboxPath: "memory/inbox",
        inboxFiles: 2,
        inboxEntries: ["flight.md", "hotel.md"],
        organizeOnce: [{ zone: "user", newFiles: ["user/visa.pdf"] }],
        pendingKeys: [
          "inbox:flight.md",
          "inbox:hotel.md",
          "zone:user:user/visa.pdf",
        ],
      },
      contracts: {
        read: "# READ.md",
        write: "# WRITE.md",
        notes: "# Engram notes",
        writeSkill: {
          name: "memory-style-agent-history",
          body: "File durable travel facts by subject.",
        },
      },
      projectAssociations: [{ id: "testing", name: "Testing" }],
    }));
    expect(snapshot?.workspace).toEqual(expect.objectContaining({
      id: "workspace-1",
      basePath: "memory-spaces/travel-memory",
      canonicalRoot: realpathSync.native(mocks.root),
    }));
    expect(snapshot?.zones).toContainEqual({
      path: "drive",
      policy: "untouched",
      mount: "google-drive",
    });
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
    expect(readFileSync(join(mocks.root, "memory", "concepts", "portugal.md"), "utf8"))
      .toBe("Lisbon in October");
    expect(beforeCommit).toHaveBeenCalledTimes(3);

    await provider.files.delete({
      selector: { slug: mocks.row.slug },
      path: "memory/concepts/portugal.md",
      beforeCommit,
    });
    expect(beforeCommit).toHaveBeenCalledTimes(4);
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
    const guardedWrite = (content: string) => provider.files.write({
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

  it("fails closed per space when strict legacy settings cannot be read", async () => {
    mocks.settingsError = new Error("engram_sleep_settings_unsafe");

    expect(createMemorySpaceProvider().listSpaces()).toEqual([
      expect.objectContaining({
        slug: "travel-memory",
        legacySleep: expect.objectContaining({
          enabled: false,
          faultReason: "engram_sleep_settings_unsafe",
        }),
      }),
    ]);
  });

  it("refuses reads and writes into a nested Memory Space", async () => {
    const provider = createMemorySpaceProvider();
    mkdirSync(join(mocks.root, "nested-space"), { recursive: true });
    writeFileSync(join(mocks.root, "nested-space", "private.md"), "nested");

    await expect(provider.files.read({
      selector: { slug: mocks.row.slug },
      path: "nested-space/private.md",
    })).rejects.toThrow("memory_space_path_belongs_to_nested_space");
    await expect(provider.files.write({
      selector: { slug: mocks.row.slug },
      path: "nested-space/new.md",
      content: "blocked",
    })).rejects.toThrow("memory_space_path_belongs_to_nested_space");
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

    await expect(provider.files.read({
      selector: { slug: mocks.row.slug },
      path: "memory/concepts/outside-directory/secret.md",
    })).rejects.toThrow("invalid_workspace_path");

    if (process.platform !== "win32") {
      symlinkSync(join(outside, "secret.md"), join(concepts, "outside-file.md"), "file");
      await expect(provider.files.read({
        selector: { slug: mocks.row.slug },
        path: "memory/concepts/outside-file.md",
      })).rejects.toThrow("invalid_workspace_path");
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

    await expect(provider.files.write({
      selector: { slug: mocks.row.slug },
      path: "memory/concepts/outside-directory/escaped.md",
      content: "must not land",
    })).rejects.toThrow("invalid_workspace_path");
    expect(existsSync(join(outside, "escaped.md"))).toBe(false);
  });

  it("registers and unregisters through the neutral runtime", async () => {
    const service = createMemorySpaceProviderService({
      runtime: { memorySpaces: { registerProvider: mocks.registerProvider } },
      logger: { info: vi.fn() },
    } as never);

    await service.start();
    expect(mocks.registerProvider).toHaveBeenCalledWith(expect.objectContaining({
      listSpaces: expect.any(Function),
      getSnapshot: expect.any(Function),
      files: expect.any(Object),
    }));
    await service.stop();
    expect(mocks.unregister).toHaveBeenCalledOnce();
  });
});
