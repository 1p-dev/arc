import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  MEMORY_SPACE_BASELINE_VERSION,
  MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY,
  MemorySpacePermanentFaultError,
  type MemorySpaceProvider,
  type MemorySpaceSnapshot,
} from "../memory-spaces/provider.js";
import type { PluginRuntime } from "../plugins/runtime/types.js";
import { ENGRAM_NEW_SPACE_CLEANUP_MARKER } from "./base-prompt.js";
import { ENGRAM_PERIODIC_CLEANUP_PENDING_KEY } from "./policy.js";
import {
  createGatewayEngramRuntimeAdapter,
  latestSessionActivityAt,
  readSessionActivityFromStore,
} from "./runtime-adapter.js";
import { targetBindingFromMemorySpaceSnapshot } from "./target-binding.js";
import type { EngramLaunchRequest } from "./types.js";

function memorySnapshot(): MemorySpaceSnapshot {
  return {
    id: "memory-legal",
    bindingVersion: 3,
    slug: "legal-memory",
    title: "Legal memory",
    kind: "agent",
    ownerAgentId: "legal-agent",
    audience: "internal",
    purpose: "Retain durable legal research",
    summary: "Legal research memory",
    categories: ["cases", "decisions"],
    projectAssociations: [{ id: "project-legal", name: "Legal project" }],
    globallyAvailable: false,
    createdAt: "2026-07-21T00:00:00.000Z",
    identity: {
      id: "memory-legal",
      bindingVersion: 3,
      rootFingerprint: "root:legal-memory:v3",
    },
    workspace: {
      id: "workspace-legal",
      basePath: "memories/legal",
      canonicalRoot: "/data/workspaces/default/memories/legal",
    },
    layout: "two-zone",
    indexedRoot: "memory",
    nestedRoots: ["memory/nested"],
    zones: [
      { path: "inbox", policy: "curated", mount: null },
      { path: "cases", policy: "curated", mount: null },
      { path: "drop", policy: "organize-once", mount: null },
      { path: "mounted-reference", policy: "curated", mount: "source-archive" },
    ],
    contracts: {
      readme: "# Legal memory\n\nLegal research for the owner.\n",
      summary: "Legal cases, research decisions and precedents.\n",
      recall: "# Recall\n\n## Core\n\n- [Key case](memory/cases/key-case.md)\n",
      read: "# When to use legal memory\nLegal cases, research decisions and precedents. Remember durable legal context here and recall it when it may help current work.",
      write:
        "# Writing to legal memory\nPut ordinary notes in `memory/inbox/` and intact sources in `memory/library/`. Make each note self-contained and retrievable.",
      notes: "# Engram notes\nReview the case taxonomy after three more filings.",
      writeSkill: {
        name: "memory-style-legal",
        body: "Merge legal facts into the relevant case record.",
      },
    },
    fold: {
      sourceId: "source-legal",
      projectSlug: "legal-fold",
      projectId: "fold-project-legal",
      endpointUrl: "https://fold.invalid",
    },
    pending: {
      hasWork: true,
      inboxPath: "memory/inbox",
      inboxFiles: 2,
      inboxEntries: [
        { name: "admitted.md", sizeBytes: 100 },
        { name: "new-arrival.md", sizeBytes: 200 },
      ],
      organizeOnce: [
        {
          zone: "drop",
          newFiles: ["drop/admitted.txt", "drop/new-arrival.txt"],
        },
      ],
      pendingKeys: [
        "inbox:admitted.md",
        "inbox:new-arrival.md",
        "zone:drop:drop/admitted.txt",
        "zone:drop:drop/new-arrival.txt",
      ],
    },
  };
}

function providerHarness(snapshot: MemorySpaceSnapshot) {
  const listSpaces = vi.fn(async () => [snapshot]);
  const getSnapshot = vi.fn(async () => snapshot as MemorySpaceSnapshot | null);
  const inspectPending = vi.fn(async () => snapshot.pending);
  const maintainBaseline = vi.fn(async () => ({
    version: MEMORY_SPACE_BASELINE_VERSION,
    status: "healthy" as const,
    identity: { ...snapshot.identity },
    layout: "modern" as const,
    paths: {
      system: "system",
      inbox: "memory/inbox",
      library: "memory/library",
    },
    createdDirectories: [],
    code: null,
    reason: null,
  }));
  const provider = {
    listSpaces,
    getSnapshot,
    maintainBaseline,
    inspectPending,
    searchContext: vi.fn(async () => ({ text: "", hits: [] })),
    files: {} as MemorySpaceProvider["files"],
  } satisfies MemorySpaceProvider;
  return { provider, listSpaces, getSnapshot, maintainBaseline, inspectPending };
}

