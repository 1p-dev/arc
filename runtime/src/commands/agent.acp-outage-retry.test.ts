import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AcpRuntimeError } from "../acp/runtime/errors.js";
import type { AcpRuntime, AcpRuntimeCapabilities, AcpRuntimeEvent } from "../acp/runtime/types.js";
import { OUTAGE_WAIT_NO_RESET } from "../agents/session-input/outage-retry.js";
import { createChatAbortContext, invokeChatAbortHandler } from "../gateway/server-methods/chat.abort.test-helpers.js";
import type { GatewayRequestContext } from "../gateway/server-methods/types.js";

/**
 * End-to-end tests for queued messages to a coding-harness chat failing before vs after `onPromptSending`,
 * exercising the real `session-input` queue, `agent` RPC, `agentCommand`, `AcpSessionManager`, and
 * `routeHarnessSession` without stubbing the delivery or ACP control plane.
 */

const endpointMock = vi.hoisted(() => ({
  poolAllowed: vi.fn(
    async (): Promise<
      { ok: true } | { ok: false; code: "pool_harness_not_allowed" | "pool_unreadable"; error: string; fix?: string }
    > => ({ ok: true }),
  ),
}));

vi.mock("../acp/control-plane/harness-endpoint.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../acp/control-plane/harness-endpoint.runtime.js")>()),
  harnessPoolRoutingAccount: async () => "routes" as const,
  harnessSessionWasRouted: async () => true,
  readHarnessEndpointModels: async () => ({ provider: "openai-codex", main: "gpt-5.2-codex", served: [] }),
  ensureHarnessSessionKey: async () => ({ keyId: "ak_test" }),
  endTakenHarnessSessionKey: async () => {},
  checkHarnessSessionPoolAllowed: () => endpointMock.poolAllowed(),
}));

const { createA2aTestEnvironment } = await import("../a2a/a2a.test-helpers.js");
const { __testing: acpManagerTesting } = await import("../acp/control-plane/manager.js");
const { registerAcpRuntimeBackend, unregisterAcpRuntimeBackend } = await import("../acp/runtime/registry.js");
const { createGatewaySessionInputDeliveryService } = await import("../agents/session-input/gateway.js");
const { createSessionInputQueueStore, isHarnessPromptPending } = await import("../agents/session-input/store.js");
const { clearConfigCache, clearRuntimeConfigSnapshot } = await import("../config/config.js");
const { clearSessionStoreCacheForTest, mutateSessionStoreEntry, resolveSessionFilePath } =
  await import("../config/sessions.js");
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
const { resetAllLanes } = await import("../process/command-queue.js");

const BACKEND_ID = "acpx-outage-test";
const OPERATOR_INPUT_PROVENANCE = {
  kind: "external_user" as const,
  sourceChannel: "webchat",
  origin: "operator" as const,
};
let env: ReturnType<typeof createA2aTestEnvironment>;
let previousHome: string | undefined;

function writeConfig(dispatchEnabled = true): void {
  fs.writeFileSync(
    path.join(env.directory, "1p.json"),
    `${JSON.stringify({
      agents: {
        defaults: {
          workspace: path.join(env.directory, "workspace"),
          skipBootstrap: true,
        },
        list: [{ id: "main", default: true }, { id: "codex" }],
      },
      acp: {
        enabled: true,
        backend: BACKEND_ID,
        allowedAgents: ["codex"],
        dispatch: { enabled: dispatchEnabled },
      },
      session: { mainKey: "main" },
    })}\n`,
  );
  clearRuntimeConfigSnapshot();
  clearConfigCache();
}

function operatorClient() {
  return {
    connId: "conn-operator",
    connect: { device: { id: "dev-operator" }, scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE] },
  };
}

function countUserRows(sessionKey: string, sessionId: string, clientMessageId: string): number {
  const loaded = loadSessionEntry(sessionKey);
  const transcriptPath = resolveSessionFilePath(sessionId, loaded.entry, { agentId: "codex" });
  if (!fs.existsSync(transcriptPath)) {
    return 0;
  }
  return fs
    .readFileSync(transcriptPath, "utf8")
    .split(/\r?\n/u)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as { type?: string; message?: { role?: string; clientMessageId?: string } })
    .filter(
      (entry) =>
        entry.type === "message" && entry.message?.role === "user" && entry.message.clientMessageId === clientMessageId,
    ).length;
}

