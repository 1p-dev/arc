import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicPlugin from "../../extensions/anthropic/index.js";
import ollamaPlugin from "../../extensions/ollama/index.js";
import openaiPlugin from "../../extensions/openai/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import type { AcpRuntime, AcpRuntimeCapabilities } from "../acp/runtime/types.js";
import { createChatAbortContext, invokeChatAbortHandler } from "../gateway/server-methods/chat.abort.test-helpers.js";
import type { GatewayRequestContext } from "../gateway/server-methods/types.js";

/**
 * Real-path withdrawal coverage without stubbing `runWithModelFallback`, `runEmbeddedPiAgent`,
 * `runCliAgent`, `enqueueCliRun`, or `AcpSessionManager`. Only external boundaries (the CLI subprocess spawner,
 * ACP runtime adapter stream, and harness routing endpoint check) are test doubles.
 */

const hoisted = vi.hoisted(() => ({
  supervisorSpawnMock: vi.fn(),
}));

vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, openaiPlugin, ollamaPlugin]);

vi.mock("../agents/model-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/model-catalog.js")>()),
  loadModelCatalog: vi.fn(async () => []),
}));

vi.mock("../process/supervisor/index.js", () => ({
  getProcessSupervisor: () => ({
    spawn: (...args: unknown[]) => hoisted.supervisorSpawnMock(...args),
    cancel: vi.fn(),
    cancelScope: vi.fn(),
    reconcileOrphans: vi.fn(),
    getRecord: vi.fn(),
  }),
}));

vi.mock("../acp/control-plane/harness-endpoint.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../acp/control-plane/harness-endpoint.runtime.js")>()),
  harnessPoolRoutingAccount: async () => "routes",
  harnessSessionWasRouted: async () => true,
  readHarnessEndpointModels: async () => ({ provider: "openai-codex", main: "gpt-5.2-codex", served: [] }),
  ensureHarnessSessionKey: async () => ({ keyId: "ak_test" }),
  endTakenHarnessSessionKey: async () => {},
  checkHarnessSessionPoolAllowed: async () => ({ ok: true as const }),
}));

const { createA2aTestEnvironment } = await import("../a2a/a2a.test-helpers.js");
const { getAcpSessionManager, __testing: acpManagerTesting } = await import("../acp/control-plane/manager.js");
const { registerAcpRuntimeBackend, unregisterAcpRuntimeBackend } = await import("../acp/runtime/registry.js");
const { enqueueCliRun } = await import("../agents/cli-runner/helpers.js");
const { compactEmbeddedPiSession } = await import("../agents/pi-embedded-runner/compact.js");
const { resolveSessionLane } = await import("../agents/pi-embedded-runner/lanes.js");
const { createGatewaySessionInputDeliveryService } = await import("../agents/session-input/gateway.js");
const { createSessionInputQueueStore } = await import("../agents/session-input/store.js");
const { resetModelFallbackFixture, seedConnectedRoutingDefaultChain } =
  await import("../agents/test-helpers/model-fallback-config-fixture.js");
const { clearConfigCache, clearRuntimeConfigSnapshot } = await import("../config/config.js");
const { clearSessionStoreCacheForTest, mutateSessionStoreEntry } = await import("../config/sessions.js");
const { toSubagentWaitResult } = await import("../gateway/agent-wait-result.js");
const { clearGatewayComposerQueueService, setGatewayComposerQueueService } =
  await import("../gateway/composer-queue-runtime.js");
const { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } = await import("../gateway/method-scopes.js");
const { chatHandlers } = await import("../gateway/server-methods/chat.js");
const {
  __testing: serverPlugins,
  runGatewaySubagentFromSessionInput,
  setFallbackGatewayContext,
  setFallbackGatewayContextResolver,
} = await import("../gateway/server-plugins.js");
const { loadSessionEntry } = await import("../gateway/session-utils.js");
const { onAgentEvent } = await import("../infra/agent-events.js");
const { getPlayerOneDb } = await import("../player-one-db/database.js");
const { enqueueCommandInLane, getQueueSize, resetAllLanes } = await import("../process/command-queue.js");
const { defaultRuntime } = await import("../runtime.js");
const { agentCommand } = await import("./agent.js");

let env: ReturnType<typeof createA2aTestEnvironment>;
let previousHome: string | undefined;

function operatorClient() {
  return {
    connId: "conn-operator",
    connect: { device: { id: "dev-operator" }, scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE] },
  };
}