function runtimeHarness() {
  const run = vi.fn<PluginRuntime["subagent"]["run"]>();
  run.mockResolvedValue({ runId: "agent-run-1" });
  const waitForRun = vi.fn<PluginRuntime["subagent"]["waitForRun"]>();
  waitForRun.mockResolvedValue({ status: "timeout" });
  const ensureTarget = vi.fn<PluginRuntime["sessionInput"]["ensureTarget"]>();
  ensureTarget.mockResolvedValue({ sessionKey: "agent:main:chat", sessionId: "session-1" });
  const deliver = vi.fn<PluginRuntime["sessionInput"]["deliver"]>();
  deliver.mockResolvedValue({ deliveryId: "delivery-1", status: "queued" });
  const deliveryStatus = vi.fn<PluginRuntime["sessionInput"]["deliveryStatus"]>();
  deliveryStatus.mockResolvedValue({ status: "missing" });
  const cancel = vi.fn<PluginRuntime["sessionInput"]["cancel"]>();
  cancel.mockResolvedValue({ cancelled: false, reason: "missing" });
  return {
    runtime: {
      subagent: { run, waitForRun },
      sessionInput: { ensureTarget, cancel, deliveryStatus, deliver },
    },
    ensureTarget,
    cancel,
    run,
    waitForRun,
    deliveryStatus,
    deliver,
  };
}

function ownerRoleLoader() {
  return vi.fn(async () => ({
    content: "# Legal agent\nProtect the operator's legal memory.\n",
    sourcePath: "/data/agents/legal-agent/ROLE.md",
  }));
}

function launchRequest(
  snapshot: MemorySpaceSnapshot,
  admission: object = {},
  pendingKeys: readonly string[] = ["inbox:admitted.md", "zone:drop:drop/admitted.txt"],
): EngramLaunchRequest {
  return {
    slug: snapshot.slug,
    sessionKey: "agent:engram:sleep:legal-memory:queue-1",
    triggerKind: "automatic",
    reason: "files",
    pending: {
      hasWork: true,
      inboxFiles: 1,
      pendingKeys: [...pendingKeys],
      hasZoneWork: true,
    },
    targetBinding: targetBindingFromMemorySpaceSnapshot(snapshot),
    admission,
  };
}

