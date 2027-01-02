import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeAccountPool } from "../../agents/routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { SessionStore } from "../../config/sessions.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject, setSessionProjectId, updateProject } from "../../projects/store.js";

const state = vi.hoisted(() => ({
  runEmbeddedPiAgentMock: vi.fn(),
  runWithModelFallbackMock: vi.fn(),
  resolveRunModelFallbacksOverrideMock: vi.fn((_params: unknown) => [] as string[]),
}));

vi.mock("../../agents/agent-scope.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/agent-scope.js")>();
  return {
    ...actual,
    resolveRunModelFallbacksOverride: (params: unknown) => state.resolveRunModelFallbacksOverrideMock(params),
  };
});

vi.mock("../../agents/model-fallback.js", () => ({
  resolveSessionActiveModelCandidate: (entry: { modelProvider?: string; model?: string } | null | undefined) =>
    entry?.modelProvider && entry.model ? { provider: entry.modelProvider, model: entry.model } : undefined,
  combineModelFallbackAbortSignals: (callerSignal: AbortSignal | undefined, candidateSignal: AbortSignal | undefined) =>
    candidateSignal ?? callerSignal,
  runWithModelFallback: async (params: {
    provider: string;
    model: string;
    poolId?: string;
    run: (provider: string, model: string) => Promise<unknown>;
  }) => {
    state.runWithModelFallbackMock(params);
    return {
      result: await params.run(params.provider, params.model),
      provider: params.provider,
      model: params.model,
      attempts: [],
    };
  },
}));

vi.mock("../../agents/context.js", () => ({
  resolveContextTokensForModel: () => 200_000,
}));

vi.mock("../../agents/pi-embedded.js", () => ({
  abortEmbeddedPiRun: vi.fn(() => false),
  compactEmbeddedPiSession: vi.fn(),
  isEmbeddedPiRunActive: vi.fn(() => false),
  isEmbeddedPiRunStreaming: vi.fn(() => false),
  queueEmbeddedPiMessage: vi.fn(() => false),
  runEmbeddedPiAgent: (params: unknown) => state.runEmbeddedPiAgentMock(params),
  resolveEmbeddedSessionLane: (key: string) => `session:${key.trim() || "main"}`,
  waitForEmbeddedPiRunEnd: vi.fn(async () => undefined),
}));

vi.mock("./route-reply.js", () => ({
  isRoutableChannel: () => false,
  routeReply: vi.fn(),
}));

