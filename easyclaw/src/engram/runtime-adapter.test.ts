import { describe, expect, it, vi } from "vitest";
import type { MemorySpaceProvider, MemorySpaceSnapshot } from "../memory-spaces/provider.js";
import type { PluginRuntime } from "../plugins/runtime/types.js";
import { createGatewayEngramRuntimeAdapter } from "./runtime-adapter.js";
import { targetBindingFromMemorySpaceSnapshot } from "./target-binding.js";
import type { EngramLaunchRequest } from "./types.js";

function memorySnapshot(): MemorySpaceSnapshot {
  return {
    id: "memory-legal",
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
    ],
    contracts: {
      read: "# Legal memory routes\n- `memory/cases/`",
      write: "# Legal filing rules\nFile case notes under `memory/cases/`.",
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
      inboxEntries: ["admitted.md", "new-arrival.md"],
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
  const provider = {
    listSpaces,
    getSnapshot,
    inspectPending,
    searchContext: vi.fn(async () => ({ text: "", hits: [] })),
    files: {} as MemorySpaceProvider["files"],
  } satisfies MemorySpaceProvider;
  return { provider, listSpaces, getSnapshot, inspectPending };
}

function runtimeHarness() {
  const run = vi.fn<PluginRuntime["subagent"]["run"]>();
  run.mockResolvedValue({ runId: "agent-run-1" });
  const waitForRun = vi.fn<PluginRuntime["subagent"]["waitForRun"]>();
  waitForRun.mockResolvedValue({ status: "timeout" });
  const deliver = vi.fn<PluginRuntime["sessionInput"]["deliver"]>();
  deliver.mockResolvedValue({ deliveryId: "delivery-1", status: "queued" });
  return {
    runtime: { subagent: { run, waitForRun }, sessionInput: { deliver } },
    run,
    waitForRun,
    deliver,
  };
}

function launchRequest(
  snapshot: MemorySpaceSnapshot,
  admission: object = {},
): EngramLaunchRequest {
  return {
    slug: snapshot.slug,
    sessionKey: "agent:engram:sleep:legal-memory:queue-1",
    triggerKind: "automatic",
    reason: "files",
    pending: {
      hasWork: true,
      inboxFiles: 1,
      pendingKeys: ["inbox:admitted.md", "zone:drop:drop/admitted.txt"],
      hasZoneWork: true,
    },
    targetBinding: targetBindingFromMemorySpaceSnapshot(snapshot),
    admission,
  };
}

describe("gateway Engram runtime adapter", () => {
  it("uses the cheap provider pending scan when no binding needs validation", async () => {
    const snapshot = memorySnapshot();
    const harness = providerHarness(snapshot);
    const { runtime } = runtimeHarness();
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime,
      getProvider: () => harness.provider,
    });

    await expect(adapter.inspectPending(snapshot.slug)).resolves.toEqual({
      hasWork: true,
      inboxFiles: 2,
      pendingKeys: snapshot.pending.pendingKeys,
      hasZoneWork: true,
    });
    expect(harness.inspectPending).toHaveBeenCalledOnce();
    expect(harness.inspectPending).toHaveBeenCalledWith({ slug: snapshot.slug });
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
    await expect(
      adapter.inspectPending(snapshot.slug, { ...binding, rootFingerprint: "moved" }),
    ).rejects.toThrow("engram_sleep_target_binding_changed");
    expect(harness.getSnapshot).toHaveBeenCalledTimes(2);
    expect(harness.inspectPending).not.toHaveBeenCalled();
  });

  it("launches with a frozen target and only the work admitted by the coordinator", async () => {
    const snapshot = memorySnapshot();
    const harness = providerHarness(snapshot);
    const transport = runtimeHarness();
    const admission = { queue: "opaque-authority" };
    const request = launchRequest(snapshot, admission);
    const adapter = createGatewayEngramRuntimeAdapter({
      runtime: transport.runtime,
      getProvider: () => harness.provider,
    });

    await expect(adapter.launch(request)).resolves.toEqual({ agentRunId: "agent-run-1" });

    expect(harness.getSnapshot).toHaveBeenCalledTimes(2);
    expect(harness.getSnapshot).toHaveBeenNthCalledWith(1, { slug: snapshot.slug });
    expect(harness.getSnapshot).toHaveBeenNthCalledWith(2, { slug: snapshot.slug });
    expect(transport.run).toHaveBeenCalledOnce();
    expect(transport.run).toHaveBeenCalledWith(
      expect.objectContaining({
        lane: "engram",
        sessionKey: request.sessionKey,
        deliver: false,
        idempotencyKey: `engram:${request.sessionKey}`,
        engramAdmission: admission,
      }),
    );

    const message = transport.run.mock.calls[0]![0].message;
    expect(message).toContain('Run one sleep pass on Memory Space "legal-memory".');
    expect(message).toContain('- Kind: `agent`');
    expect(message).toContain('- Owner agent: "legal-agent"');
    expect(message).toContain('owner projects [{"id":"project-legal","name":"Legal project"}]');
    expect(message).toContain('## Inbox (1)');
    expect(message).toContain('"memory/inbox/admitted.md"');
    expect(message).toContain('"memory/drop/admitted.txt"');
    expect(message).not.toContain("new-arrival.md");
    expect(message).not.toContain("new-arrival.txt");
    expect(message).toContain('## Canonical write protocol (`memory-style-legal`)');
    expect(message).toContain("Merge legal facts into the relevant case record.");
    expect(message).toContain("## WRITE.md (Memory Space overrides)");
    expect(message).toContain("# Legal filing rules");
    expect(message).toContain("## READ.md");
    expect(message).toContain("# Legal memory routes");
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

    await expect(adapter.launch(launchRequest(first))).rejects.toThrow(
      "engram_sleep_target_binding_changed",
    );
    expect(transport.run).not.toHaveBeenCalled();
  });

  it("rejects launch when any admitted pending key has disappeared", async () => {
    const snapshot = memorySnapshot();
    snapshot.pending.inboxEntries = ["new-arrival.md"];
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
        consumeOnClaim: true,
        engramAdmission: admission,
        input: expect.objectContaining({
          kind: "system",
          text: expect.stringContaining("Confirm the pass is still healthy."),
          suppressAssistantDisplay: true,
        }),
      }),
    );
    await expect(adapter.injectHealthCheck(request)).rejects.toThrow(
      `engram_health_check_delivery_dropped:${request.sessionKey}`,
    );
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
});