describe("gateway Engram runtime adapter", () => {
  it("uses the quieter schedule defaults when a provider has no legacy settings", async () => {
    const snapshot = memorySnapshot();
    const harness = providerHarness(snapshot);
    const { runtime } = runtimeHarness();
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime,
      getProvider: () => harness.provider,
    });

    await expect(adapter.listMemorySpaces()).resolves.toEqual([
      expect.objectContaining({
        memoryId: snapshot.id,
        bindingVersion: snapshot.bindingVersion,
        thresholdFiles: 15,
        thresholdMinutes: 2_880,
      }),
    ]);
  });

  it("forwards baseline maintenance without starting an Engram session", async () => {
    const snapshot = memorySnapshot();
    const harness = providerHarness(snapshot);
    const runtime = runtimeHarness();
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime: runtime.runtime,
      getProvider: () => harness.provider,
    });

    await expect(adapter.maintainBaseline?.(snapshot.slug, snapshot.identity)).resolves.toMatchObject({
      version: MEMORY_SPACE_BASELINE_VERSION,
      status: "healthy",
      identity: snapshot.identity,
    });
    expect(harness.maintainBaseline).toHaveBeenCalledWith({
      selector: { slug: snapshot.slug },
      expectedIdentity: snapshot.identity,
    });
    expect(runtime.run).not.toHaveBeenCalled();
  });

  it("treats baseline maintenance as unsupported during a rolling provider upgrade", async () => {
    const snapshot = memorySnapshot();
    const harness = providerHarness(snapshot);
    const { maintainBaseline: _maintainBaseline, ...olderProvider } = harness.provider;
    const runtime = runtimeHarness();
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime: runtime.runtime,
      getProvider: () => olderProvider,
    });

    await expect(adapter.maintainBaseline?.(snapshot.slug)).resolves.toBeNull();
    expect(runtime.run).not.toHaveBeenCalled();
  });

  it("uses the cheap provider pending scan when no binding needs validation", async () => {
    const snapshot = memorySnapshot();
    const harness = providerHarness(snapshot);
    const { runtime } = runtimeHarness();
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime,
      getProvider: () => harness.provider,
    });

    // The scan's deadline reaches the provider, so a check it gives up on stops.
    const { signal } = new AbortController();
    await expect(adapter.inspectPending(snapshot.slug, undefined, { signal })).resolves.toEqual({
      hasWork: true,
      inboxFiles: 2,
      pendingKeys: snapshot.pending.pendingKeys,
      hasZoneWork: true,
      inboxEntries: snapshot.pending.inboxEntries,
    });
    expect(harness.inspectPending).toHaveBeenCalledOnce();
    expect(harness.inspectPending).toHaveBeenCalledWith({ slug: snapshot.slug }, { signal });
    expect(harness.getSnapshot).not.toHaveBeenCalled();
  });

  it("uses and validates the full snapshot for a bound pending scan", async () => {
    const snapshot = memorySnapshot();
    const harness = providerHarness(snapshot);
    const { runtime } = runtimeHarness();
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime,
      getProvider: () => harness.provider,
    });
    const binding = targetBindingFromMemorySpaceSnapshot(snapshot);

    await expect(adapter.inspectPending(snapshot.slug, binding)).resolves.toMatchObject({
      pendingKeys: snapshot.pending.pendingKeys,
    });
    await expect(adapter.inspectPending(snapshot.slug, { ...binding, rootFingerprint: "moved" })).rejects.toThrow(
      "engram_sleep_target_binding_changed",
    );
    expect(harness.getSnapshot).toHaveBeenCalledTimes(2);
    expect(harness.inspectPending).not.toHaveBeenCalled();
  });

  it("asks the bound snapshot for a completing run's admitted keys by name (#13)", async () => {
    const snapshot = memorySnapshot();
    const harness = providerHarness(snapshot);
    const { runtime } = runtimeHarness();
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime,
      getProvider: () => harness.provider,
    });
    const admittedPendingKeys = ["inbox:admitted.md"];

    await adapter.inspectPending(snapshot.slug, targetBindingFromMemorySpaceSnapshot(snapshot), {
      admittedPendingKeys,
    });

    expect(harness.getSnapshot).toHaveBeenCalledWith({ slug: snapshot.slug }, { admittedPendingKeys });
  });

  it("rejects a stale Memory Space provider contract before launch", async () => {
    const snapshot = memorySnapshot();
    const staleSnapshot = {
      ...snapshot,
      pending: {
        ...snapshot.pending,
        inboxEntries: snapshot.pending.inboxEntries.map((entry) => entry.name),
      },
      contracts: {
        read: snapshot.contracts.read,
        write: snapshot.contracts.write,
        notes: snapshot.contracts.notes,
        writeSkill: snapshot.contracts.writeSkill,
      },
    } as unknown as MemorySpaceSnapshot;
    const harness = providerHarness(staleSnapshot);
    const transport = runtimeHarness();
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime: transport.runtime,
      getProvider: () => harness.provider,
      loadOwnerRole: ownerRoleLoader(),
    });

    await expect(adapter.launch(launchRequest(snapshot))).rejects.toThrow(
      "engram_memory_space_provider_contract_incompatible",
    );
    expect(transport.run).not.toHaveBeenCalled();
  });

  it.each(["", ".", "..", "nested/file.md", "nested\\file.md", "line\nbreak.md", "tick`.md"])(
    "rejects an unsafe direct-child inbox name %j before launch",
    async (name) => {
      const snapshot = memorySnapshot();
      snapshot.pending.inboxEntries = [{ name, sizeBytes: 10 }];
      snapshot.pending.pendingKeys = [`inbox:${name}`];
      const harness = providerHarness(snapshot);
      const transport = runtimeHarness();
      const adapter = createGatewayEngramRuntimeAdapter({
        runtime: transport.runtime,
        getProvider: () => harness.provider,
        loadOwnerRole: ownerRoleLoader(),
      });

      await expect(adapter.launch(launchRequest(snapshot))).rejects.toThrow(
        "engram_memory_space_provider_contract_incompatible",
      );
      expect(transport.run).not.toHaveBeenCalled();
    },
  );

  it("launches with a frozen target and only the work admitted by the coordinator", async () => {
    const snapshot = memorySnapshot();
    const harness = providerHarness(snapshot);
    const transport = runtimeHarness();
    const admission = { queue: "opaque-authority" };
    const request = launchRequest(snapshot, admission);
    const finalSnapshot = {
      ...snapshot,
      pending: {
        ...snapshot.pending,
        inboxEntries: snapshot.pending.inboxEntries.map((entry) =>
          entry.name === "admitted.md" ? { ...entry, sizeBytes: 333 } : entry,
        ),
      },
    } satisfies MemorySpaceSnapshot;
    harness.getSnapshot.mockResolvedValueOnce(snapshot).mockResolvedValueOnce(finalSnapshot);
    const loadOwnerRole = ownerRoleLoader();
    const now = vi.fn(() => Date.UTC(2026, 4, 1, 14, 37, 0));
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime: transport.runtime,
      getProvider: () => harness.provider,
      loadOwnerRole,
      now,
    });

    await expect(adapter.launch(request)).resolves.toEqual({ agentRunId: "agent-run-1" });

    expect(harness.getSnapshot).toHaveBeenCalledTimes(2);
    // Both reads ask for the admitted keys by name, so an admitted entry past the
    // provider's report limit is still found (#13).
    const admittedPendingKeys = request.pending.pendingKeys;
    expect(harness.getSnapshot).toHaveBeenNthCalledWith(1, { slug: snapshot.slug }, { admittedPendingKeys });
    expect(harness.getSnapshot).toHaveBeenNthCalledWith(2, { slug: snapshot.slug }, { admittedPendingKeys });
    expect(transport.run).toHaveBeenCalledOnce();
    expect(transport.run).toHaveBeenCalledWith(
      expect.objectContaining({
        lane: "engram",
        sessionKey: request.sessionKey,
        deliver: false,
        message: "Process the inbox.",
        idempotencyKey: `engram:${request.sessionKey}`,
        engramAdmission: admission,
        inputSystemEntry: expect.objectContaining({
          type: "engram-session-context",
          idempotencyKey: `engram:context:${request.sessionKey}`,
        }),
      }),
    );

    expect(loadOwnerRole).toHaveBeenCalledOnce();
    expect(loadOwnerRole).toHaveBeenCalledWith("legal-agent");
    expect(now).toHaveBeenCalledOnce();
    const contextEntry = transport.run.mock.calls[0][0].inputSystemEntry!;
    const contextData = contextEntry.data as {
      memorySlug: string;
      files: Array<{
        name: string;
        content: string;
      }>;
      inboxItems: Array<{ name: string; sizeBytes: number }>;
      organizeOnceItems: Array<{ name: string }>;
    };
    expect(contextData.memorySlug).toBe("legal-memory");
    expect(contextData.files.map((file) => file.name)).toEqual([
      "ROLE.md",
      "README.md",
      "SUMMARY.md",
      "RECALL.md",
      "READ.md",
      "WRITE.md",
      "NOTES.md",
    ]);
    expect(contextData.files.map((file) => file.content)).toEqual([
      "# Legal agent\nProtect the operator's legal memory.\n",
      snapshot.contracts.readme,
      snapshot.contracts.summary,
      snapshot.contracts.recall,
      snapshot.contracts.read,
      snapshot.contracts.write,
      snapshot.contracts.notes,
    ]);
    expect(contextData.inboxItems).toEqual([{ name: "admitted.md", sizeBytes: 333 }]);
    expect(contextData.organizeOnceItems).toEqual([{ name: "admitted.txt" }]);
    expect(contextEntry.text).not.toContain("## Target identity");
    expect(contextEntry.text).toContain("## Writable zone policy");
    expect(contextEntry.text).toContain("- Fold-indexed root: `memory/`.");
    expect(contextEntry.text).toContain("- `memory/inbox/`: `curated`");
    expect(contextEntry.text).toContain("- `memory/cases/`: `curated`");
    expect(contextEntry.text).toContain("- `memory/drop/`: `organize-once`");
    expect(contextEntry.text).toContain("- `memory/mounted-reference/`: `untouched`");
    expect(contextEntry.text).toContain("## Admitted inbox items (1)");
    expect(contextEntry.text).toContain('"admitted.md" (333 bytes at launch)');
    expect(contextEntry.text).not.toContain("100 bytes at launch");
    expect(contextEntry.text).toContain("`memory/inbox/admitted.md`");
    expect(contextEntry.text).toContain("`memory/drop/admitted.txt`");
    expect(contextEntry.text).not.toContain("new-arrival.md");
    expect(contextEntry.text).not.toContain("new-arrival.txt");
    expect(contextEntry.text).not.toContain("Canonical write protocol");
    expect(contextEntry.text).not.toContain("Legacy maintenance protocol");
    expect(contextEntry.text).not.toContain("memory-style-legal");
    expect(contextEntry.text).not.toContain("Merge legal facts into the relevant case record.");
    expect(contextEntry.text).toContain("# Writing to legal memory");
    expect(contextEntry.text).toContain("# When to use legal memory");
    expect(contextEntry.text).toContain("The Memory Space's purpose and remember/recall guidance is injected here:");
    expect(contextEntry.text).toContain("The Memory Space's intake and retrievable-note guidance is injected here:");
    expect(contextEntry.text).not.toContain("recall-routing contract");
    expect(contextEntry.text).not.toContain("filing contract");
    expect(contextEntry.text).toContain("Scoped workspace tool path: `README.md`");
    expect(contextEntry.text).toContain("Scoped workspace tool path: `SUMMARY.md`");
    expect(contextEntry.text).toContain("Scoped workspace tool path: `RECALL.md`");
    expect(contextEntry.text).toMatch(/\[system\] time: 2:37:00pm 1\/May\/2026 UTC \[\/system\]$/);
  });

  it("injects cleanup only when the synthetic cleanup key remains admitted at launch", async () => {
    const initial = memorySnapshot();
    initial.contracts.write = `${ENGRAM_NEW_SPACE_CLEANUP_MARKER}\n\n# Provisional filing rules`;
    initial.pending.pendingKeys.push(MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY);
    const final = {
      ...initial,
      contracts: {
        ...initial.contracts,
        write: `\uFEFF${ENGRAM_NEW_SPACE_CLEANUP_MARKER}\r\n\r\n# Provisional filing rules`,
      },
    } satisfies MemorySpaceSnapshot;
    const harness = providerHarness(initial);
    harness.getSnapshot.mockResolvedValueOnce(initial).mockResolvedValueOnce(final);
    const transport = runtimeHarness();
    const loadCleanupPrompt = vi.fn(() => "# Cleanup\nClean safely, then process the inbox.");
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime: transport.runtime,
      getProvider: () => harness.provider,
      loadOwnerRole: ownerRoleLoader(),
      loadCleanupPrompt,
    });

    await expect(
      adapter.launch(launchRequest(initial, {}, ["inbox:admitted.md", MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY])),
    ).resolves.toEqual({ agentRunId: "agent-run-1" });

    expect(loadCleanupPrompt).toHaveBeenCalledOnce();
    const contextEntry = transport.run.mock.calls[0][0].inputSystemEntry!;
    expect((contextEntry.data as { files: Array<{ name: string }> }).files).toContainEqual(
      expect.objectContaining({ name: "engram-clean.md" }),
    );
    expect(contextEntry.data).toMatchObject({ cleanupDue: true });
    expect(contextEntry.text).toContain("clean first, then process the admitted work");
  });

  it("launches a durable initial cleanup for an upgraded space without a WRITE marker", async () => {
    const snapshot = memorySnapshot();
    snapshot.contracts.write = "# Established filing rules";
    snapshot.pending = {
      ...snapshot.pending,
      hasWork: false,
      inboxFiles: 0,
      inboxEntries: [],
      organizeOnce: [],
      pendingKeys: [],
    };
    const harness = providerHarness(snapshot);
    const transport = runtimeHarness();
    const loadCleanupPrompt = vi.fn(() => "# Cleanup\nReconcile the established space.");
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime: transport.runtime,
      getProvider: () => harness.provider,
      loadOwnerRole: ownerRoleLoader(),
      loadCleanupPrompt,
    });

    await expect(
      adapter.launch(launchRequest(snapshot, {}, [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY])),
    ).resolves.toEqual({ agentRunId: "agent-run-1" });

    expect(loadCleanupPrompt).toHaveBeenCalledOnce();
    const contextEntry = transport.run.mock.calls[0][0].inputSystemEntry!;
    expect(contextEntry.data).toMatchObject({ cleanupDue: true });
    expect(contextEntry.text).toContain("## Admitted inbox items (0)");
    expect(contextEntry.text).toContain("Reconcile the established space.");
  });

  it("injects periodic cleanup from its coordinator-owned synthetic key", async () => {
    const snapshot = memorySnapshot();
    const harness = providerHarness(snapshot);
    const transport = runtimeHarness();
    const loadCleanupPrompt = vi.fn(() => "# Periodic cleanup\nClean safely.");
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime: transport.runtime,
      getProvider: () => harness.provider,
      loadOwnerRole: ownerRoleLoader(),
      loadCleanupPrompt,
    });

    await expect(
      adapter.launch(launchRequest(snapshot, {}, ["inbox:admitted.md", ENGRAM_PERIODIC_CLEANUP_PENDING_KEY])),
    ).resolves.toEqual({ agentRunId: "agent-run-1" });

    expect(loadCleanupPrompt).toHaveBeenCalledOnce();
    const contextEntry = transport.run.mock.calls[0][0].inputSystemEntry!;
    expect(contextEntry.data).toMatchObject({ cleanupDue: true });
    expect(contextEntry.text).toContain("# Periodic cleanup");
  });

  it("omits cleanup when the synthetic cleanup key was not admitted", async () => {
    const initial = memorySnapshot();
    initial.contracts.write = `${ENGRAM_NEW_SPACE_CLEANUP_MARKER}\n\n# Provisional filing rules`;
    const final = { ...initial } satisfies MemorySpaceSnapshot;
    const harness = providerHarness(initial);
    harness.getSnapshot.mockResolvedValueOnce(initial).mockResolvedValueOnce(final);
    const transport = runtimeHarness();
    const loadCleanupPrompt = vi.fn(() => "# Cleanup");
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime: transport.runtime,
      getProvider: () => harness.provider,
      loadOwnerRole: ownerRoleLoader(),
      loadCleanupPrompt,
    });

    await adapter.launch(launchRequest(initial));

    expect(loadCleanupPrompt).not.toHaveBeenCalled();
    const contextEntry = transport.run.mock.calls[0][0].inputSystemEntry!;
    expect((contextEntry.data as { files: Array<{ name: string }> }).files).not.toContainEqual(
      expect.objectContaining({ name: "engram-clean.md" }),
    );
    expect(contextEntry.data).toMatchObject({ cleanupDue: false });
  });

  it("keeps a coordinator-owned initial cleanup admitted when its WRITE marker disappears", async () => {
    const initial = memorySnapshot();
    initial.contracts.write = `${ENGRAM_NEW_SPACE_CLEANUP_MARKER}\n\n# Provisional filing rules`;
    initial.pending.pendingKeys.push(MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY);
    const final = {
      ...initial,
      contracts: {
        ...initial.contracts,
        write: "# Established filing rules",
      },
      pending: {
        ...initial.pending,
        pendingKeys: initial.pending.pendingKeys.filter((key) => key !== MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY),
      },
    } satisfies MemorySpaceSnapshot;
    const harness = providerHarness(initial);
    harness.getSnapshot.mockResolvedValueOnce(initial).mockResolvedValueOnce(final);
    const transport = runtimeHarness();
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime: transport.runtime,
      getProvider: () => harness.provider,
      loadOwnerRole: ownerRoleLoader(),
      loadCleanupPrompt: () => "# Cleanup",
    });

    await expect(
      adapter.launch(launchRequest(initial, {}, ["inbox:admitted.md", MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY])),
    ).resolves.toEqual({ agentRunId: "agent-run-1" });
    expect(transport.run).toHaveBeenCalledOnce();
    expect(transport.run.mock.calls[0][0].inputSystemEntry?.data).toMatchObject({
      cleanupDue: true,
    });
  });

  it("fails safely when cleanup instructions are unavailable", async () => {
    const snapshot = memorySnapshot();
    snapshot.contracts.write = `${ENGRAM_NEW_SPACE_CLEANUP_MARKER}\n\n# Provisional filing rules`;
    snapshot.pending.pendingKeys.push(MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY);
    const harness = providerHarness(snapshot);
    const transport = runtimeHarness();
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime: transport.runtime,
      getProvider: () => harness.provider,
      loadOwnerRole: ownerRoleLoader(),
      loadCleanupPrompt: () => {
        throw new Error("engram_cleanup_prompt_unavailable");
      },
    });

    await expect(
      adapter.launch(launchRequest(snapshot, {}, ["inbox:admitted.md", MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY])),
    ).rejects.toThrow("engram_cleanup_prompt_unavailable");
    expect(transport.run).not.toHaveBeenCalled();
  });

  it("refuses a sleep whose linked projects pay from different pools, before any run", async () => {
    const snapshot = {
      ...memorySnapshot(),
      kind: "shared",
      ownerAgentId: null,
      projectAssociations: [
        { id: "p-north", name: "Team North" },
        { id: "p-player-one", name: "Player One" },
      ],
    } satisfies MemorySpaceSnapshot;
    const harness = providerHarness(snapshot);
    const transport = runtimeHarness();
    const resolveSleepRoutingProject = vi.fn(() => ({
      kind: "pools_differ" as const,
      slug: snapshot.slug,
      projects: [
        { projectId: "p-north", projectName: "Team North", poolId: "g1" },
        { projectId: "p-player-one", projectName: "Player One", poolId: "default" },
      ],
    }));
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime: transport.runtime,
      getProvider: () => harness.provider,
      resolveSleepRoutingProject,
    });

    const failure = await adapter.launch(launchRequest(snapshot)).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(MemorySpacePermanentFaultError);
    const classified = (failure as MemorySpacePermanentFaultError).engramFailure;
    expect(classified).toMatchObject({ scope: "memory_space", permanence: "permanent", code: "project_pools_differ" });
    expect(classified.reason).toContain("Team North (pool g1), Player One (pool default)");
    expect(resolveSleepRoutingProject).toHaveBeenCalledWith({
      slug: snapshot.slug,
      kind: "shared",
      ownerAgentId: null,
      projects: snapshot.projectAssociations,
    });
    expect(transport.run).not.toHaveBeenCalled();
  });

  it("omits owner role loading for a shared Memory Space", async () => {
    const snapshot = {
      ...memorySnapshot(),
      kind: "shared",
      ownerAgentId: null,
      contracts: { ...memorySnapshot().contracts, notes: null },
    } satisfies MemorySpaceSnapshot;
    const harness = providerHarness(snapshot);
    const transport = runtimeHarness();
    const loadOwnerRole = ownerRoleLoader();
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime: transport.runtime,
      getProvider: () => harness.provider,
      loadOwnerRole,
    });

    await expect(adapter.launch(launchRequest(snapshot))).resolves.toEqual({
      agentRunId: "agent-run-1",
    });

    expect(loadOwnerRole).not.toHaveBeenCalled();
    const contextEntry = transport.run.mock.calls[0][0].inputSystemEntry!;
    expect((contextEntry.data as { files: Array<{ name: string }> }).files).toEqual([
      expect.objectContaining({ name: "README.md" }),
      expect.objectContaining({ name: "SUMMARY.md" }),
      expect.objectContaining({ name: "RECALL.md" }),
      expect.objectContaining({ name: "READ.md" }),
      expect.objectContaining({ name: "WRITE.md" }),
    ]);
  });

  it("fails closed when an agent-owned Memory Space has no owner or ROLE.md", async () => {
    const withoutOwner = { ...memorySnapshot(), ownerAgentId: null } satisfies MemorySpaceSnapshot;
    const withoutOwnerHarness = providerHarness(withoutOwner);
    const withoutOwnerTransport = runtimeHarness();
    const withoutOwnerAdapter = createGatewayEngramRuntimeAdapter({
      runtime: withoutOwnerTransport.runtime,
      getProvider: () => withoutOwnerHarness.provider,
      loadOwnerRole: ownerRoleLoader(),
    });

    await expect(withoutOwnerAdapter.launch(launchRequest(withoutOwner))).rejects.toThrow(
      "engram_owner_agent_missing:legal-memory",
    );
    expect(withoutOwnerTransport.run).not.toHaveBeenCalled();

    const snapshot = memorySnapshot();
    const harness = providerHarness(snapshot);
    const transport = runtimeHarness();
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime: transport.runtime,
      getProvider: () => harness.provider,
      loadOwnerRole: vi.fn(async () => null),
    });

    await expect(adapter.launch(launchRequest(snapshot))).rejects.toThrow("engram_owner_role_missing");
    expect(transport.run).not.toHaveBeenCalled();
  });

  it("rejects a target whose identity or binding changes before launch", async () => {
    const first = memorySnapshot();
    const moved = {
      ...memorySnapshot(),
      id: "memory-legal-moved",
      identity: {
        id: "memory-legal-moved",
        bindingVersion: 4,
        rootFingerprint: "root:legal-memory:moved",
      },
    } satisfies MemorySpaceSnapshot;
    const harness = providerHarness(first);
    harness.getSnapshot.mockResolvedValueOnce(first).mockResolvedValueOnce(moved);
    const transport = runtimeHarness();
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime: transport.runtime,
      getProvider: () => harness.provider,
    });

    await expect(adapter.launch(launchRequest(first))).rejects.toThrow("engram_sleep_target_binding_changed");
    expect(transport.run).not.toHaveBeenCalled();
  });

  it("rejects launch when any admitted pending key has disappeared", async () => {
    const snapshot = memorySnapshot();
    snapshot.pending.inboxEntries = [{ name: "new-arrival.md", sizeBytes: 200 }];
    snapshot.pending.inboxFiles = 1;
    snapshot.pending.pendingKeys = [
      "inbox:new-arrival.md",
      "zone:drop:drop/admitted.txt",
      "zone:drop:drop/new-arrival.txt",
    ];
    const harness = providerHarness(snapshot);
    const transport = runtimeHarness();
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime: transport.runtime,
      getProvider: () => harness.provider,
    });

    await expect(adapter.launch(launchRequest(memorySnapshot()))).rejects.toThrow(
      "memory_space_pending_changed_before_launch:legal-memory:inbox:admitted.md",
    );
    expect(transport.run).not.toHaveBeenCalled();
  });

  it("delivers health checks with admission and fails when delivery is dropped", async () => {
    const snapshot = memorySnapshot();
    const harness = providerHarness(snapshot);
    const transport = runtimeHarness();
    const admission = { health: "opaque-authority" };
    transport.deliver
      .mockResolvedValueOnce({ deliveryId: "delivery-ok", status: "queued" })
      .mockResolvedValueOnce({ deliveryId: "delivery-drop", status: "dropped" });
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime: transport.runtime,
      getProvider: () => harness.provider,
    });
    const request = {
      sessionKey: "agent:engram:sleep:legal-memory:queue-1",
      idempotencyKey: "health:queue-1:1",
      message: "Confirm the pass is still healthy.",
      admission,
    };

    await expect(adapter.injectHealthCheck(request)).resolves.toEqual({
      inputId: "delivery-ok",
    });
    expect(transport.deliver).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        sessionKey: request.sessionKey,
        idempotencyKey: request.idempotencyKey,
        // Interrupt mode is what lets the check join a run that is still
        // working, and it forbids consumeOnClaim (old tracker #627). The
        // stable idempotency key is what keeps the retries from duplicating
        // the check into the transcript.
        steerMode: "interrupt",
        steerRetry: expect.objectContaining({ attempts: expect.any(Number) }),
        engramAdmission: admission,
        input: expect.objectContaining({
          kind: "system",
          text: expect.stringContaining("Confirm the pass is still healthy."),
          suppressAssistantDisplay: true,
        }),
      }),
    );
    expect(transport.deliver.mock.calls[0]?.[0]).not.toHaveProperty("consumeOnClaim");
    // A mid-turn arrival must not read as a fault: 2026-07-23 is the precedent
    // for a model answering an out-of-band health signal with a completion
    // failure and taking an innocent sibling run down with it.
    const text = transport.deliver.mock.calls[0]?.[0].input.text;
    expect(text).toContain("still in progress");
    expect(text).toContain("carry straight on");
    await expect(adapter.injectHealthCheck(request)).rejects.toThrow(
      `engram_health_check_delivery_dropped:${request.sessionKey}`,
    );
  });

  it("takes the transcript mtime as the activity signal, with the store only as a floor", () => {
    // old tracker #627: the store's updated_at is stamped by turn preparation
    // and run start/end, not by transcript appends. A working run's mtime runs
    // ahead of it for the whole run; a run whose transcript cannot be read
    // still has the store's figure; a session with neither has nothing.
    expect(
      latestSessionActivityAt({
        transcriptMtimeMs: 1_700_000_500_000,
        updatedAt: 1_700_000_000_000,
      }),
    ).toBe(1_700_000_500_000);
    expect(latestSessionActivityAt({ transcriptMtimeMs: null, updatedAt: 1_700_000_000_000 })).toBe(1_700_000_000_000);
    expect(
      latestSessionActivityAt({
        transcriptMtimeMs: 1_700_000_000_000,
        updatedAt: 1_700_000_500_000,
      }),
    ).toBe(1_700_000_500_000);
    expect(latestSessionActivityAt({ transcriptMtimeMs: 0, updatedAt: undefined })).toBeNull();
  });

  it("moves the activity reading when the transcript is appended while updated_at stands still", () => {
    // The shape of the live defect (old tracker #627): the store's updated_at
    // was stamped once by the health check's own queued fallback and never
    // again, while the run appended 335 entries. The reading must follow the
    // file, not the row.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "engram-activity-"));
    const transcript = path.join(dir, "session.jsonl");
    fs.writeFileSync(transcript, "{}\n");
    const updatedAt = 1_700_000_000_000;
    fs.utimesSync(transcript, new Date(updatedAt), new Date(updatedAt));
    const deps = {
      loadSessionEntry: () => ({
        cfg: {},
        storePath: path.join(dir, "sessions.db"),
        store: undefined,
        entry: { sessionId: "s-1", sessionFile: transcript },
        canonicalKey: "agent:engram:sleep:x:1",
        legacyKey: undefined,
      }),
      dbReadUpdatedAt: () => updatedAt,
      resolveSessionFilePath: () => transcript,
      statMtimeMs: (file: string) => fs.statSync(file).mtimeMs,
    } as unknown as NonNullable<Parameters<typeof readSessionActivityFromStore>[1]>;
    try {
      expect(readSessionActivityFromStore("agent:engram:sleep:x:1", deps)).toBe(updatedAt);

      // The run writes; the row does not.
      fs.appendFileSync(transcript, "{}\n");
      const appendedAt = updatedAt + 12 * 60_000;
      fs.utimesSync(transcript, new Date(appendedAt), new Date(appendedAt));
      expect(readSessionActivityFromStore("agent:engram:sleep:x:1", deps)).toBe(appendedAt);

      // A transcript that cannot be read falls back to the row rather than to nothing.
      expect(
        readSessionActivityFromStore("agent:engram:sleep:x:1", {
          ...deps,
          statMtimeMs: () => {
            throw new Error("ENOENT");
          },
        }),
      ).toBe(updatedAt);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads session activity through the injected reader and passes null through", async () => {
    const snapshot = memorySnapshot();
    const harness = providerHarness(snapshot);
    const transport = runtimeHarness();
    const readSessionActivity = vi.fn((sessionKey: string) =>
      sessionKey.endsWith(":alive") ? 1_700_000_000_000 : null,
    );
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime: transport.runtime,
      getProvider: () => harness.provider,
      readSessionActivity,
    });

    await expect(adapter.sessionActivityAt("agent:engram:sleep:x:alive")).resolves.toBe(1_700_000_000_000);
    await expect(adapter.sessionActivityAt("agent:engram:sleep:x:gone")).resolves.toBeNull();
    expect(readSessionActivity).toHaveBeenCalledTimes(2);
  });

  it("forwards each bounded wait to the gateway transport exactly once", async () => {
    const snapshot = memorySnapshot();
    const harness = providerHarness(snapshot);
    const transport = runtimeHarness();
    transport.waitForRun.mockResolvedValueOnce({ status: "error", error: "provider failed" });
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime: transport.runtime,
      getProvider: () => harness.provider,
    });

    await expect(adapter.waitForRun("agent-run-7", 30_000)).resolves.toEqual({
      status: "error",
      error: "provider failed",
    });
    expect(transport.waitForRun).toHaveBeenCalledOnce();
    expect(transport.waitForRun).toHaveBeenCalledWith({ runId: "agent-run-7", timeoutMs: 30_000 });
  });

  it("nudges completion with an admitted engram-completion-nudge system notice on the engram lane", async () => {
    const snapshot = memorySnapshot();
    const harness = providerHarness(snapshot);
    const transport = runtimeHarness();
    const admission = {};
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime: transport.runtime,
      getProvider: () => harness.provider,
    });

    await expect(
      adapter.nudgeCompletion!({
        slug: "div-ops",
        sessionKey: "agent:engram:sleep:div-ops:run-1",
        idempotencyKey: "engram-completion-nudge:run-1",
        admission,
      }),
    ).resolves.toEqual({ agentRunId: "agent-run-1" });
    expect(transport.run).toHaveBeenCalledWith(
      expect.objectContaining({
        lane: "engram",
        sessionKey: "agent:engram:sleep:div-ops:run-1",
        idempotencyKey: "engram-completion-nudge:run-1",
        engramAdmission: admission,
        inputSystemEntry: expect.objectContaining({
          type: "system-notice",
          data: { kind: "engram-completion-nudge" },
          text: expect.stringContaining("memory_system_sleep_complete"),
        }),
      }),
    );
  });

  it("refuses setAsideInboxItem on a legacy Space whose indexedRoot is '.'", async () => {
    const snapshot: MemorySpaceSnapshot = {
      ...memorySnapshot(),
      layout: "legacy",
      indexedRoot: ".",
      pending: {
        hasWork: true,
        inboxPath: "inbox",
        inboxFiles: 1,
        inboxEntries: [{ name: "unsafe.md", sizeBytes: 12 }],
        organizeOnce: [],
        pendingKeys: ["inbox:unsafe.md"],
      },
    };
    const harness = providerHarness(snapshot);
    const move = vi.fn();
    harness.provider.files = { move } as unknown as MemorySpaceProvider["files"];
    const transport = runtimeHarness();
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime: transport.runtime,
      getProvider: () => harness.provider,
    });
    const binding = await adapter.resolveTargetBinding(snapshot.slug);

    await expect(
      adapter.setAsideInboxItem!({
        slug: snapshot.slug,
        targetBinding: binding,
        inboxFileName: "unsafe.md",
      }),
    ).rejects.toThrow("engram_held_back_requires_unindexed_root");
    expect(move).not.toHaveBeenCalled();
  });

  it("forwards cleanupHasContent from MemorySpacePendingInputs on inspectPending", async () => {
    const emptySnapshot: MemorySpaceSnapshot = {
      ...memorySnapshot(),
      pending: {
        hasWork: true,
        inboxPath: "memory/inbox",
        inboxFiles: 0,
        inboxEntries: [],
        organizeOnce: [],
        pendingKeys: [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY],
        cleanupHasContent: false,
      },
    };
    const harness = providerHarness(emptySnapshot);
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime: runtimeHarness().runtime,
      getProvider: () => harness.provider,
    });
    const binding = await adapter.resolveTargetBinding(emptySnapshot.slug);

    await expect(adapter.inspectPending(emptySnapshot.slug)).resolves.toMatchObject({
      cleanupHasContent: false,
    });
    await expect(adapter.inspectPending(emptySnapshot.slug, binding)).resolves.toMatchObject({
      cleanupHasContent: false,
    });
  });
});
