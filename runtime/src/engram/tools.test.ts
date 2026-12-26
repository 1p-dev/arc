import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  leaseActive: true,
  revokeOnAssert: 0,
  assertCount: 0,
  committed: [] as string[],
  coordinator: {
    beginOperation: vi.fn(),
    assertOperationActive: vi.fn(),
    endOperation: vi.fn(),
    completeSleep: vi.fn(),
  },
  provider: {
    listSpaces: vi.fn(),
    getSnapshot: vi.fn(),
    searchContext: vi.fn(),
    files: {
      inspect: vi.fn(),
      list: vi.fn(),
      search: vi.fn(),
      read: vi.fn(),
      write: vi.fn(),
      edit: vi.fn(),
      move: vi.fn(),
      delete: vi.fn(),
      createDirectory: vi.fn(),
      deleteDirectory: vi.fn(),
    },
  },
}));

import { MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY, type MemorySpaceSnapshot } from "../memory-spaces/provider.js";
import { createEngramFoldSearchTool } from "./context-search-tool.js";
import { createEngramSleepCompleteTool } from "./control-tools.js";
import type { EngramTargetBinding } from "./types.js";
import {
  createEngramWorkspaceCreateDirectoryTool,
  createEngramWorkspaceDeleteDirectoryTool,
  createEngramWorkspaceDeleteFileTool,
  createEngramWorkspaceEditFileTool,
  createEngramWorkspaceInspectTool,
  createEngramWorkspaceListFilesTool,
  createEngramWorkspaceMoveFileTool,
  createEngramWorkspaceReadFileTool,
  createEngramWorkspaceSearchTool,
  createEngramWorkspaceWriteFileTool,
} from "./workspace-tools.js";

const dependencies = {
  getCoordinator: () => mocks.coordinator as never,
  getProvider: () => mocks.provider as never,
};

const SESSION_KEY = "agent:engram:sleep:active-memory:queue-1";

function snapshot(id = "memory-id", slug = "active-memory"): MemorySpaceSnapshot {
  return {
    id,
    slug,
    title: slug,
    kind: "shared",
    ownerAgentId: null,
    audience: "internal",
    purpose: null,
    summary: null,
    categories: [],
    projectAssociations: [],
    globallyAvailable: false,
    createdAt: "2026-07-21T00:00:00.000Z",
    identity: { id, bindingVersion: 1, rootFingerprint: `fingerprint:${id}` },
    workspace: { id: "workspace-id", basePath: slug, canonicalRoot: `/memory/${slug}` },
    layout: "two-zone",
    indexedRoot: "memory",
    nestedRoots: ["memory/nested"],
    zones: [
      { path: "inbox", policy: "curated", mount: null },
      { path: "concepts", policy: "curated", mount: null },
      { path: "archive", policy: "untouched", mount: null },
    ],
    contracts: {
      readme: "# Active memory\n",
      summary: "Active memory summary.\n",
      read: "read",
      write: "write",
      notes: null,
      writeSkill: null,
    },
    fold: {
      sourceId: `fold:${slug}`,
      projectSlug: slug,
      projectId: `fold-id:${id}`,
      endpointUrl: "https://fold.invalid",
    },
    pending: {
      hasWork: true,
      inboxPath: "memory/inbox",
      inboxFiles: 1,
      inboxEntries: [{ name: "pending.md", sizeBytes: 128 }],
      organizeOnce: [],
      pendingKeys: ["inbox:pending.md"],
    },
  };
}

function binding(value: MemorySpaceSnapshot): EngramTargetBinding {
  return {
    memoryId: value.id,
    bindingVersion: value.identity.bindingVersion,
    rootFingerprint: value.identity.rootFingerprint,
    workspaceId: value.workspace.id,
    basePath: value.workspace.basePath,
    foldSourceId: value.fold.sourceId,
    foldProjectSlug: value.fold.projectSlug,
    foldProjectId: value.fold.projectId,
    foldEndpointUrl: value.fold.endpointUrl,
    layout: value.layout,
    indexedRoot: value.indexedRoot,
    excludedRoots: [...value.nestedRoots],
    zones: value.zones.map((zone) => ({
      path: zone.path,
      policy: zone.mount ? "untouched" : zone.policy,
    })),
  };
}

