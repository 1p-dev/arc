import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import ollamaPlugin from "../../../extensions/ollama/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { createChatAbortContext, invokeChatAbortHandler } from "./chat.abort.test-helpers.js";
import type { GatewayRequestContext } from "./types.js";

/**
 * End-to-end Stop ordering through the real gateway (`chat.abort`, `agent`, `agent.wait`), real agent command
 * (`commands/agent.ts`), real session-input service (`service.ts`), and real session lane (`command-queue.ts`).
 * The model run is the double and waits in the real session lane with `withdrawSignal`, mirroring `runEmbeddedPiAgent`.
 */

const embeddedRun = vi.hoisted(() => vi.fn());

vi.mock("../../agents/pi-embedded.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/pi-embedded.js")>()),
  runEmbeddedPiAgent: embeddedRun,
}));

vi.mock("../../agents/model-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/model-catalog.js")>()),
  loadModelCatalog: vi.fn(async () => []),
}));

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, ollamaPlugin]);

const { createA2aTestEnvironment } = await import("../../a2a/a2a.test-helpers.js");
const { resolveSessionLane } = await import("../../agents/pi-embedded-runner/lanes.js");
const { createGatewaySessionInputDeliveryService, resolveTranscriptPath } =
  await import("../../agents/session-input/gateway.js");
const { createSessionInputQueueStore } = await import("../../agents/session-input/store.js");
const { resetModelFallbackFixture, seedConnectedRoutingDefaultChain } =
  await import("../../agents/test-helpers/model-fallback-config-fixture.js");
const { clearConfigCache, clearRuntimeConfigSnapshot } = await import("../../config/config.js");
const { clearSessionStoreCacheForTest, mutateSessionStoreEntry } = await import("../../config/sessions.js");
const { emitAgentEvent, onAgentEvent } = await import("../../infra/agent-events.js");
const { getPlayerOneDb } = await import("../../player-one-db/database.js");
const { enqueueCommandInLane, getQueueSize, resetAllLanes } = await import("../../process/command-queue.js");
const { readClientMessageId } = await import("../../sessions/client-message-id.js");
const { ensureSessionTranscriptHeader } = await import("../../config/sessions/transcript.js");
const { toSubagentWaitResult } = await import("../agent-wait-result.js");
const { clearGatewayComposerQueueService, setGatewayComposerQueueService } =
  await import("../composer-queue-runtime.js");
const { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } = await import("../method-scopes.js");
const {
  __testing: serverPlugins,
  runGatewaySubagentFromSessionInput,
  setFallbackGatewayContext,
  setFallbackGatewayContextResolver,
} = await import("../server-plugins.js");
const { loadSessionEntry } = await import("../session-utils.js");
const { chatHandlers, abortSessionRunsForComposerStop } = await import("./chat.js");
const { chatQueueHandlers } = await import("./chat-queue.js");
const { isSessionHalted } = await import("../session-lifecycle-state.js");
const { createEmbeddedRunQueueHandle, stopEmbeddedRun } =
  await import("../../agents/pi-embedded-runner/run/queue-handle.js");
const { clearActiveEmbeddedRun, setActiveEmbeddedRun } = await import("../../agents/pi-embedded-runner/runs.js");
const { flushPendingMidTurnSteersForSession } = await import("../../agents/steering-pending.js");
const { holdRunTurnOrigin, resetRunTurnOriginsForTest } = await import("../../agents/turn-origin.js");

let chatSeq = 0;
let CHAT = "agent:general:aa:stop-operator-first-gw-0";
let SESSION_ID = "session-stop-operator-first-gw-0";
let LANE = resolveSessionLane(CHAT);

let env: ReturnType<typeof createA2aTestEnvironment>;
let previousHome: string | undefined;
let store: ReturnType<typeof createSessionInputQueueStore>;
let service: ReturnType<typeof createGatewaySessionInputDeliveryService>;
let context: ReturnType<typeof createChatAbortContext>;

function operatorClient() {
  return {
    connId: "conn-operator",
    connect: {
      role: "operator",
      device: { id: "dev-operator" },
      client: { id: "player-one-control-ui", mode: "webchat" },
      scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
    },
  };
}

function writeOnlyClient() {
  return {
    connId: "conn-write-only",
    connect: { device: { id: "dev-write-only" }, scopes: [READ_SCOPE, WRITE_SCOPE] },
  };
}