describe("queued follow-up run pool re-resolution", () => {
  let root = "";

  beforeEach(() => {
    state.runEmbeddedPiAgentMock.mockReset();
    state.runWithModelFallbackMock.mockReset();
    state.resolveRunModelFallbacksOverrideMock.mockReset();
    state.resolveRunModelFallbacksOverrideMock.mockReturnValue([]);

    root = fs.mkdtempSync(path.join(os.tmpdir(), "p1-followup-pool-"));
    closeRoutingStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    setPlayerOneDbPathForTests(path.join(root, "1p.db"));
  });

  afterEach(() => {
    closeRoutingStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    if (root) {
      fs.rmSync(root, { recursive: true, force: true });
      root = "";
    }
  });

  it("re-resolves the live session row and project policy when a queued follow-up run starts", async () => {
    writeAccountPool({
      id: "pool-old",
      name: "Old Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "pool-new",
      name: "New Pool",
      isDefault: false,
      // A pool with no accounts refuses the run before it starts.
      accountOrder: ["player-one-dev-fake:one"],
      strategy: { kind: "inherit" },
    });

    const project = createProject({ name: "Queued Project" });
    updateProject(project.id, { defaultPoolId: "pool-new", allowedPools: ["pool-new"] });

    const sessionKey = "agent:main:web:queued-1";
    setSessionProjectId(sessionKey, project.id);

    const storePath = path.join(root, "sessions.sqlite");
    const liveEntry: SessionEntry = {
      sessionId: "sess-queued-1",
      updatedAt: Date.now(),
      // Inherited pool that was allowed when queued, but is now outside the updated project list.
      poolId: "pool-old",
      poolAssignedBy: "inherited",
    };
    await SessionStore.upsert(storePath, sessionKey, liveEntry);

    const [{ createFollowupRunner }, { createMockFollowupRun, createMockTypingController }] = await Promise.all([
      import("./followup-runner.js"),
      import("./test-helpers.js"),
    ]);

    state.runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "ok" }],
      meta: { agentMeta: {} },
    });

    const runner = createFollowupRunner({
      opts: { onBlockReply: vi.fn(async () => {}) },
      typing: createMockTypingController(),
      typingMode: "instant",
      defaultModel: "player-one-dev-fake/echo-32k",
      sessionEntry: liveEntry,
      sessionStore: { [sessionKey]: liveEntry },
      sessionKey,
      storePath,
    });

    await runner(
      createMockFollowupRun({
        run: {
          agentId: "main",
          sessionKey,
          provider: "player-one-dev-fake",
          model: "echo-32k",
          // Enqueue-time snapshot still held pool-old.
          poolId: "pool-old",
        },
      }),
    );

    // Must re-resolve from the live row + project policy and use pool-new, NOT stale pool-old!
    const fallbackCall = state.runWithModelFallbackMock.mock.calls.at(-1)?.[0] as { poolId?: string };
    expect(fallbackCall?.poolId).toBe("pool-new");

    const embeddedCall = state.runEmbeddedPiAgentMock.mock.calls.at(-1)?.[0] as { poolId?: string };
    expect(embeddedCall?.poolId).toBe("pool-new");

    const overrideCall = state.resolveRunModelFallbacksOverrideMock.mock.calls.at(-1)?.[0] as
      | { resolvedPool?: { poolId: string; source: string } }
      | undefined;
    expect(overrideCall?.resolvedPool).toEqual({ poolId: "pool-new", source: "project" });
  });

  it.each([
    ["does not run when its agent was deleted while it waited", [{ id: "main" }], 0],
    ["runs while its agent is still there", [{ id: "main" }, { id: "scout" }], 1],
  ])("a queued message %s", async (_name, agentsNow, runs) => {
    const [configModule, { createFollowupRunner }, { createMockFollowupRun, createMockTypingController }] =
      await Promise.all([
        import("../../config/config.js"),
        import("./followup-runner.js"),
        import("./test-helpers.js"),
      ]);
    const live = vi.spyOn(configModule, "loadConfig").mockReturnValue({ agents: { list: agentsNow } });
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["player-one-dev-fake:one"],
      strategy: { kind: "inherit" },
    });
    state.runEmbeddedPiAgentMock.mockResolvedValue({ payloads: [{ text: "ok" }], meta: { agentMeta: {} } });
    const settle = vi.fn();
    try {
      await createFollowupRunner({
        opts: { onBlockReply: vi.fn(async () => {}) },
        typing: createMockTypingController(),
        typingMode: "instant",
        defaultModel: "player-one-dev-fake/echo-32k",
      })(
        createMockFollowupRun({
          deferredDispatch: { runId: "run-queued", settle } as unknown as NonNullable<
            ReturnType<typeof createMockFollowupRun>["deferredDispatch"]
          >,
          run: {
            agentId: "scout",
            sessionKey: "agent:scout:web:queued",
            provider: "player-one-dev-fake",
            model: "echo-32k",
            config: { agents: { list: [{ id: "main" }, { id: "scout" }] } },
          },
        }),
      );
    } finally {
      live.mockRestore();
    }
    expect(state.runEmbeddedPiAgentMock).toHaveBeenCalledTimes(runs);
    expect(settle).toHaveBeenCalledTimes(1);
    expect(settle.mock.calls[0]?.[0]?.disposition).toBe(runs === 0 ? "cancelled" : undefined);
  });

  // The walk names resting accounts by their stand-ins for a sandboxed session, one with no session key included.
  it.each([
    ["sandboxed", { mode: "all" as const }, "agent:main:web:queued-2", true],
    ["sandboxed, with no session key", { mode: "all" as const }, undefined, true],
    ["not sandboxed", { mode: "off" as const }, "agent:main:web:queued-2", false],
  ])("tells the model walk whether the queued run is sandboxed (%s)", async (_, sandbox, sessionKey, expected) => {
    const [{ createFollowupRunner }, { createMockFollowupRun, createMockTypingController }] = await Promise.all([
      import("./followup-runner.js"),
      import("./test-helpers.js"),
    ]);
    state.runEmbeddedPiAgentMock.mockResolvedValueOnce({ payloads: [{ text: "ok" }], meta: { agentMeta: {} } });
    const runner = createFollowupRunner({
      opts: { onBlockReply: vi.fn(async () => {}) },
      typing: createMockTypingController(),
      typingMode: "instant",
      defaultModel: "player-one-dev-fake/echo-32k",
    });
    await runner(
      createMockFollowupRun({
        run: {
          agentId: "main",
          sessionId: "sess-queued-2",
          sessionKey,
          provider: "player-one-dev-fake",
          model: "echo-32k",
          config: { agents: { defaults: { sandbox } } },
        },
      }),
    );
    const call = state.runWithModelFallbackMock.mock.calls.at(-1)?.[0] as { sandboxed?: boolean } | undefined;
    expect(call).toBeDefined();
    expect(call?.sandboxed === true).toBe(expected);
  });
});