function payload(result: { details?: unknown }): Record<string, unknown> {
  return result.details as Record<string, unknown>;
}

async function commit(input: { beforeCommit?: () => PromiseLike<void> | void }, name: string) {
  await input.beforeCommit?.();
  mocks.committed.push(name);
}

describe("native Engram tools", () => {
  const active = snapshot();
  const cross = snapshot("cross-id", "cross-memory");

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.leaseActive = true;
    mocks.revokeOnAssert = 0;
    mocks.assertCount = 0;
    mocks.committed.length = 0;
    mocks.coordinator.beginOperation.mockResolvedValue({
      id: "lease-1",
      target: {
        slug: active.slug,
        sessionKey: SESSION_KEY,
        targetBinding: binding(active),
        pendingSnapshot: [...active.pending.pendingKeys],
      },
    });
    mocks.coordinator.assertOperationActive.mockImplementation(async () => {
      mocks.assertCount += 1;
      if (!mocks.leaseActive || mocks.assertCount === mocks.revokeOnAssert) {
        throw new Error("engram_operation_lease_revoked");
      }
    });
    mocks.coordinator.endOperation.mockResolvedValue(undefined);
    mocks.provider.listSpaces.mockResolvedValue([active, cross]);
    mocks.provider.getSnapshot.mockImplementation(async (selector: { id?: string; slug?: string }) => {
      if (selector.id === active.id || selector.slug === active.slug) {
        return active;
      }
      if (selector.id === cross.id || selector.slug === cross.slug) {
        return cross;
      }
      return null;
    });
    mocks.provider.searchContext.mockResolvedValue({ text: "cross result", hits: [] });
    mocks.provider.files.inspect.mockResolvedValue({
      path: "",
      counts: {
        entries: 12,
        files: 3,
        directories: 9,
        symbolicLinks: 0,
        other: 0,
        hidden: 0,
        excluded: 0,
        unreadable: 0,
        removableEmptyDirectories: 5,
      },
      removableEmptyDirectories: [
        "memory/concepts/old/deep",
        "memory/concepts/old",
        "memory/archive/empty",
        "memory/inbox",
        "system/unused",
      ],
      truncated: false,
      emptyDirectoriesTruncated: false,
      limits: { maxEntries: 20_000, maxEmptyDirectories: 250 },
    });
    mocks.provider.files.read.mockImplementation(async ({ path }: { path: string }) => {
      if (path.startsWith("memory/nested/")) {
        throw new Error("memory_space_path_belongs_to_nested_space");
      }
      return {
        path,
        fileName: "fact.md",
        mimeType: "text/markdown",
        size: 4,
        encoding: "utf-8",
        content: "fact",
      };
    });
    mocks.provider.files.write.mockImplementation(
      async (input: { path: string; content: string; beforeCommit?: () => PromiseLike<void> | void }) => {
        if (input.path.includes("/link/")) {
          throw new Error("invalid_workspace_path");
        }
        await commit(input, "write");
        return { path: input.path, size: input.content.length };
      },
    );
    mocks.provider.files.edit.mockImplementation(
      async (input: { path: string; beforeCommit?: () => PromiseLike<void> | void }) => {
        await commit(input, "edit");
        return { path: input.path, size: 7, replacements: 1 };
      },
    );
    mocks.provider.files.move.mockImplementation(
      async (input: { path: string; destinationPath: string; beforeCommit?: () => PromiseLike<void> | void }) => {
        await commit(input, "move");
        return { from: input.path, path: input.destinationPath };
      },
    );
    mocks.provider.files.delete.mockImplementation(
      async (input: { path: string; beforeCommit?: () => PromiseLike<void> | void }) => {
        await commit(input, "delete");
        return { path: input.path };
      },
    );
    mocks.provider.files.createDirectory.mockImplementation(
      async (input: { path: string; beforeCommit?: () => PromiseLike<void> | void }) => {
        await commit(input, "create-directory");
        return { path: input.path };
      },
    );
    mocks.provider.files.deleteDirectory.mockImplementation(
      async (input: { path: string; beforeCommit?: () => PromiseLike<void> | void }) => {
        await commit(input, "delete-directory");
        return { path: input.path };
      },
    );
  });

  it("defaults Fold search to the active Memory Space", async () => {
    const tool = createEngramFoldSearchTool({ agentId: "engram", sessionKey: SESSION_KEY }, dependencies);

    await tool.execute("search", { query: "future recall cues" });

    expect(mocks.provider.listSpaces).not.toHaveBeenCalled();
    expect(mocks.provider.searchContext).toHaveBeenCalledWith(
      { id: active.id },
      { query: "future recall cues", limit: 5 },
    );
  });

  it("searches a cross-memory Fold source by durable ID without loading its full snapshot", async () => {
    mocks.provider.getSnapshot.mockImplementation(async (selector: { id?: string; slug?: string }) => {
      if (selector.slug === cross.slug) {
        throw new Error("engram_sleep_contract_unsafe:WRITE.md");
      }
      if (selector.id === active.id || selector.slug === active.slug) {
        return active;
      }
      return null;
    });
    const tool = createEngramFoldSearchTool({ agentId: "engram", sessionKey: SESSION_KEY }, dependencies);
    const result = await tool.execute("search", {
      query: "legal precedent",
      memory_space: cross.slug,
    });

    expect(tool.name).toBe("fold_search");
    expect(tool.description).toContain("Fold semantic search");
    expect(tool.description).toContain("working summary");
    expect(tool.description).toContain("distinct durable subjects");
    expect(tool.description).toContain("first discovery tool");
    expect(tool.description).toContain("omit memory_space");
    expect(tool.description).toContain("likely future recall cues");
    expect(tool.description).toContain("related notes may share a search");
    expect(tool.description).toContain("Only intact large-source deposits are exempt");
    expect(result.content[0]).toMatchObject({ text: "cross result" });
    expect(mocks.provider.listSpaces).toHaveBeenCalledTimes(1);
    expect(mocks.provider.getSnapshot).not.toHaveBeenCalledWith({ slug: cross.slug });
    expect(mocks.provider.searchContext).toHaveBeenCalledWith(
      { id: cross.id },
      expect.objectContaining({ query: "legal precedent", limit: 5 }),
    );
    expect(mocks.coordinator.beginOperation).toHaveBeenCalledWith({
      agentId: "engram",
      sessionKey: SESSION_KEY,
    });
    expect(mocks.coordinator.endOperation).toHaveBeenCalledWith("lease-1");
  });

  it("reserves bounded workspace discovery for exact or cleanup queries", () => {
    const caller = { agentId: "engram", sessionKey: SESSION_KEY };
    const list = createEngramWorkspaceListFilesTool(caller, dependencies);
    const search = createEngramWorkspaceSearchTool(caller, dependencies);
    const inspect = createEngramWorkspaceInspectTool({ agentId: "engram", sessionKey: SESSION_KEY }, dependencies);

    expect(list.description).toContain("Rarely list");
    expect(list.description).toContain("one exact directory whose path is already known");
    expect(list.description).toContain("non-recursive");
    expect(list.description).toContain("never use repeated calls");
    const parameters = list.parameters as {
      properties: { path: { description?: string } };
    };
    expect(parameters.properties.path.description).toContain("Omit only to list the root once");
    expect(search.description).toContain("exact string or filename");
    expect(search.description).toContain("not taxonomy discovery");
    expect(inspect.description).toContain("mainly for cleanup");
    expect(inspect.description).toContain("Do not run it as the ordinary note-filing prelude");
  });

  it("answers an edit of a file that is not UTF-8 with its own code and sentence", async () => {
    mocks.provider.files.edit.mockRejectedValueOnce(
      Object.assign(new Error("'memory/a.md' was not edited"), { code: "file_not_utf8" }),
    );
    const result = await createEngramWorkspaceEditFileTool(
      { agentId: "engram", sessionKey: SESSION_KEY },
      dependencies,
    ).execute("edit", { path: "memory/concepts/fact.md", old_string: "fact", new_string: "updated" });
    expect(payload(result)).toEqual({ error: "file_not_utf8", message: "'memory/a.md' was not edited" });
  });

  it("routes read and every file mutation through the ID-scoped provider boundary", async () => {
    const caller = { agentId: "engram", sessionKey: SESSION_KEY };
    const read = await createEngramWorkspaceReadFileTool(caller, dependencies).execute("read", {
      path: "memory/concepts/fact.md",
    });
    const write = await createEngramWorkspaceWriteFileTool(caller, dependencies).execute("write", {
      path: "memory/concepts/new.md",
      content: "new",
    });
    const edit = await createEngramWorkspaceEditFileTool(caller, dependencies).execute("edit", {
      path: "memory/concepts/fact.md",
      old_string: "fact",
      new_string: "updated",
    });
    const move = await createEngramWorkspaceMoveFileTool(caller, dependencies).execute("move", {
      path: "memory/concepts/new.md",
      destinationPath: "memory/concepts/moved.md",
    });
    const deleted = await createEngramWorkspaceDeleteFileTool(caller, dependencies).execute("delete", {
      path: "memory/concepts/moved.md",
    });
    const createdDirectory = await createEngramWorkspaceCreateDirectoryTool(caller, dependencies).execute(
      "create-directory",
      { path: "memory/concepts/new-topic" },
    );
    const deletedDirectory = await createEngramWorkspaceDeleteDirectoryTool(caller, dependencies).execute(
      "delete-directory",
      { path: "memory/concepts/new-topic" },
    );

    for (const result of [read, write, edit, move, deleted, createdDirectory, deletedDirectory]) {
      expect(payload(result)).toHaveProperty("result");
    }
    expect(mocks.committed).toEqual(["write", "edit", "move", "delete", "create-directory", "delete-directory"]);
    for (const method of [
      mocks.provider.files.read,
      mocks.provider.files.write,
      mocks.provider.files.edit,
      mocks.provider.files.move,
      mocks.provider.files.delete,
      mocks.provider.files.createDirectory,
      mocks.provider.files.deleteDirectory,
    ]) {
      expect(method).toHaveBeenCalledWith(expect.objectContaining({ selector: { id: active.id } }));
    }
    expect(mocks.coordinator.endOperation).toHaveBeenCalledTimes(7);
  });

  it("inspects the tree once and returns only policy-removable empty directories", async () => {
    const result = await createEngramWorkspaceInspectTool(
      { agentId: "engram", sessionKey: SESSION_KEY },
      dependencies,
    ).execute("inspect", {});

    expect(mocks.provider.files.inspect).toHaveBeenCalledOnce();
    expect(mocks.provider.files.inspect).toHaveBeenCalledWith({ selector: { id: active.id } });
    expect(payload(result)).toMatchObject({
      result: {
        counts: { entries: 12 },
        emptyDirectoriesObserved: 5,
        removableEmptyDirectories: ["memory/concepts/old/deep", "memory/concepts/old"],
        reportedCandidatesExcludedByPolicy: 3,
        truncated: false,
      },
    });
    expect(mocks.coordinator.endOperation).toHaveBeenCalledWith("lease-1");
  });

  it("reports stale root-level Engram directories as removable during cleanup", async () => {
    mocks.coordinator.beginOperation.mockResolvedValueOnce({
      id: "lease-cleanup",
      target: {
        slug: active.slug,
        sessionKey: SESSION_KEY,
        targetBinding: binding(active),
        pendingSnapshot: [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY],
      },
    });
    mocks.provider.files.inspect.mockResolvedValueOnce({
      path: "",
      counts: {
        entries: 4,
        files: 0,
        directories: 4,
        symbolicLinks: 0,
        other: 0,
        hidden: 0,
        excluded: 0,
        unreadable: 0,
        removableEmptyDirectories: 4,
      },
      removableEmptyDirectories: [
        "engram/concepts/unused", // identity-scan-ok: synthetic empty-directory test fixture
        "engram/concepts",
        "engram",
        "system/unused",
      ],
      truncated: false,
      emptyDirectoriesTruncated: false,
      limits: { maxEntries: 20_000, maxEmptyDirectories: 250 },
    });

    const result = await createEngramWorkspaceInspectTool(
      { agentId: "engram", sessionKey: SESSION_KEY },
      dependencies,
    ).execute("inspect", {});

    expect(payload(result)).toMatchObject({
      result: {
        removableEmptyDirectories: [
          "engram/concepts/unused", // identity-scan-ok: synthetic empty-directory test fixture
          "engram/concepts",
          "engram",
        ],
        reportedCandidatesExcludedByPolicy: 1,
      },
    });
  });

  it("rejects structural directory roots before invoking the provider", async () => {
    const caller = { agentId: "engram", sessionKey: SESSION_KEY };
    const createInbox = await createEngramWorkspaceCreateDirectoryTool(caller, dependencies).execute("create-inbox", {
      path: "memory/inbox",
    });
    const deleteIndex = await createEngramWorkspaceDeleteDirectoryTool(caller, dependencies).execute("delete-index", {
      path: "memory",
    });

    expect(payload(createInbox)).toMatchObject({
      error: "engram_target_unavailable",
      message: "engram_mutation_outside_sleep_policy:memory/inbox",
    });
    expect(payload(deleteIndex)).toMatchObject({
      error: "engram_target_unavailable",
      message: "engram_mutation_outside_sleep_policy:memory",
    });
    expect(mocks.provider.files.createDirectory).not.toHaveBeenCalled();
    expect(mocks.provider.files.deleteDirectory).not.toHaveBeenCalled();
  });

  it("refuses mutating unadmitted or new inbox files before invoking the provider", async () => {
    const caller = { agentId: "engram", sessionKey: SESSION_KEY };
    const writeDeferred = await createEngramWorkspaceWriteFileTool(caller, dependencies).execute("write-deferred", {
      path: "memory/inbox/deferred.md",
      content: "",
    });
    const writeNew = await createEngramWorkspaceWriteFileTool(caller, dependencies).execute("write-new", {
      path: "memory/inbox/new.md",
      content: "created",
    });
    const editDeferred = await createEngramWorkspaceEditFileTool(caller, dependencies).execute("edit-deferred", {
      path: "memory/inbox/deferred.md",
      old_string: "a",
      new_string: "b",
    });
    const deleteDeferred = await createEngramWorkspaceDeleteFileTool(caller, dependencies).execute("delete-deferred", {
      path: "memory/inbox/deferred.md",
    });
    const moveDeferred = await createEngramWorkspaceMoveFileTool(caller, dependencies).execute("move-deferred", {
      path: "memory/inbox/deferred.md",
      destinationPath: "memory/concepts/deferred.md",
    });
    const deleteCaseVariant = await createEngramWorkspaceDeleteFileTool(caller, dependencies).execute("delete-case", {
      path: "memory/Inbox/deferred.md",
    });
    const deleteAdmitted = await createEngramWorkspaceDeleteFileTool(caller, dependencies).execute("delete-admitted", {
      path: "memory/inbox/pending.md",
    });

    expect(payload(writeDeferred)).toMatchObject({
      error: "engram_target_unavailable",
      message: "engram_mutation_outside_sleep_policy:memory/inbox/deferred.md",
    });
    expect(payload(writeNew)).toMatchObject({
      error: "engram_target_unavailable",
      message: "engram_mutation_outside_sleep_policy:memory/inbox/new.md",
    });
    expect(payload(editDeferred)).toMatchObject({
      error: "engram_target_unavailable",
      message: "engram_mutation_outside_sleep_policy:memory/inbox/deferred.md",
    });
    expect(payload(deleteDeferred)).toMatchObject({
      error: "engram_target_unavailable",
      message: "engram_mutation_outside_sleep_policy:memory/inbox/deferred.md",
    });
    expect(payload(moveDeferred)).toMatchObject({
      error: "engram_target_unavailable",
      message: "engram_mutation_outside_sleep_policy:memory/inbox/deferred.md",
    });
    expect(payload(deleteCaseVariant)).toMatchObject({
      error: "engram_target_unavailable",
      message: "engram_mutation_outside_sleep_policy:memory/Inbox/deferred.md",
    });
    expect(payload(deleteAdmitted)).toHaveProperty("result");
    expect(mocks.provider.files.write).not.toHaveBeenCalled();
    expect(mocks.provider.files.edit).not.toHaveBeenCalled();
    expect(mocks.provider.files.delete).toHaveBeenCalledTimes(1);
    expect(mocks.provider.files.delete).toHaveBeenCalledWith(
      expect.objectContaining({ path: "memory/inbox/pending.md" }),
    );
    expect(mocks.provider.files.move).not.toHaveBeenCalled();
  });

  it("fails a deferred mutation when the coordinator revokes its lease before commit", async () => {
    mocks.revokeOnAssert = 2;
    const result = await createEngramWorkspaceWriteFileTool(
      {
        agentId: "engram",
        sessionKey: SESSION_KEY,
      },
      dependencies,
    ).execute("write", {
      path: "memory/concepts/new.md",
      content: "must not land",
    });

    expect(payload(result)).toMatchObject({
      error: "engram_target_unavailable",
      message: "engram_operation_lease_revoked",
    });
    expect(mocks.committed).toEqual([]);
    expect(mocks.coordinator.endOperation).toHaveBeenCalledWith("lease-1");
  });

  it("preserves provider-owned nested-space and physical-containment denials", async () => {
    const caller = { agentId: "engram", sessionKey: SESSION_KEY };
    const nested = await createEngramWorkspaceReadFileTool(caller, dependencies).execute("nested", {
      path: "memory/nested/secret.md",
    });
    const physicalEscape = await createEngramWorkspaceWriteFileTool(caller, dependencies).execute("escape", {
      path: "memory/concepts/link/secret.md",
      content: "must not land",
    });

    expect(payload(nested)).toMatchObject({
      error: "engram_target_unavailable",
      message: "memory_space_path_belongs_to_nested_space",
    });
    expect(payload(physicalEscape)).toMatchObject({
      error: "engram_target_unavailable",
      message: "invalid_workspace_path",
    });
    expect(mocks.committed).toEqual([]);
  });

  it("exposes and forwards a complete structured sleep failure", async () => {
    const failure = {
      scope: "memory_space",
      permanence: "permanent",
      category: "contract",
      code: "memory_contract_invalid",
      reason: "WRITE.md is invalid.",
      remediation: "Repair WRITE.md and re-enable this Memory Space.",
    };
    mocks.coordinator.completeSleep.mockResolvedValue({
      slug: "active-memory",
      status: "faulted",
      pendingBefore: 1,
      pendingAfter: null,
      message: failure.reason,
      failure,
    });
    const tool = createEngramSleepCompleteTool(
      {
        agentId: "engram",
        sessionKey: SESSION_KEY,
      },
      { getCoordinator: () => mocks.coordinator as never },
    );

    expect((tool.parameters as Record<string, unknown>).properties).toMatchObject({
      failure: {
        required: ["scope", "permanence", "category", "code", "reason", "remediation"],
      },
    });
    const result = await tool.execute("complete", { failure });

    expect(mocks.coordinator.completeSleep).toHaveBeenCalledWith({
      caller: { agentId: "engram", sessionKey: SESSION_KEY },
      toolCallId: "complete",
      failure,
    });
    expect(payload(result)).toMatchObject({ result: { status: "faulted", failure } });
  });

  it("forwards and echoes a false cleanup result on the single completion call", async () => {
    mocks.coordinator.completeSleep.mockResolvedValue({
      slug: "active-memory",
      status: "completed",
      pendingBefore: 1,
      pendingAfter: 0,
      message: "Complete.",
      cleanupCompleted: false,
    });
    const tool = createEngramSleepCompleteTool(
      { agentId: "engram", sessionKey: SESSION_KEY },
      { getCoordinator: () => mocks.coordinator as never },
    );

    expect((tool.parameters as Record<string, unknown>).properties).toMatchObject({
      cleanup_completed: { type: "boolean" },
    });
    const result = await tool.execute("complete-cleanup", { cleanup_completed: false });

    expect(mocks.coordinator.completeSleep).toHaveBeenCalledWith({
      caller: { agentId: "engram", sessionKey: SESSION_KEY },
      toolCallId: "complete-cleanup",
      cleanupCompleted: false,
    });
    expect(payload(result)).toMatchObject({
      result: { status: "completed", cleanup_completed: false },
    });
    expect(payload(result).result).not.toHaveProperty("cleanupCompleted");
  });
});
