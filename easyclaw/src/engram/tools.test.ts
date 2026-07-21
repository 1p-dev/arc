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
  },
  provider: {
    listSpaces: vi.fn(),
    getSnapshot: vi.fn(),
    searchContext: vi.fn(),
    files: {
      list: vi.fn(),
      search: vi.fn(),
      read: vi.fn(),
      write: vi.fn(),
      edit: vi.fn(),
      move: vi.fn(),
      delete: vi.fn(),
    },
  },
}));

import type { MemorySpaceSnapshot } from "../memory-spaces/provider.js";
import { createEngramContextSearchTool } from "./context-search-tool.js";
import type { EngramTargetBinding } from "./types.js";
import {
  createEngramWorkspaceDeleteFileTool,
  createEngramWorkspaceEditFileTool,
  createEngramWorkspaceMoveFileTool,
  createEngramWorkspaceReadFileTool,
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
    contracts: { read: "read", write: "write", notes: null, writeSkill: null },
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
      inboxEntries: ["pending.md"],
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
      if (selector.id === active.id || selector.slug === active.slug) return active;
      if (selector.id === cross.id || selector.slug === cross.slug) return cross;
      return null;
    });
    mocks.provider.searchContext.mockResolvedValue({ text: "cross result", hits: [] });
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
    mocks.provider.files.write.mockImplementation(async (input: {
      path: string;
      content: string;
      beforeCommit?: () => PromiseLike<void> | void;
    }) => {
      if (input.path.includes("/link/")) throw new Error("invalid_workspace_path");
      await commit(input, "write");
      return { path: input.path, size: input.content.length };
    });
    mocks.provider.files.edit.mockImplementation(async (input: {
      path: string;
      beforeCommit?: () => PromiseLike<void> | void;
    }) => {
      await commit(input, "edit");
      return { path: input.path, size: 7, replacements: 1 };
    });
    mocks.provider.files.move.mockImplementation(async (input: {
      path: string;
      destinationPath: string;
      beforeCommit?: () => PromiseLike<void> | void;
    }) => {
      await commit(input, "move");
      return { from: input.path, path: input.destinationPath };
    });
    mocks.provider.files.delete.mockImplementation(async (input: {
      path: string;
      beforeCommit?: () => PromiseLike<void> | void;
    }) => {
      await commit(input, "delete");
      return { path: input.path };
    });
  });

  it("searches a cross-memory Fold source by durable ID without loading its full snapshot", async () => {
    mocks.provider.getSnapshot.mockImplementation(async (selector: {
      id?: string;
      slug?: string;
    }) => {
      if (selector.slug === cross.slug) {
        throw new Error("engram_sleep_contract_unsafe:WRITE.md");
      }
      if (selector.id === active.id || selector.slug === active.slug) return active;
      return null;
    });
    const tool = createEngramContextSearchTool(
      { agentId: "engram", sessionKey: SESSION_KEY },
      dependencies,
    );
    const result = await tool.execute("search", {
      query: "legal precedent",
      memory_space: cross.slug,
    });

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

    for (const result of [read, write, edit, move, deleted]) {
      expect(payload(result)).toHaveProperty("result");
    }
    expect(mocks.committed).toEqual(["write", "edit", "move", "delete"]);
    for (const method of [
      mocks.provider.files.read,
      mocks.provider.files.write,
      mocks.provider.files.edit,
      mocks.provider.files.move,
      mocks.provider.files.delete,
    ]) {
      expect(method).toHaveBeenCalledWith(expect.objectContaining({ selector: { id: active.id } }));
    }
    expect(mocks.coordinator.endOperation).toHaveBeenCalledTimes(5);
  });

  it("fails a deferred mutation when the coordinator revokes its lease before commit", async () => {
    mocks.revokeOnAssert = 2;
    const result = await createEngramWorkspaceWriteFileTool({
      agentId: "engram",
      sessionKey: SESSION_KEY,
    }, dependencies).execute("write", {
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
});