async function seedAcpSession(sessionKey: string, sessionId: string) {
  await mutateSessionStoreEntry({
    storePath: loadSessionEntry(sessionKey).storePath,
    sessionKey,
    mutate: () => ({
      sessionId,
      messageOrigin: "operator",
      updatedAt: Date.now(),
      acp: {
        backend: BACKEND_ID,
        agent: "codex",
        runtimeSessionName: `${sessionKey}:runtime`,
        mode: "persistent",
        state: "idle",
        lastActivityAt: Date.now(),
      },
    }),
  });
}

function makeGatewayService(clock: () => number) {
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
    now: clock,
    subagent: {
      waitForRun: async (params) =>
        toSubagentWaitResult(await serverPlugins.dispatchGatewayMethod<unknown>("agent.wait", { ...params })),
    },
    runFromStoredAuthority: runGatewaySubagentFromSessionInput,
  });
  setGatewayComposerQueueService(service);
  return { context, store, service };
}

function makeRuntime(
  runTurn: (input: Parameters<AcpRuntime["runTurn"]>[0]) => AsyncGenerator<AcpRuntimeEvent, void, unknown>,
): AcpRuntime {
  return {
    reportsPromptSending: true,
    ensureSession: vi.fn(async (input) => ({
      sessionKey: input.sessionKey,
      backend: BACKEND_ID,
      runtimeSessionName: `${input.sessionKey}:runtime`,
      cwd: input.cwd,
    })),
    runTurn,
    getCapabilities: vi.fn(
      async (): Promise<AcpRuntimeCapabilities> => ({
        controls: ["session/set_mode", "session/set_config_option", "session/status"],
      }),
    ),
    getStatus: vi.fn(async () => ({ summary: "status=alive", details: { status: "alive" } })),
    setMode: vi.fn(async () => {}),
    setConfigOption: vi.fn(async () => {}),
    routesThroughEndpoint: () => true,
    cancel: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };
}

function captureLifecycleErrors() {
  const errors: Array<{ runId: string; error: unknown; failoverReason: unknown }> = [];
  const stop = onAgentEvent((evt) => {
    if (evt.stream === "lifecycle" && evt.data.phase === "error") {
      errors.push({ runId: evt.runId, error: evt.data.error, failoverReason: evt.data.failoverReason });
    }
  });
  return { errors, stop };
}

beforeEach(() => {
  endpointMock.poolAllowed.mockReset();
  endpointMock.poolAllowed.mockResolvedValue({ ok: true });
  env = createA2aTestEnvironment("acp-outage-retry-");
  previousHome = process.env.HOME;
  process.env.HOME = env.directory;
  writeConfig(true);
  clearSessionStoreCacheForTest();
});