function softwareCallerClient() {
  return {
    connId: "conn-software",
    connect: { device: { id: "dev-software" }, scopes: [READ_SCOPE, WRITE_SCOPE] },
    internal: {
      platformCaller: {
        actor: "bot-app",
        scopes: [READ_SCOPE, WRITE_SCOPE],
      },
    },
  };
}

function transcriptUserIds(): string[] {
  const transcript = resolveTranscriptPath(CHAT);
  if (!transcript || !fs.existsSync(transcript)) {
    return [];
  }
  return fs
    .readFileSync(transcript, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as { type?: string; message?: { role?: string } })
    .filter((entry) => entry.type === "message" && entry.message?.role === "user")
    .map((entry) => readClientMessageId(entry.message) ?? "");
}

function startProcess(): void {
  context = createChatAbortContext({
    dedupe: new Map(),
    addChatRun: vi.fn(),
    registerToolEventRecipient: vi.fn(),
    getSessionEventSubscriberConnIds: () => new Set<string>(),
    loadGatewayModelCatalog: async () => [],
    logGateway: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
  });
  setFallbackGatewayContext(context as unknown as GatewayRequestContext);
  store = createSessionInputQueueStore(getPlayerOneDb());
  service = createGatewaySessionInputDeliveryService({
    store,
    logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    subagent: {
      waitForRun: async (params) =>
        toSubagentWaitResult(await serverPlugins.dispatchGatewayMethod<unknown>("agent.wait", { ...params })),
    },
    runFromStoredAuthority: runGatewaySubagentFromSessionInput,
  });
  setGatewayComposerQueueService(service);
  service.start();
}

beforeEach(async () => {
  chatSeq += 1;
  CHAT = `agent:general:aa:stop-operator-first-gw-${chatSeq}`;
  SESSION_ID = `session-stop-operator-first-gw-${chatSeq}`;
  LANE = resolveSessionLane(CHAT);
  env = createA2aTestEnvironment("stop-operator-first-gw-");
  previousHome = process.env.HOME;
  process.env.HOME = env.directory;
  fs.writeFileSync(
    path.join(env.directory, "1p.json"),
    `${JSON.stringify({
      agents: {
        defaults: { workspace: path.join(env.directory, "workspace"), skipBootstrap: true },
        list: [{ id: "general", default: true }],
      },
      session: { mainKey: "main" },
    })}\n`,
  );
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  clearSessionStoreCacheForTest();
  seedConnectedRoutingDefaultChain(["anthropic/claude-test-opus-d"]);
  await mutateSessionStoreEntry({
    storePath: loadSessionEntry(CHAT).storePath,
    sessionKey: CHAT,
    mutate: () => ({ sessionId: SESSION_ID, updatedAt: Date.now() }),
  });

  startProcess();
});