beforeEach(() => {
  hoisted.supervisorSpawnMock.mockReset();
  env = createA2aTestEnvironment("withdraw-real-paths-");
  previousHome = process.env.HOME;
  process.env.HOME = env.directory;
  fs.writeFileSync(
    path.join(env.directory, "1p.json"),
    `${JSON.stringify({
      agents: {
        defaults: {
          workspace: path.join(env.directory, "workspace"),
          skipBootstrap: true,
        },
        list: [{ id: "general", default: true }, { id: "codex" }],
      },
      acp: {
        enabled: true,
        backend: "acpx-real-test",
        allowedAgents: ["codex"],
        dispatch: { enabled: true },
      },
      session: { mainKey: "main" },
    })}\n`,
  );
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  clearSessionStoreCacheForTest();
});

afterEach(() => {
  unregisterAcpRuntimeBackend("acpx-real-test");
  acpManagerTesting.resetAcpSessionManagerForTests();
  resetAllLanes();
  clearGatewayComposerQueueService();
  setFallbackGatewayContextResolver(() => undefined);
  resetModelFallbackFixture();
  clearSessionStoreCacheForTest();
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  if (previousHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = previousHome;
  }
  env.dispose();
});

describe("real-path withdrawal across skipped primary fallback, CLI queue, and ACP actor queue", () => {
  it("withdraws a queued pre-turn compaction from the real session lane without calling onStarted", async () => {
    const sessionKey = "agent:general:aa:real-compact";
    const lane = resolveSessionLane(sessionKey);
    const cfg = loadSessionEntry(sessionKey).cfg;
    const sessionFile = path.join(env.directory, "compact-real.jsonl");
    fs.writeFileSync(sessionFile, "");

    let releaseLane!: () => void;
    const laneHolder = enqueueCommandInLane(
      lane,
      () =>
        new Promise<void>((resolve) => {
          releaseLane = resolve;
        }),
    );
    expect(getQueueSize(lane)).toBe(1);

    const withdraw = new AbortController();
    const onStarted = vi.fn();
    try {
      const compactPromise = compactEmbeddedPiSession({
        sessionId: "session-real-compact",
        sessionKey,
        sessionFile,
        workspaceDir: path.join(env.directory, "workspace"),
        config: cfg,
        force: true,
        trigger: "local_player_one",
        withdrawSignal: withdraw.signal,
        onStarted,
      });

      await vi.waitFor(() => expect(getQueueSize(lane)).toBe(2), { timeout: 10_000, interval: 20 });
      expect(onStarted).not.toHaveBeenCalled();

      withdraw.abort(new Error("operator takes precedence"));
      await expect(compactPromise).rejects.toMatchObject({
        name: "CommandLaneWithdrawnError",
        commandLaneCancelled: true,
      });
      expect(onStarted).not.toHaveBeenCalled();
      expect(getQueueSize(lane)).toBe(1);
    } finally {
      releaseLane();
      await laneHolder;
    }
  }, 30_000);

  it("withdraws the fallback candidate in the real session lane when the primary model is skipped without running", async () => {
    const sessionKey = "agent:general:aa:real-skipped-primary";
    const lane = resolveSessionLane(sessionKey);
    const clientMessageId = "teammate:real-skipped-primary";

    seedConnectedRoutingDefaultChain(["anthropic/claude-test-opus-d", "openai/gpt-5.2"]);
    // Put anthropic:default on cooldown so real runWithModelFallback skips primary without running it and
    // dispatches openai/gpt-5.2 with fallbackTransition !== undefined while runStarted is still false.
    const agentDir = path.join(env.directory, "agents", "general", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        profiles: {
          "anthropic:default": { type: "api_key", provider: "anthropic", key: "test-key-a" }, // secret-scan-ok
          "openai:default": { type: "api_key", provider: "openai", key: "test-key-o" }, // secret-scan-ok
        },
        usageStats: {
          "anthropic:default": {
            usageCooldownUntil: Date.now() + 24 * 60 * 60_000,
            usageCooldownReason: "weekly-limit",
          },
        },
        arcUse: {
          "anthropic:default": { allowed: true, by: "operator", at: "2026-12-24T07:00:00Z" },
          "openai:default": { allowed: true, by: "operator", at: "2026-12-24T07:00:00Z" },
        },
        accountPlace: {
          "anthropic:default": "routable",
          "openai:default": "routable",
        },
      }),
    );

    const store = createSessionInputQueueStore(getPlayerOneDb());
    store.enqueue({
      sessionKey,
      idempotencyKey: clientMessageId,
      input: { kind: "user", text: "Queued behind skipped primary" },
    });

    await mutateSessionStoreEntry({
      storePath: loadSessionEntry(sessionKey).storePath,
      sessionKey,
      mutate: () => ({ sessionId: "session-real-skipped-primary", updatedAt: Date.now() }),
    });

    let releaseLane!: () => void;
    const laneHolder = enqueueCommandInLane(
      lane,
      () =>
        new Promise<void>((resolve) => {
          releaseLane = resolve;
        }),
    );
    expect(getQueueSize(lane)).toBe(1);

    const withdraw = new AbortController();
    let onTurnStartedCount = 0;
    const lifecycleErrors: unknown[] = [];
    const stopListening = onAgentEvent((evt) => {
      if (evt.runId === "run-real-skipped-primary" && evt.stream === "lifecycle" && evt.data.phase === "error") {
        lifecycleErrors.push(evt.data.error);
      }
    });

    try {
      const cmdPromise = agentCommand(
        {
          message: "Queued behind skipped primary",
          sessionKey,
          clientMessageId,
          runId: "run-real-skipped-primary",
          deliver: false,
          withdrawSignal: withdraw.signal,
          onTurnStarted: () => {
            onTurnStartedCount += 1;
          },
        },
        defaultRuntime,
      );

      // Wait until real runEmbeddedPiAgent has queued candidate 2 on the real session lane behind laneHolder.
      await vi.waitFor(() => expect(getQueueSize(lane)).toBe(2), { timeout: 15_000, interval: 20 });
      expect(onTurnStartedCount).toBe(0);

      withdraw.abort(new Error("operator takes precedence"));
      await expect(cmdPromise).rejects.toMatchObject({ code: "TURN_GIVEN_BACK" });
      expect(onTurnStartedCount).toBe(0);
      expect(lifecycleErrors).toEqual([]);
      expect(getQueueSize(lane)).toBe(1);
    } finally {
      releaseLane();
      await laneHolder;
      stopListening();
    }
  }, 60_000);

  it("withdraws a queued CLI turn in real enqueueCliRun without calling onTurnStarted or spawning", async () => {
    const sessionKey = "agent:general:aa:real-cli-queue";
    const clientMessageId = "teammate:real-cli-queued";

    seedConnectedRoutingDefaultChain(["codex-cli/gpt-5.2-codex"]);
    const store = createSessionInputQueueStore(getPlayerOneDb());
    store.enqueue({
      sessionKey,
      idempotencyKey: clientMessageId,
      input: { kind: "user", text: "Waiting CLI prompt" },
    });

    await mutateSessionStoreEntry({
      storePath: loadSessionEntry(sessionKey).storePath,
      sessionKey,
      mutate: () => ({
        sessionId: "session-real-cli-queue",
        providerOverride: "codex-cli",
        modelOverride: "gpt-5.2-codex",
        messageOrigin: "operator",
        updatedAt: Date.now(),
      }),
    });

    let enteredFirst!: () => void;
    const firstInQueue = new Promise<void>((resolve) => {
      enteredFirst = resolve;
    });
    let releaseFirst!: () => void;
    const firstCli = enqueueCliRun("codex-cli", async () => {
      enteredFirst();
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      return "first-cli-done";
    });
    await firstInQueue;

    const withdraw = new AbortController();
    let onTurnStartedCount = 0;
    const lifecycleErrors: unknown[] = [];
    const stopListening = onAgentEvent((evt) => {
      if (evt.runId === "run-real-cli-queue" && evt.stream === "lifecycle" && evt.data.phase === "error") {
        lifecycleErrors.push(evt.data.error);
      }
    });

    try {
      const cmdPromise = agentCommand(
        {
          message: "Waiting CLI prompt",
          sessionKey,
          clientMessageId,
          runId: "run-real-cli-queue",
          deliver: false,
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
          inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
          withdrawSignal: withdraw.signal,
          onTurnStarted: () => {
            onTurnStartedCount += 1;
          },
        },
        defaultRuntime,
      );

      // Give real agentCommand -> runWithModelFallback -> runCliAgent time to park inside real enqueueCliRun.
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(onTurnStartedCount).toBe(0);
      expect(hoisted.supervisorSpawnMock).not.toHaveBeenCalled();

      withdraw.abort(new Error("operator takes precedence"));
      await expect(cmdPromise).rejects.toMatchObject({ code: "TURN_GIVEN_BACK" });
      expect(onTurnStartedCount).toBe(0);
      expect(hoisted.supervisorSpawnMock).not.toHaveBeenCalled();
      expect(lifecycleErrors).toEqual([]);
    } finally {
      releaseFirst();
      await firstCli;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(hoisted.supervisorSpawnMock).not.toHaveBeenCalled();
      stopListening();
    }
  }, 60_000);

  it.each(["with runId", "without runId"] as const)(
    "withdraws a waiting ACP turn on gateway chat.abort %s so the operator runs first, then runs the agent once",
    async (abortKind) => {
      const acpChat = `agent:codex:acp:stop-order-${abortKind.replaceAll(" ", "-").toLowerCase()}`;
      const startedPrompts: string[] = [];
      const seenRequestIds: Array<{ label: string; requestId: string }> = [];
      let reply1Entered!: () => void;
      const reply1Running = new Promise<void>((resolve) => {
        reply1Entered = resolve;
      });
      let releaseReply1!: () => void;
      const reply1Gate = new Promise<void>((resolve) => {
        releaseReply1 = resolve;
      });

      const cancelSpy = vi.fn(async () => {});
      const runtime: AcpRuntime = {
        ensureSession: vi.fn(async (input) => ({
          sessionKey: input.sessionKey,
          backend: "acpx-real-test",
          runtimeSessionName: `${input.sessionKey}:runtime`,
        })),
        runTurn: vi.fn(async function* (input) {
          if (input.requestId === "run-acp-reply-1") {
            reply1Entered();
            await reply1Gate;
            yield { type: "done" as const, stopReason: "cancelled" };
            return;
          }
          const label = input.text.includes("Operator ACP first")
            ? "op-acp-1"
            : input.text.includes("Agent ACP follow-up")
              ? "agent-acp-1"
              : input.requestId;
          startedPrompts.push(label);
          seenRequestIds.push({ label, requestId: input.requestId });
          yield { type: "text_delta" as const, text: `reply:${label}` };
          yield { type: "done" as const, stopReason: "end_turn" };
        }),
        getCapabilities: vi.fn(
          async (): Promise<AcpRuntimeCapabilities> => ({
            controls: ["session/set_mode", "session/set_config_option", "session/status"],
          }),
        ),
        getStatus: vi.fn(async () => ({ summary: "status=alive", details: { status: "alive" } })),
        setMode: vi.fn(async () => {}),
        setConfigOption: vi.fn(async () => {}),
        routesThroughEndpoint: () => true,
        cancel: cancelSpy,
        close: vi.fn(async () => {}),
      };
      registerAcpRuntimeBackend({
        id: "acpx-real-test",
        runtime,
        healthy: () => true,
      });

      await mutateSessionStoreEntry({
        storePath: loadSessionEntry(acpChat).storePath,
        sessionKey: acpChat,
        mutate: () => ({
          sessionId: "session-acp-stop-order",
          messageOrigin: "operator",
          updatedAt: Date.now(),
          acp: {
            backend: "acpx-real-test",
            agent: "codex",
            runtimeSessionName: `${acpChat}:runtime`,
            mode: "persistent",
            state: "idle",
            lastActivityAt: Date.now(),
          },
        }),
      });

      const context = createChatAbortContext({
        dedupe: new Map(),
        addChatRun: vi.fn(),
        registerToolEventRecipient: vi.fn(),
        getSessionEventSubscriberConnIds: () => new Set<string>(),
        loadGatewayModelCatalog: async () => [],
        logGateway: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
      });
      setFallbackGatewayContext(context as unknown as GatewayRequestContext);
      const store = createSessionInputQueueStore(getPlayerOneDb());
      const service = createGatewaySessionInputDeliveryService({
        store,
        logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
        subagent: {
          waitForRun: async (params) =>
            toSubagentWaitResult(await serverPlugins.dispatchGatewayMethod<unknown>("agent.wait", { ...params })),
        },
        runFromStoredAuthority: runGatewaySubagentFromSessionInput,
      });
      setGatewayComposerQueueService(service);

      const lifecycleErrors: Array<{ runId: string; error: unknown }> = [];
      const stopListening = onAgentEvent((evt) => {
        if (evt.stream === "lifecycle" && evt.data.phase === "error") {
          lifecycleErrors.push({ runId: evt.runId, error: evt.data.error });
        }
      });

      try {
        // Queue the agent's message BEFORE reply1 starts so its queuedAt is older than reply1.startedAt:
        // when service.start() dispatches it, real AcpSessionManager.cancelTurnForNewPrompt leaves reply1
        // running and parks the agent turn in the real actorQueue.
        const agentDelivered = await service.deliver({
          sessionKey: acpChat,
          idempotencyKey: "agent-acp-1",
          input: {
            kind: "user",
            text: "Agent ACP follow-up",
            inputProvenance: {
              kind: "inter_session",
              sourceSessionKey: "agent:lead:main",
              sourceTool: "teammate",
              origin: "operator",
            },
          },
          steerMode: "defer",
        });
        const agentDispatchId = service.readRunDispatchIdForGateway(agentDelivered.deliveryId);
        expect(agentDispatchId).toBeTruthy();
        await new Promise((resolve) => setTimeout(resolve, 10));

        // Start an active ACP turn holding the real AcpSessionManager actorQueue.
        const reply1Abort = new AbortController();
        reply1Abort.signal.addEventListener("abort", () => releaseReply1(), { once: true });
        context.chatAbortControllers.set("run-acp-reply-1", {
          controller: reply1Abort,
          sessionId: "session-acp-stop-order",
          sessionKey: acpChat,
          startedAtMs: Date.now(),
          expiresAtMs: Date.now() + 60_000,
          ownerConnId: "conn-operator",
          ownerDeviceId: "dev-operator",
          origin: "chat",
        } as never);
        const acpManager = getAcpSessionManager();
        const cfg = loadSessionEntry(acpChat).cfg;
        const reply1Promise = acpManager.runTurn({
          cfg,
          sessionKey: acpChat,
          text: "Active reply 1",
          mode: "prompt",
          requestId: "run-acp-reply-1",
          signal: reply1Abort.signal,
        });
        await Promise.race([
          reply1Running,
          reply1Promise.then(() => {
            throw new Error("reply1 exited before entering runtime.runTurn");
          }),
        ]);

        // Start the session-input delivery service so it hands out agent-acp-1 to real agent RPC -> ACP actorQueue.
        service.start();

        // Wait until the real agent RPC has registered the waiting ACP run in chatAbortControllers
        // AND parked it in the real AcpSessionManager actorQueue behind reply1.
        await vi.waitFor(
          () => {
            expect(context.chatAbortControllers.size).toBe(2);
            expect(acpManager.getObservabilitySnapshot(cfg).turns.queueDepth).toBe(2);
          },
          { timeout: 15_000, interval: 20 },
        );
        expect(startedPrompts).toEqual([]);
        expect(cancelSpy).not.toHaveBeenCalled();

        // Operator queues their own message and presses Stop.
        service.enqueueComposerMessage({
          delivery: {
            sessionKey: acpChat,
            idempotencyKey: "op-acp-1",
            input: { kind: "user", text: "Operator ACP first" },
            steerMode: "defer",
          },
          displayText: "Operator ACP first",
          steerMode: "defer",
          steerProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
          operatorConnection: true,
          composerAuthor: { ownerAuthority: true },
        });

        const respond = await invokeChatAbortHandler({
          handler: chatHandlers["chat.abort"],
          context,
          request:
            abortKind === "with runId" ? { sessionKey: acpChat, runId: "run-acp-reply-1" } : { sessionKey: acpChat },
          client: operatorClient(),
        });
        expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true, aborted: true }));
        await reply1Promise.catch(() => undefined);

        await vi.waitFor(
          () =>
            expect({ queued: store.countQueued(), startedPrompts }).toEqual({
              queued: 0,
              startedPrompts: ["op-acp-1", "agent-acp-1"],
            }),
          { timeout: 15_000, interval: 25 },
        );
        await service.waitForIdle();

        expect(startedPrompts).toEqual(["op-acp-1", "agent-acp-1"]);
        expect(seenRequestIds.filter((entry) => entry.label === "agent-acp-1")).toEqual([
          { label: "agent-acp-1", requestId: agentDispatchId },
        ]);
        expect(lifecycleErrors).toEqual([]);
        expect(store.get(agentDelivered.deliveryId)).toBeUndefined();
      } finally {
        releaseReply1();
        stopListening();
        service.stop();
      }
    },
    60_000,
  );
});