afterEach(() => {
  unregisterAcpRuntimeBackend(BACKEND_ID);
  acpManagerTesting.resetAcpSessionManagerForTests();
  resetAllLanes();
  clearGatewayComposerQueueService();
  setFallbackGatewayContextResolver(() => undefined);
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

describe("coding-chat queued message retry before and after prompt delivery", () => {
  it("keeps a message in outage wait when routing fails before onPromptSending and delivers it once when recovered", async () => {
    const sessionKey = "agent:codex:acp:outage-before-prompt";
    const idempotencyKey = "msg-outage-before-prompt";
    await seedAcpSession(sessionKey, "session-outage-before-prompt");

    let promptSentCount = 0;
    const runtime = makeRuntime(async function* (input) {
      await input.onPromptSending?.();
      promptSentCount += 1;
      yield { type: "text_delta", text: "Done." };
      yield { type: "done", stopReason: "end_turn" };
    });
    registerAcpRuntimeBackend({ id: BACKEND_ID, runtime, healthy: () => true });

    endpointMock.poolAllowed.mockResolvedValueOnce({
      ok: false,
      code: "pool_harness_not_allowed",
      error: "This pool does not allow Codex.",
    });

    let clock = Date.now();
    const { store, service } = makeGatewayService(() => clock);
    const lifecycle = captureLifecycleErrors();
    try {
      const { deliveryId } = await service.deliver({
        sessionKey,
        idempotencyKey,
        steerMode: "defer",
        input: { kind: "user", text: "Ship the fix.", inputProvenance: OPERATOR_INPUT_PROVENANCE },
      });
      service.start();
      await service.drainNow();
      await service.waitForIdle();

      const waiting = store.get(deliveryId);
      expect(waiting?.lastError).toContain("This pool does not allow Codex");
      expect(promptSentCount).toBe(0);
      expect(service.deliveryStatus({ sessionKey, idempotencyKey }).status).toBe("queued");
      expect(waiting?.attempts).toBe(1);
      expect(waiting?.cooldownUntil).toBe(OUTAGE_WAIT_NO_RESET);
      expect(isHarnessPromptPending(getPlayerOneDb(), sessionKey, idempotencyKey)).toBe(true);

      // Model/pool recovers; advance past the outage backoff and drain again.
      lifecycle.errors.length = 0;
      clock = (waiting?.availableAt ?? clock) + 1;
      await service.drainNow();
      await service.waitForIdle();

      expect(lifecycle.errors).toEqual([]);
      expect(promptSentCount).toBe(1);
      expect(service.deliveryStatus({ sessionKey, idempotencyKey }).status).toBe("processed");
      expect(isHarnessPromptPending(getPlayerOneDb(), sessionKey, idempotencyKey)).toBe(false);
      expect(countUserRows(sessionKey, "session-outage-before-prompt", idempotencyKey)).toBe(1);
    } finally {
      lifecycle.stop();
      service.stop();
    }
  }, 30_000);

  it("holds a queued message out of the transcript on a pre-onTurnStart failure and delivers it once on retry", async () => {
    const sessionKey = "agent:codex:acp:pre-turn-start";
    const idempotencyKey = "msg-pre-turn-start";
    await seedAcpSession(sessionKey, "session-pre-turn-start");
    writeConfig(false);

    let promptSentCount = 0;
    const runtime = makeRuntime(async function* (input) {
      await input.onPromptSending?.();
      promptSentCount += 1;
      yield { type: "text_delta", text: "Recovered." };
      yield { type: "done", stopReason: "end_turn" };
    });
    registerAcpRuntimeBackend({ id: BACKEND_ID, runtime, healthy: () => true });

    let clock = Date.now();
    const { store, service } = makeGatewayService(() => clock);
    const lifecycle = captureLifecycleErrors();
    try {
      const { deliveryId } = await service.deliver({
        sessionKey,
        idempotencyKey,
        steerMode: "defer",
        input: { kind: "user", text: "Run check.", inputProvenance: OPERATOR_INPUT_PROVENANCE },
      });
      service.start();
      await service.drainNow();
      await service.waitForIdle();

      const waiting = store.get(deliveryId);
      expect(waiting?.lastError).toMatch(/dispatch/i);
      expect(promptSentCount).toBe(0);
      expect(service.deliveryStatus({ sessionKey, idempotencyKey }).status).toBe("queued");
      expect(countUserRows(sessionKey, "session-pre-turn-start", idempotencyKey)).toBe(0);
      expect(waiting?.attempts).toBe(1);

      lifecycle.errors.length = 0;
      writeConfig(true);
      clock = (waiting?.availableAt ?? clock) + 1;
      await service.drainNow();
      await service.waitForIdle();

      expect(lifecycle.errors).toEqual([]);
      expect(promptSentCount).toBe(1);
      expect(service.deliveryStatus({ sessionKey, idempotencyKey }).status).toBe("processed");
      expect(countUserRows(sessionKey, "session-pre-turn-start", idempotencyKey)).toBe(1);
    } finally {
      lifecycle.stop();
      service.stop();
    }
  }, 30_000);

  it("never sends a message twice when the turn fails after onPromptSending", async () => {
    const sessionKey = "agent:codex:acp:fail-after-prompt";
    const idempotencyKey = "msg-fail-after-prompt";
    await seedAcpSession(sessionKey, "session-fail-after-prompt");

    let promptSentCount = 0;
    const runtime = makeRuntime(async function* (input) {
      await input.onPromptSending?.();
      promptSentCount += 1;
      yield {
        type: "error",
        code: "ACP_TURN_FAILED",
        message: "upstream failed mid-turn",
        failoverReason: "rate_limit",
      };
    });
    registerAcpRuntimeBackend({ id: BACKEND_ID, runtime, healthy: () => true });

    let clock = Date.now();
    const { store, service } = makeGatewayService(() => clock);
    const lifecycle = captureLifecycleErrors();
    try {
      const { deliveryId } = await service.deliver({
        sessionKey,
        idempotencyKey,
        steerMode: "defer",
        input: { kind: "user", text: "Deploy once.", inputProvenance: OPERATOR_INPUT_PROVENANCE },
      });
      service.start();
      await service.drainNow();
      await service.waitForIdle();

      expect(lifecycle.errors).toEqual([
        expect.objectContaining({ error: "upstream failed mid-turn", failoverReason: "rate_limit" }),
      ]);
      expect(promptSentCount).toBe(1);
      expect(store.get(deliveryId)).toBeUndefined();
      expect(service.deliveryStatus({ sessionKey, idempotencyKey }).status).toBe("dropped");
      expect(isHarnessPromptPending(getPlayerOneDb(), sessionKey, idempotencyKey)).toBe(false);

      // Even after advancing time and draining again, the prompt is never sent a second time.
      clock += 60_000;
      await service.drainNow();
      await service.waitForIdle();
      expect(promptSentCount).toBe(1);
    } finally {
      lifecycle.stop();
      service.stop();
    }
  }, 30_000);

  it("does not retry a turn that the person stopped before onPromptSending", async () => {
    const sessionKey = "agent:codex:acp:stopped-before-prompt";
    const idempotencyKey = "msg-stopped-before-prompt";
    await seedAcpSession(sessionKey, "session-stopped-before-prompt");

    let runTurnCalls = 0;
    let promptSentCount = 0;
    let enteredRunTurn!: () => void;
    const runTurnEntered = new Promise<void>((resolve) => {
      enteredRunTurn = resolve;
    });
    const runtime = makeRuntime(async function* (input) {
      runTurnCalls += 1;
      enteredRunTurn();
      await new Promise<void>((resolve) => {
        if (input.signal?.aborted) {
          resolve();
          return;
        }
        input.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      if (input.signal?.aborted) {
        throw new AcpRuntimeError("ACP_TURN_FAILED", "ACP operation aborted.");
      }
      await input.onPromptSending?.();
      promptSentCount += 1;
      yield { type: "done", stopReason: "end_turn" };
    });
    registerAcpRuntimeBackend({ id: BACKEND_ID, runtime, healthy: () => true });

    let clock = Date.now();
    const { context, store, service } = makeGatewayService(() => clock);
    const lifecycle = captureLifecycleErrors();
    try {
      const { deliveryId } = await service.deliver({
        sessionKey,
        idempotencyKey,
        steerMode: "defer",
        input: { kind: "user", text: "Wait until stopped.", inputProvenance: OPERATOR_INPUT_PROVENANCE },
      });
      service.start();
      const drainPromise = service.drainNow();
      await Promise.race([
        runTurnEntered,
        drainPromise.then(async () => {
          await service.waitForIdle();
          if (runTurnCalls === 0) {
            throw new Error(
              `drain finished before runtime.runTurn (lastError=${JSON.stringify(store.get(deliveryId)?.lastError)} lifecycleErrors=${JSON.stringify(lifecycle.errors)})`,
            );
          }
        }),
      ]);

      const respond = await invokeChatAbortHandler({
        handler: chatHandlers["chat.abort"],
        context,
        request: { sessionKey },
        client: operatorClient(),
      });
      expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true, aborted: true }));
      await service.waitForIdle();

      expect(runTurnCalls).toBe(1);
      expect(promptSentCount).toBe(0);
      expect(store.get(deliveryId)).toBeUndefined();
      expect(isHarnessPromptPending(getPlayerOneDb(), sessionKey, idempotencyKey)).toBe(false);

      clock += 60_000;
      await service.drainNow();
      await service.waitForIdle();
      expect(runTurnCalls).toBe(1);
      expect(promptSentCount).toBe(0);
    } finally {
      lifecycle.stop();
      service.stop();
    }
  }, 30_000);
});