afterEach(async () => {
  service.stop();
  await new Promise<void>((resolve) => setImmediate(resolve));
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

/** Start an active reply holding the real session lane and registered in `chatAbortControllers`. */
function startActiveReplyInLane(runId: string): { done: Promise<void>; abortController: AbortController } {
  const abortController = new AbortController();
  context.chatAbortControllers.set(runId, {
    controller: abortController,
    sessionId: SESSION_ID,
    sessionKey: CHAT,
    startedAtMs: Date.now(),
    expiresAtMs: Date.now() + 60_000,
    ownerConnId: "conn-operator",
    ownerDeviceId: "dev-operator",
    origin: "chat",
  } as never);
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  void enqueueCommandInLane(LANE, async () => {
    await new Promise<void>((resolve) => {
      if (abortController.signal.aborted) {
        resolve();
        return;
      }
      abortController.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    context.chatAbortControllers.delete(runId);
    resolveDone();
  });
  return { done, abortController };
}

describe("gateway chat.abort withdraws a handed-out agent turn when operator messages wait", () => {
  it.each(["with runId", "without runId"] as const)(
    "runs the operator's message ahead of a waiting agent turn on chat.abort %s, and runs the agent's once",
    async (abortKind) => {
      const startedPrompts: string[] = [];
      const seenRunIds = new Map<string, string[]>();
      const lifecycleErrors: Array<{ runId: string; error: unknown }> = [];
      const stopListening = onAgentEvent((evt) => {
        if (evt.stream === "lifecycle" && evt.data.phase === "error") {
          lifecycleErrors.push({ runId: evt.runId, error: evt.data.error });
        }
      });

      embeddedRun.mockReset();
      embeddedRun.mockImplementation(
        async (params: {
          runId: string;
          sessionFile: string;
          sessionId: string;
          prompt: string;
          clientMessageId?: string;
          abortSignal?: AbortSignal;
          withdrawSignal?: AbortSignal;
          onRunStarted?: () => void;
          onAgentEvent?: (evt: { stream: string; data?: Record<string, unknown> }) => void;
        }) => {
          const msgKey = params.clientMessageId ?? params.prompt;
          seenRunIds.set(msgKey, [...(seenRunIds.get(msgKey) ?? []), params.runId]);
          return await enqueueCommandInLane(
            LANE,
            async () => {
              params.onRunStarted?.();
              params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
              emitAgentEvent({
                runId: params.runId,
                sessionKey: CHAT,
                stream: "lifecycle",
                data: { phase: "start", startedAt: Date.now() },
              });
              startedPrompts.push(params.clientMessageId ?? params.prompt);
              await ensureSessionTranscriptHeader({
                sessionFile: params.sessionFile,
                sessionId: params.sessionId,
              });
              fs.appendFileSync(
                params.sessionFile,
                `${JSON.stringify({
                  type: "message",
                  id: `msg-${params.runId}-${startedPrompts.length}`,
                  parentId: null,
                  timestamp: new Date().toISOString(),
                  message: {
                    role: "user",
                    content: [{ type: "text", text: params.prompt }],
                    ...(params.clientMessageId ? { __playerOne: { clientMessageId: params.clientMessageId } } : {}),
                  },
                })}\n`,
              );
              return {
                payloads: [{ text: `reply:${params.clientMessageId ?? params.prompt}` }],
                meta: {
                  durationMs: 5,
                  agentMeta: { sessionId: params.sessionId, provider: "anthropic", model: "claude-test-opus-d" },
                },
              };
            },
            { signal: params.withdrawSignal },
          );
        },
      );

      try {
        const reply1 = startActiveReplyInLane("run-reply-1");
        expect(getQueueSize(LANE)).toBe(1);

        const agentDelivered = await service.deliver({
          sessionKey: CHAT,
          idempotencyKey: "agent-msg-1",
          input: {
            kind: "user",
            text: "Agent follow-up",
            inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:lead:main", origin: "operator" },
          },
          steerMode: "defer",
        });

        await vi.waitFor(() => expect(getQueueSize(LANE)).toBe(2), { timeout: 20_000, interval: 20 });
        expect(startedPrompts).toEqual([]);

        service.enqueueComposerMessage({
          delivery: {
            sessionKey: CHAT,
            idempotencyKey: "op-msg-1",
            input: { kind: "user", text: "Operator first" },
            steerMode: "defer",
          },
          displayText: "Operator first",
          steerMode: "defer",
          steerProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
          operatorConnection: true,
          composerAuthor: { ownerAuthority: true },
        });

        const abortPromise = invokeChatAbortHandler({
          handler: chatHandlers["chat.abort"],
          context,
          request: abortKind === "with runId" ? { sessionKey: CHAT, runId: "run-reply-1" } : { sessionKey: CHAT },
          client: operatorClient(),
        });
        // Withdrawal and queue settlement happen synchronously before chat.abort yields on async cooldown cleanup.
        expect(getQueueSize(LANE)).toBe(1);
        const respond = await abortPromise;
        expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true, aborted: true }));
        await reply1.done;

        await vi.waitFor(
          () =>
            expect({ queued: store.countQueued(), startedPrompts }).toEqual({
              queued: 0,
              startedPrompts: ["op-msg-1", "agent-msg-1"],
            }),
          { timeout: 10_000, interval: 25 },
        );
        await service.waitForIdle();

        expect(startedPrompts).toEqual(["op-msg-1", "agent-msg-1"]);
        // Proves the withdrawn row really re-ran through the real agent RPC under the exact same runDispatchId.
        const agentRunIds = seenRunIds.get("agent-msg-1") ?? [];
        expect(agentRunIds).toHaveLength(2);
        expect(agentRunIds[0]).toBe(agentRunIds[1]);
        expect(transcriptUserIds()).toEqual(["op-msg-1", "agent-msg-1"]);
        expect(lifecycleErrors).toEqual([]);
        expect(store.get(agentDelivered.deliveryId)).toBeUndefined();
      } finally {
        stopListening();
      }
    },
    60_000,
  );

  it("stops an already-started agent turn on chat.abort without giving it back or running it a second time", async () => {
    let agentEntered!: () => void;
    const agentStarted = new Promise<void>((resolve) => {
      agentEntered = resolve;
    });
    const startedPrompts: string[] = [];

    embeddedRun.mockReset();
    embeddedRun.mockImplementation(
      async (params: {
        runId: string;
        sessionFile: string;
        sessionId: string;
        prompt: string;
        clientMessageId?: string;
        abortSignal?: AbortSignal;
        withdrawSignal?: AbortSignal;
        onRunStarted?: () => void;
        onAgentEvent?: (evt: { stream: string; data?: Record<string, unknown> }) => void;
      }) => {
        return await enqueueCommandInLane(
          LANE,
          async () => {
            params.onRunStarted?.();
            params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
            emitAgentEvent({
              runId: params.runId,
              sessionKey: CHAT,
              stream: "lifecycle",
              data: { phase: "start", startedAt: Date.now() },
            });
            startedPrompts.push(params.clientMessageId ?? params.prompt);
            await ensureSessionTranscriptHeader({
              sessionFile: params.sessionFile,
              sessionId: params.sessionId,
            });
            if (params.clientMessageId === "agent-running") {
              agentEntered();
              await new Promise<void>((resolve) => {
                if (params.abortSignal?.aborted) {
                  resolve();
                  return;
                }
                params.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
              });
              return {
                payloads: [],
                meta: {
                  durationMs: 5,
                  aborted: true,
                  stoppedBeforePrompt: true,
                  agentMeta: { sessionId: params.sessionId, provider: "anthropic", model: "claude-test-opus-d" },
                },
              };
            }
            fs.appendFileSync(
              params.sessionFile,
              `${JSON.stringify({
                type: "message",
                id: `msg-${params.runId}`,
                parentId: null,
                timestamp: new Date().toISOString(),
                message: {
                  role: "user",
                  content: [{ type: "text", text: params.prompt }],
                  ...(params.clientMessageId ? { __playerOne: { clientMessageId: params.clientMessageId } } : {}),
                },
              })}\n`,
            );
            return {
              payloads: [{ text: "reply:op" }],
              meta: {
                durationMs: 5,
                agentMeta: { sessionId: params.sessionId, provider: "anthropic", model: "claude-test-opus-d" },
              },
            };
          },
          { signal: params.withdrawSignal },
        );
      },
    );

    await service.deliver({
      sessionKey: CHAT,
      idempotencyKey: "agent-running",
      input: {
        kind: "user",
        text: "Agent already running",
        inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:lead:main", origin: "operator" },
      },
      steerMode: "defer",
    });
    await agentStarted;

    service.enqueueComposerMessage({
      delivery: {
        sessionKey: CHAT,
        idempotencyKey: "op-after-started",
        input: { kind: "user", text: "Operator next" },
        steerMode: "defer",
      },
      displayText: "Operator next",
      steerMode: "defer",
      steerProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
      operatorConnection: true,
      composerAuthor: { ownerAuthority: true },
    });

    const respond = await invokeChatAbortHandler({
      handler: chatHandlers["chat.abort"],
      context,
      request: { sessionKey: CHAT },
      client: operatorClient(),
    });
    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true, aborted: true }));

    await vi.waitFor(() => expect(store.countQueued()).toBe(0), { timeout: 20_000, interval: 25 });
    await service.waitForIdle();

    expect(startedPrompts).toEqual(["agent-running", "op-after-started"]);
    expect(transcriptUserIds()).toEqual(["agent-running", "op-after-started"]);
  }, 60_000);

  it("does not withdraw a waiting agent turn on non-operator Stop or chat.queue.resume", async () => {
    const startedPrompts: string[] = [];
    embeddedRun.mockReset();
    embeddedRun.mockImplementation(
      async (params: {
        runId: string;
        sessionFile: string;
        sessionId: string;
        prompt: string;
        clientMessageId?: string;
        withdrawSignal?: AbortSignal;
        onRunStarted?: () => void;
        onAgentEvent?: (evt: { stream: string; data?: Record<string, unknown> }) => void;
      }) => {
        return await enqueueCommandInLane(
          LANE,
          async () => {
            params.onRunStarted?.();
            params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
            startedPrompts.push(params.clientMessageId ?? params.prompt);
            await ensureSessionTranscriptHeader({
              sessionFile: params.sessionFile,
              sessionId: params.sessionId,
            });
            fs.appendFileSync(
              params.sessionFile,
              `${JSON.stringify({
                type: "message",
                id: `msg-${params.runId}-${startedPrompts.length}`,
                parentId: null,
                timestamp: new Date().toISOString(),
                message: {
                  role: "user",
                  content: [{ type: "text", text: params.prompt }],
                  ...(params.clientMessageId ? { __playerOne: { clientMessageId: params.clientMessageId } } : {}),
                },
              })}\n`,
            );
            return {
              payloads: [{ text: `reply:${params.clientMessageId ?? params.prompt}` }],
              meta: {
                durationMs: 5,
                agentMeta: { sessionId: params.sessionId, provider: "anthropic", model: "claude-test-opus-d" },
              },
            };
          },
          { signal: params.withdrawSignal },
        );
      },
    );

    const abortController = new AbortController();
    context.chatAbortControllers.set("run-write-only", {
      controller: abortController,
      sessionId: SESSION_ID,
      sessionKey: CHAT,
      startedAtMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
      ownerConnId: "conn-write-only",
      ownerDeviceId: "dev-write-only",
      origin: "chat",
    } as never);
    let releaseReply!: () => void;
    const replyDone = new Promise<void>((resolve) => {
      releaseReply = resolve;
    });
    void enqueueCommandInLane(LANE, async () => {
      await new Promise<void>((resolve) => {
        if (abortController.signal.aborted) {
          resolve();
          return;
        }
        abortController.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      context.chatAbortControllers.delete("run-write-only");
      releaseReply();
    });

    await service.deliver({
      sessionKey: CHAT,
      idempotencyKey: "agent-stays-non-op",
      input: {
        kind: "user",
        text: "Agent stays",
        inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:lead:main", origin: "operator" },
      },
      steerMode: "defer",
    });
    await vi.waitFor(() => expect(getQueueSize(LANE)).toBe(2), { timeout: 20_000, interval: 20 });

    service.enqueueComposerMessage({
      delivery: {
        sessionKey: CHAT,
        idempotencyKey: "op-waiting-non-op-stop",
        input: { kind: "user", text: "Operator waiting" },
        steerMode: "defer",
      },
      displayText: "Operator waiting",
      steerMode: "defer",
      steerProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
      operatorConnection: true,
      composerAuthor: { ownerAuthority: true },
    });

    const resumeRespond = vi.fn();
    await chatQueueHandlers["chat.queue.resume"]({
      params: { sessionKey: CHAT },
      respond: resumeRespond as never,
      context: context as never,
      req: {} as never,
      client: operatorClient() as never,
      isWebchatConnect: () => false,
    });
    expect(resumeRespond).toHaveBeenCalledWith(true, expect.anything(), undefined);
    expect(getQueueSize(LANE)).toBe(2);

    // A software caller authorized to abort its own run on the session must still NOT withdraw the waiting agent turn.
    const softwareAbortController = new AbortController();
    context.chatAbortControllers.set("run-software-owned", {
      controller: softwareAbortController,
      sessionId: SESSION_ID,
      sessionKey: CHAT,
      startedAtMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
      ownerConnId: "conn-software",
      ownerSoftwareActor: "bot-app",
      origin: "chat",
    } as never);
    const softwareStop = abortSessionRunsForComposerStop({
      context: context as unknown as GatewayRequestContext,
      client: softwareCallerClient() as never,
      sessionKey: CHAT,
      canonicalKey: CHAT,
    });
    expect(softwareStop.ok).toBe(true);
    expect(getQueueSize(LANE)).toBe(2);

    const writeOnlyRespond = await invokeChatAbortHandler({
      handler: chatHandlers["chat.abort"],
      context,
      request: { sessionKey: CHAT, runId: "run-write-only" },
      client: writeOnlyClient(),
    });
    expect(writeOnlyRespond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true, aborted: true }));
    await replyDone;

    await vi.waitFor(() => expect(store.countQueued()).toBe(0), { timeout: 20_000, interval: 25 });
    await service.waitForIdle();

    expect(startedPrompts).toEqual(["agent-stays-non-op", "op-waiting-non-op-stop"]);
  }, 60_000);

  it("really runs a re-offered composer message through the real agent RPC after an unread steer is lost", async () => {
    const startedPrompts: string[] = [];
    embeddedRun.mockReset();
    embeddedRun.mockImplementation(
      async (params: {
        runId: string;
        sessionFile: string;
        sessionId: string;
        prompt: string;
        clientMessageId?: string;
        onRunStarted?: () => void;
        onAgentEvent?: (evt: { stream: string; data?: Record<string, unknown> }) => void;
      }) => {
        return await enqueueCommandInLane(LANE, async () => {
          params.onRunStarted?.();
          params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
          startedPrompts.push(params.clientMessageId ?? params.prompt);
          await ensureSessionTranscriptHeader({
            sessionFile: params.sessionFile,
            sessionId: params.sessionId,
          });
          fs.appendFileSync(
            params.sessionFile,
            `${JSON.stringify({
              type: "message",
              id: `msg-${params.runId}-${startedPrompts.length}`,
              parentId: null,
              timestamp: new Date().toISOString(),
              message: {
                role: "user",
                content: [{ type: "text", text: params.prompt }],
                ...(params.clientMessageId ? { __playerOne: { clientMessageId: params.clientMessageId } } : {}),
              },
            })}\n`,
          );
          return {
            payloads: [{ text: `reply:${params.clientMessageId ?? params.prompt}` }],
            meta: {
              durationMs: 5,
              agentMeta: { sessionId: params.sessionId, provider: "anthropic", model: "claude-test-opus-d" },
            },
          };
        });
      },
    );

    const activeAbort = new AbortController();
    const steeredQueue: unknown[] = [];
    const fakeSession = {
      isStreaming: true,
      messages: [] as unknown[],
      steer: vi.fn(async (text: string) => {
        steeredQueue.push({ text });
      }),
      clearQueue: vi.fn(() => {
        steeredQueue.length = 0;
        return { steering: [], followUp: [] };
      }),
      abort: vi.fn(),
      agent: {
        steer: vi.fn((msg: unknown) => {
          steeredQueue.push(msg);
        }),
        clearSteeringQueue: vi.fn(() => {
          steeredQueue.length = 0;
        }),
        state: { isStreaming: true, steeringQueue: steeredQueue },
      },
    };
    const handle = createEmbeddedRunQueueHandle({
      session: fakeSession as never,
      isCompacting: () => false,
      abort: () =>
        stopEmbeddedRun({
          session: fakeSession as never,
          runAbortController: activeAbort,
          reason: new Error("aborted"),
        }),
      origin: { provider: "webchat" },
      runAbortSignal: activeAbort.signal,
      runId: "run-reoffer-active",
    });
    const releaseOrigin = holdRunTurnOrigin("run-reoffer-active", { origin: "operator", passedOn: false }, CHAT);
    setActiveEmbeddedRun(SESSION_ID, handle, CHAT, "general");

    let releaseLane!: () => void;
    const laneDone = new Promise<void>((resolve) => {
      releaseLane = resolve;
    });
    void enqueueCommandInLane(LANE, async () => {
      await new Promise<void>((resolve) => {
        activeAbort.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      releaseOrigin();
      clearActiveEmbeddedRun(SESSION_ID, handle, CHAT);
      flushPendingMidTurnSteersForSession(SESSION_ID, () => false, "ended");
      releaseLane();
    });

    try {
      service.enqueueComposerMessage({
        delivery: {
          sessionKey: CHAT,
          idempotencyKey: "op-reoffered",
          input: { kind: "user", text: "Re-offered operator message" },
          steerMode: "interrupt",
        },
        displayText: "Re-offered operator message",
        steerMode: "interrupt",
        steerProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
        operatorConnection: true,
        composerAuthor: { ownerAuthority: true },
      });

      await vi.waitFor(
        () => expect(service.getComposerQueueSnapshot(CHAT).items.map((item) => item.state)).toEqual(["steered"]),
        { timeout: 10_000, interval: 20 },
      );

      activeAbort.abort();
      await laneDone;

      await vi.waitFor(() => expect(store.countQueued()).toBe(0), { timeout: 20_000, interval: 25 });
      await service.waitForIdle();

      expect(startedPrompts).toEqual(["op-reoffered"]);
      expect(transcriptUserIds()).toEqual(["op-reoffered"]);
    } finally {
      releaseOrigin();
      clearActiveEmbeddedRun(SESSION_ID, handle, CHAT);
      resetRunTurnOriginsForTest();
    }
  }, 60_000);

  it("does not lift a session halt when a turn is withdrawn before dispatch", async () => {
    service.stop();
    const haltedAt = Date.now() - 5_000;
    await mutateSessionStoreEntry({
      storePath: loadSessionEntry(CHAT).storePath,
      sessionKey: CHAT,
      mutate: (entry) => ({
        ...entry,
        sessionId: SESSION_ID,
        spawnedBy: "agent:lead:main",
        haltedAt,
        updatedAt: Date.now(),
      }),
    });
    expect(isSessionHalted(CHAT)).toBe(true);

    let enteredLeadPrepare!: () => void;
    const inLeadPrepare = new Promise<void>((resolve) => {
      enteredLeadPrepare = resolve;
    });
    let releaseLeadPrepare!: () => void;
    const leadPrepareGate = new Promise<void>((resolve) => {
      releaseLeadPrepare = resolve;
    });
    let enteredOpPrepare!: () => void;
    const inOpPrepare = new Promise<void>((resolve) => {
      enteredOpPrepare = resolve;
    });
    let releaseOpPrepare!: () => void;
    const opPrepareGate = new Promise<void>((resolve) => {
      releaseOpPrepare = resolve;
    });
    const runFromStoredAuthority = vi.fn(async () => ({ runId: "should-not-dispatch" }));

    const gatedService = createGatewaySessionInputDeliveryService({
      store,
      logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
      subagent: {
        waitForRun: async () => ({ status: "ok" }),
      },
      prepareAttachments: async (params) => {
        if (params.message === "Lead message") {
          enteredLeadPrepare();
          await leadPrepareGate;
          return { agentId: "general", message: "Lead message", attachments: [] };
        }
        enteredOpPrepare();
        await opPrepareGate;
        return { agentId: "general", message: params.message, attachments: [] };
      },
      runFromStoredAuthority,
    });
    setGatewayComposerQueueService(gatedService);
    gatedService.start();

    try {
      const leadDelivery = await gatedService.deliver({
        sessionKey: CHAT,
        idempotencyKey: "lead-withdrawn-before-halt-lift",
        input: {
          kind: "user",
          text: "Lead message",
          attachments: [
            {
              workspaceId: "ws-1",
              path: "notes.txt",
              fileName: "notes.txt",
              mimeType: "text/plain",
              size: 12,
            },
          ],
          inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:lead:main", origin: "operator" },
        },
        steerMode: "defer",
      });
      await inLeadPrepare;

      gatedService.enqueueComposerMessage({
        delivery: {
          sessionKey: CHAT,
          idempotencyKey: "op-waits-on-halted",
          input: {
            kind: "user",
            text: "Operator waits",
            attachments: [
              {
                workspaceId: "ws-1",
                path: "op-notes.txt",
                fileName: "op-notes.txt",
                mimeType: "text/plain",
                size: 10,
              },
            ],
          },
          steerMode: "defer",
        },
        displayText: "Operator waits",
        steerMode: "defer",
        steerProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
        operatorConnection: true,
        composerAuthor: { ownerAuthority: true },
      });
      expect(gatedService.withdrawWaitingTurnForOperator(CHAT)).toBe(true);

      // Releasing lead's prepare lets it hit the pre-dispatch withdrawal check BEFORE liftHaltBeforeTurn,
      // give back with 0 attempts, and hand the session to the operator message (which pauses in prepareAttachments
      // BEFORE the operator's own turn would lift the halt).
      releaseLeadPrepare();
      await inOpPrepare;

      expect(isSessionHalted(CHAT)).toBe(true);
      const leadRow = store.get(leadDelivery.deliveryId);
      expect(leadRow).toMatchObject({ attempts: 0 });
      expect(leadRow?.leaseOwner).toBeUndefined();
      expect(runFromStoredAuthority).not.toHaveBeenCalled();
    } finally {
      gatedService.stop();
      releaseLeadPrepare();
      releaseOpPrepare();
    }
  }, 60_000);
});
