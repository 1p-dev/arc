import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliDeps } from "../../cli/outbound-send-deps.js";
import type { CronJob } from "../../cron/types.js";
import { createChatAbortContext } from "./chat.abort.test-helpers.js";
import type { GatewayRequestContext } from "./types.js";

/**
 * End-to-end command-line operator stop through the real gateway (`agent`, `agent.wait`),
 * real `session-input` gateway (`createGatewaySessionInputDeliveryService`), real `service.ts`,
 * real `commands/agent.ts`, and real `cli-runner.ts` (mocking only process spawn and model catalog).
 */

const hoisted = vi.hoisted(() => ({
  supervisorSpawnMock: vi.fn(),
}));

vi.mock("../../process/supervisor/index.js", () => ({
  getProcessSupervisor: () => ({
    spawn: (...args: unknown[]) => hoisted.supervisorSpawnMock(...args),
    cancel: vi.fn(),
    cancelScope: vi.fn(),
    reconcileOrphans: vi.fn(),
    getRecord: vi.fn(),
  }),
}));

vi.mock("../../agents/model-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/model-catalog.js")>()),
  loadModelCatalog: vi.fn(async () => []),
}));

const { createA2aTestEnvironment } = await import("../../a2a/a2a.test-helpers.js");
const {
  __testing: cliActiveRunsTesting,
  inspectCliTurnForSession,
  markCliRunSessionSaved,
  markCliRunStarted,
  registerPendingCliRun,
  unregisterCliRun,
} = await import("../../agents/cli-active-runs.js");
const { getProvider, setProvidersDbPathForTests, upsertProvider } = await import("../../agents/providers/store.js");
const { flushRouterCaches } = await import("../../agents/routing/router.js");
const { createGatewaySessionInputDeliveryService } = await import("../../agents/session-input/gateway.js");
const { createSessionInputQueueStore } = await import("../../agents/session-input/store.js");
const { resetModelFallbackFixture, seedConnectedRoutingDefaultChain } =
  await import("../../agents/test-helpers/model-fallback-config-fixture.js");
const { clearConfigCache, clearRuntimeConfigSnapshot, loadConfig } = await import("../../config/config.js");
const { clearSessionStoreCacheForTest, mutateSessionStoreEntry } = await import("../../config/sessions.js");
const { runCronIsolatedAgentTurn } = await import("../../cron/isolated-agent/run.js");
const { getPlayerOneDb } = await import("../../player-one-db/database.js");
const { resetPluginRuntimeStateForTest, setActivePluginRegistry } = await import("../../plugins/runtime.js");
const { resetAllLanes } = await import("../../process/command-queue.js");
const { createOutboundTestPlugin, createTestRegistry } = await import("../../test-utils/channel-plugins.js");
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
const { readSessionMessages } = await import("../session-utils.fs.js");
const { ensureAgentRunTracking } = await import("./agent-job.js");
const { agentHandlers } = await import("./agent.js");

const SUPERSEDED_ABORT_NOTICE_TEXT =
  "[Response interrupted: Replaced by a newer message. " +
  "The turn above was stopped and will not be restarted automatically.]";

let chatSeq = 0;
let CHAT = "agent:general:main";
let SESSION_ID = "session-cli-gw-0";

let env: ReturnType<typeof createA2aTestEnvironment>;
let previousHome: string | undefined;
let store: ReturnType<typeof createSessionInputQueueStore>;
let service: ReturnType<typeof createGatewaySessionInputDeliveryService>;
let context: ReturnType<typeof createChatAbortContext>;
let sendTelegramMock: ReturnType<typeof vi.fn>;
let cliDeps: CliDeps;

function waitFor(condition: () => boolean, timeoutMs = 6_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const poll = () => {
      if (condition()) {
        resolve();
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error("Timed out waiting for gateway CLI stop flow"));
        return;
      }
      setTimeout(poll, 10);
    };
    poll();
  });
}

function createDeferredManagedRun() {
  let resolveWait!: (result: {
    reason: "exit" | "manual-cancel" | "overall-timeout";
    exitCode: number | null;
    exitSignal: NodeJS.Signals | null;
    durationMs: number;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    noOutputTimedOut: boolean;
  }) => void;
  let capturedArgv: string[] = [];
  let spawned = false;
  let settled = false;
  const waitPromise = new Promise<Parameters<typeof resolveWait>[0]>((resolve) => {
    resolveWait = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(value);
    };
  });
  const cancel = vi.fn((reason?: "manual-cancel") => {
    resolveWait({
      reason: reason ?? "manual-cancel",
      exitCode: null,
      exitSignal: "SIGTERM",
      durationMs: 12,
      stdout: "",
      stderr: "",
      timedOut: false,
      noOutputTimedOut: false,
    });
  });

  return {
    spawnImpl: (input: { argv?: string[] }) => {
      spawned = true;
      capturedArgv = input.argv ?? [];
      return Promise.resolve({
        runId: "sup-gw-cli-run",
        pid: 4242,
        startedAtMs: Date.now(),
        stdin: undefined,
        wait: () => waitPromise,
        cancel,
      });
    },
    cancel,
    isSpawned: () => spawned,
    argv: () => capturedArgv,
    finishExit: (stdout: string, opts: { exitCode?: number; stderr?: string } = {}) => {
      resolveWait({
        reason: "exit",
        exitCode: opts.exitCode ?? 0,
        exitSignal: null,
        durationMs: 25,
        stdout,
        stderr: opts.stderr ?? "",
        timedOut: false,
        noOutputTimedOut: false,
      });
    },
    finishTimeout: () => {
      resolveWait({
        reason: "overall-timeout",
        exitCode: null,
        exitSignal: "SIGKILL",
        durationMs: 5_000,
        stdout: "",
        stderr: "",
        timedOut: true,
        noOutputTimedOut: false,
      });
    },
  };
}

function webchatOperatorClient() {
  return {
    connId: "conn-operator-webchat",
    connect: {
      role: "operator",
      scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
      device: { id: "dev-operator" },
      client: { id: "webchat", mode: "webchat" },
    },
  };
}

function cliOperatorClient() {
  return {
    connId: "conn-operator-cli",
    connect: {
      role: "operator",
      scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
      device: { id: "dev-cli" },
      client: { id: "cli", mode: "cli" },
    },
  };
}

function createTelegramOutboundPlugin() {
  const sendWithTelegram = async (
    ctx: {
      deps?: { [channelId: string]: unknown };
      to: string;
      text: string;
      accountId?: string | null;
      mediaUrl?: string;
    },
    mediaUrl?: string,
  ) => {
    const sendTelegram = ctx.deps?.["telegram"] as
      | ((to: string, text: string, opts: Record<string, unknown>) => Promise<{ messageId: string; chatId: string }>)
      | undefined;
    if (!sendTelegram) {
      throw new Error("sendTelegram dependency missing");
    }
    const result = await sendTelegram(ctx.to, ctx.text, {
      accountId: ctx.accountId ?? undefined,
      ...(mediaUrl ? { mediaUrl } : {}),
      verbose: false,
    });
    return {
      channel: "telegram",
      messageId: result.messageId,
      chatId: result.chatId,
    };
  };
  return createOutboundTestPlugin({
    id: "telegram",
    outbound: {
      deliveryMode: "direct",
      sendText: async (ctx) => sendWithTelegram(ctx),
      sendMedia: async (ctx) => sendWithTelegram(ctx, ctx.mediaUrl),
    },
  });
}

async function seedSavedCliSession(cliSessionId: string): Promise<void> {
  await mutateSessionStoreEntry({
    storePath: loadSessionEntry(CHAT).storePath,
    sessionKey: CHAT,
    mutate: (current) => ({
      sessionId: current?.sessionId ?? SESSION_ID,
      updatedAt: Date.now(),
      providerOverride: "claude-cli",
      modelOverride: "opus",
      cliSessionIds: { "claude-cli": cliSessionId },
      cliSessionMarks: { "claude-cli": cliSessionId },
    }),
  });
}

async function sendWebchatPageMessage(idempotencyKey: string, message: string) {
  const respond = vi.fn();
  await agentHandlers.agent({
    req: {
      id: `req-${idempotencyKey}`,
      type: "req",
      method: "agent",
      params: { sessionKey: CHAT, message, idempotencyKey },
    },
    params: { sessionKey: CHAT, message, idempotencyKey },
    client: webchatOperatorClient() as never,
    isWebchatConnect: () => true,
    respond,
    context: context as unknown as GatewayRequestContext,
  });
  return respond;
}

function startProcess(): void {
  sendTelegramMock = vi.fn(async () => ({ messageId: "tg-msg-1", chatId: "12345" }));
  cliDeps = {
    sendMessageWhatsApp: vi.fn(),
    sendMessageTelegram: sendTelegramMock,
    sendMessageSlack: vi.fn(),
    sendMessageDiscord: vi.fn(),
    sendMessageSignal: vi.fn(),
    sendMessageIMessage: vi.fn(),
  };
  context = createChatAbortContext({
    dedupe: new Map(),
    deps: cliDeps,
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
  CHAT = `agent:general:webchat:cli-gw-${chatSeq}`;
  SESSION_ID = `session-cli-gw-${chatSeq}`;
  env = createA2aTestEnvironment("cli-op-stop-gw-");
  previousHome = process.env.HOME;
  process.env.HOME = env.directory;
  fs.writeFileSync(
    path.join(env.directory, "1p.json"),
    `${JSON.stringify({
      agents: {
        defaults: {
          model: { primary: "claude-cli/opus", fallbacks: [] },
          models: { "claude-cli/opus": {} },
          workspace: path.join(env.directory, "workspace"),
          skipBootstrap: true,
        },
        list: [{ id: "general", default: true }],
      },
      session: { mainKey: "main" },
    })}\n`,
  );
  hoisted.supervisorSpawnMock.mockReset();
  cliActiveRunsTesting.reset();
  ensureAgentRunTracking();
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  clearSessionStoreCacheForTest();
  setProvidersDbPathForTests(path.join(env.directory, "providers.db"));
  if (!getProvider("claude-cli")) {
    upsertProvider({ id: "claude-cli", type: "claude-cli", enabled: true, discovery: false }, "operator");
  }
  flushRouterCaches();
  seedConnectedRoutingDefaultChain(["claude-cli/opus"]);
  await mutateSessionStoreEntry({
    storePath: loadSessionEntry(CHAT).storePath,
    sessionKey: CHAT,
    mutate: () => ({
      sessionId: SESSION_ID,
      updatedAt: Date.now(),
      providerOverride: "claude-cli",
      modelOverride: "opus",
    }),
  });

  startProcess();
});

afterEach(async () => {
  service.stop();
  await new Promise<void>((resolve) => setImmediate(resolve));
  cliActiveRunsTesting.reset();
  resetAllLanes();
  resetPluginRuntimeStateForTest();
  clearGatewayComposerQueueService();
  setFallbackGatewayContextResolver(() => undefined);
  setProvidersDbPathForTests(null);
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

describe("gateway session-input and agent.wait with command-line operator stop", () => {
  it("settles a queued CLI turn stopped for the operator as processed with no failure notice", async () => {
    const turn1 = createDeferredManagedRun();
    const turn2 = createDeferredManagedRun();
    hoisted.supervisorSpawnMock.mockImplementationOnce(turn1.spawnImpl).mockImplementationOnce(turn2.spawnImpl);

    let turn1Sid = "";
    try {
      service.enqueueComposerMessage({
        delivery: {
          sessionKey: CHAT,
          idempotencyKey: "gw-cli-turn-1",
          input: { kind: "user", text: "Write the complete migration plan" },
        },
        steerMode: "interrupt",
        steerProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
        operatorConnection: true,
        composerAuthor: { ownerAuthority: true },
      });

      await waitFor(() => turn1.isSpawned());
      const turn1Argv = turn1.argv();
      turn1Sid = turn1Argv[turn1Argv.indexOf("--session-id") + 1] ?? "";
      expect(turn1Sid.length).toBeGreaterThan(0);
      const workspaceDir = path.join(env.directory, "workspace");
      fs.mkdirSync(workspaceDir, { recursive: true });
      const slug = fs.realpathSync(workspaceDir).replace(/[^a-zA-Z0-9]/g, "-");
      const proofFile = path.join(env.directory, ".claude", "projects", slug, `${turn1Sid}.jsonl`);
      fs.mkdirSync(path.dirname(proofFile), { recursive: true });
      fs.writeFileSync(proofFile, `${JSON.stringify({ type: "user", sessionId: turn1Sid })}\n`);

      await waitFor(() => inspectCliTurnForSession(CHAT).kind === "running_resumable");
      const inspected = inspectCliTurnForSession(CHAT);
      if (inspected.kind !== "running_resumable") {
        throw new Error("expected running_resumable");
      }
      expect(inspected.sessionId).toBe(turn1Sid);

      service.enqueueComposerMessage({
        delivery: {
          sessionKey: CHAT,
          idempotencyKey: "gw-cli-turn-2",
          input: { kind: "user", text: "Focus only on step 1." },
        },
        steerMode: "interrupt",
        steerProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
        operatorConnection: true,
        composerAuthor: { ownerAuthority: true },
      });

      await waitFor(() => turn2.isSpawned());
      expect(turn1.cancel).toHaveBeenCalledWith("manual-cancel");
      const turn2Argv = turn2.argv();
      expect(turn2Argv).toContain("--resume");
      expect(turn2Argv[turn2Argv.indexOf("--resume") + 1]).toBe(turn1Sid);
      expect(turn2Argv.at(-1) ?? "").toContain("[Previous turn stopped by the operator's new message]");

      turn2.finishExit(JSON.stringify({ message: "Here is step 1.", session_id: turn1Sid }));
      await service.waitForIdle();
    } finally {
      turn1.finishExit(JSON.stringify({ message: "cleanup", session_id: turn1Sid || "cleanup" }));
      turn2.finishExit(JSON.stringify({ message: "cleanup", session_id: turn1Sid || "cleanup" }));
    }

    expect(store.deliveryStatus({ sessionKey: CHAT, idempotencyKey: "gw-cli-turn-1" })).toMatchObject({
      status: "processed",
    });
    expect(store.deliveryStatus({ sessionKey: CHAT, idempotencyKey: "gw-cli-turn-2" })).toMatchObject({
      status: "processed",
    });
    expect(hoisted.supervisorSpawnMock).toHaveBeenCalledTimes(2);

    const loaded = loadSessionEntry(CHAT);
    const messages = readSessionMessages(SESSION_ID, loaded.storePath, loaded.entry?.sessionFile);
    expect(messages).toHaveLength(4);
    expect(messages).toMatchObject([
      { role: "user", content: "Write the complete migration plan" },
      {
        role: "assistant",
        content: [{ type: "text", text: SUPERSEDED_ABORT_NOTICE_TEXT }],
      },
      { role: "user", content: "Focus only on step 1." },
      { role: "assistant", content: [{ type: "text", text: "Here is step 1." }] },
    ]);
  });

  it("still dead-letters a queued CLI turn that hits an ordinary timeout instead of an operator stop", async () => {
    const timedOutTurn = createDeferredManagedRun();
    hoisted.supervisorSpawnMock.mockImplementationOnce(timedOutTurn.spawnImpl);

    try {
      service.enqueueComposerMessage({
        delivery: {
          sessionKey: CHAT,
          idempotencyKey: "gw-cli-timeout-1",
          input: { kind: "user", text: "Run a task that times out" },
        },
        steerMode: "interrupt",
        steerProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
        operatorConnection: true,
        composerAuthor: { ownerAuthority: true },
      });

      await waitFor(() => timedOutTurn.isSpawned());
      timedOutTurn.finishTimeout();
      await service.waitForIdle();
    } finally {
      timedOutTurn.finishExit(JSON.stringify({ message: "cleanup", session_id: "cleanup" }));
    }

    expect(store.deliveryStatus({ sessionKey: CHAT, idempotencyKey: "gw-cli-timeout-1" })).toMatchObject({
      status: "dropped",
    });
    const loaded = loadSessionEntry(CHAT);
    const messages = readSessionMessages(SESSION_ID, loaded.storePath, loaded.entry?.sessionFile);
    expect(messages.some((entry) => JSON.stringify(entry).includes("stoppedPartway"))).toBe(true);
  });

  it("routes an idle webchat agent RPC send to the composer queue while a CLI turn runs", async () => {
    const stopRunningCli = vi.fn(() => true);
    registerPendingCliRun({
      runId: "external-cli-run-1",
      sessionKey: CHAT,
      provider: "claude-cli",
      backendId: "claude-cli",
      queueKey: "claude-cli",
      started: false,
      supportsResume: true,
      stopForOperator: stopRunningCli,
    });
    markCliRunStarted("external-cli-run-1");
    markCliRunSessionSaved("external-cli-run-1", "ext-cli-sid-1");

    expect(context.chatAbortControllers.size).toBe(0);
    const respond = vi.fn();
    try {
      await agentHandlers.agent({
        req: {
          id: "agent-idle-cli-1",
          type: "req",
          method: "agent",
          params: {
            sessionKey: CHAT,
            message: "Stop that running page CLI turn",
            idempotencyKey: "idle-cli-msg-1",
          },
        },
        params: {
          sessionKey: CHAT,
          message: "Stop that running page CLI turn",
          idempotencyKey: "idle-cli-msg-1",
        },
        client: webchatOperatorClient() as never,
        isWebchatConnect: () => true,
        respond,
        context: context as unknown as GatewayRequestContext,
      });

      expect(respond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({
          runId: "idle-cli-msg-1",
          status: "queued",
        }),
        undefined,
        { runId: "idle-cli-msg-1" },
      );
      expect(stopRunningCli).toHaveBeenCalledTimes(1);
    } finally {
      service.stop();
      unregisterCliRun("external-cli-run-1");
    }
  });

  it("stops a direct page agent RPC CLI turn when the operator writes a newer page message", async () => {
    await seedSavedCliSession("saved-page-sid");
    const turn1 = createDeferredManagedRun();
    const turn2 = createDeferredManagedRun();
    hoisted.supervisorSpawnMock.mockImplementationOnce(turn1.spawnImpl).mockImplementationOnce(turn2.spawnImpl);

    try {
      const firstRespond = await sendWebchatPageMessage("gw-cli-direct-page-1", "Draft the full deployment checklist");
      expect(firstRespond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ runId: "gw-cli-direct-page-1", status: "accepted" }),
        undefined,
        { runId: "gw-cli-direct-page-1" },
      );

      await waitFor(() => turn1.isSpawned());
      await waitFor(() => inspectCliTurnForSession(CHAT).kind === "running_resumable");

      const secondRespond = await sendWebchatPageMessage("gw-cli-direct-page-2", "Answer this instead.");
      expect(secondRespond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ runId: "gw-cli-direct-page-2", status: "queued" }),
        undefined,
        { runId: "gw-cli-direct-page-2" },
      );

      await waitFor(() => turn2.isSpawned());
      expect(turn1.cancel).toHaveBeenCalledWith("manual-cancel");
      const turn2Argv = turn2.argv();
      expect(turn2Argv).toContain("--resume");
      expect(turn2Argv[turn2Argv.indexOf("--resume") + 1]).toBe("saved-page-sid");
      expect(turn2Argv.at(-1) ?? "").toContain("[Previous turn stopped by the operator's new message]");

      turn2.finishExit(JSON.stringify({ message: "Page reply after direct stop.", session_id: "saved-page-sid" }));
      await service.waitForIdle();
    } finally {
      turn1.finishExit(JSON.stringify({ message: "cleanup", session_id: "saved-page-sid" }));
      turn2.finishExit(JSON.stringify({ message: "cleanup", session_id: "saved-page-sid" }));
    }

    expect(store.deliveryStatus({ sessionKey: CHAT, idempotencyKey: "gw-cli-direct-page-2" })).toMatchObject({
      status: "processed",
    });
    const loaded = loadSessionEntry(CHAT);
    const messages = readSessionMessages(SESSION_ID, loaded.storePath, loaded.entry?.sessionFile);
    expect(messages).toHaveLength(4);
    expect(messages).toMatchObject([
      { role: "user", content: "Draft the full deployment checklist" },
      {
        role: "assistant",
        content: [{ type: "text", text: SUPERSEDED_ABORT_NOTICE_TEXT }],
      },
      { role: "user", content: "Answer this instead." },
      { role: "assistant", content: [{ type: "text", text: "Page reply after direct stop." }] },
    ]);
  });

  it("does not stop a team-chat CLI turn and keeps its reply before running the operator message", async () => {
    await seedSavedCliSession("saved-team-sid");
    const turn1 = createDeferredManagedRun();
    const turn2 = createDeferredManagedRun();
    hoisted.supervisorSpawnMock.mockImplementationOnce(turn1.spawnImpl).mockImplementationOnce(turn2.spawnImpl);

    try {
      await service.deliver({
        sessionKey: CHAT,
        idempotencyKey: "gw-cli-team-1",
        input: {
          kind: "user",
          text: "Please review the release checklist",
          inputProvenance: {
            kind: "inter_session",
            sourceSessionKey: "agent:coordinator:main",
            sourceChannel: "team-chat",
            sourceTool: "teammate",
            origin: "operator",
          },
          teamChat: {
            record: {
              threadId: "thread-gw-cli-1",
              fromAgentId: "coordinator",
              fromSessionKey: "agent:coordinator:main",
              toAgentId: "general",
              toSessionKey: CHAT,
              deliveryMode: "wake",
              direction: "incoming",
              runId: "provisional-team-run",
            },
            captureReply: true,
            runId: "provisional-team-run",
            sessionKey: CHAT,
            replyRoute: { deliver: false, channel: "webchat" },
          },
        },
      });

      await waitFor(() => turn1.isSpawned());
      expect(inspectCliTurnForSession(CHAT).kind).toBe("running_unresumable");

      const respond = await sendWebchatPageMessage("gw-cli-team-op-2", "Check something else after.");
      expect(respond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ runId: "gw-cli-team-op-2", status: "queued" }),
        undefined,
        { runId: "gw-cli-team-op-2" },
      );

      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(turn1.cancel).not.toHaveBeenCalled();
      expect(service.getComposerQueueSnapshot(CHAT).cliWaitReason).toBe("after_reply");

      turn1.finishExit(JSON.stringify({ message: "Team checklist approved.", session_id: "saved-team-sid" }));
      await waitFor(() => turn2.isSpawned());
      expect(turn2.argv().at(-1) ?? "").not.toContain("[Previous turn stopped by the operator's new message]");

      turn2.finishExit(JSON.stringify({ message: "Checked the other thing.", session_id: "saved-team-sid" }));
      await service.waitForIdle();
    } finally {
      turn1.finishExit(JSON.stringify({ message: "cleanup", session_id: "saved-team-sid" }));
      turn2.finishExit(JSON.stringify({ message: "cleanup", session_id: "saved-team-sid" }));
    }

    expect(store.deliveryStatus({ sessionKey: CHAT, idempotencyKey: "gw-cli-team-1" })).toMatchObject({
      status: "processed",
    });
    expect(store.deliveryStatus({ sessionKey: CHAT, idempotencyKey: "gw-cli-team-op-2" })).toMatchObject({
      status: "processed",
    });
    const loaded = loadSessionEntry(CHAT);
    const messages = readSessionMessages(SESSION_ID, loaded.storePath, loaded.entry?.sessionFile);
    expect(messages).toHaveLength(4);
    expect(messages).toMatchObject([
      { role: "user", content: "Please review the release checklist", teamChat: { direction: "incoming" } },
      { role: "assistant", content: [{ type: "text", text: "Team checklist approved." }] },
      { role: "user", content: "Check something else after." },
      { role: "assistant", content: [{ type: "text", text: "Checked the other thing." }] },
    ]);
  });

  it("does not stop a channel-delivered CLI turn and sends its reply to the target channel", async () => {
    const telegramPlugin = createTelegramOutboundPlugin();
    setActivePluginRegistry(createTestRegistry([{ pluginId: "telegram", plugin: telegramPlugin, source: "test" }]));
    await seedSavedCliSession("saved-channel-sid");
    const turn1 = createDeferredManagedRun();
    const turn2 = createDeferredManagedRun();
    hoisted.supervisorSpawnMock.mockImplementationOnce(turn1.spawnImpl).mockImplementationOnce(turn2.spawnImpl);

    const prevTelegramToken = process.env.TELEGRAM_BOT_TOKEN;
    process.env.TELEGRAM_BOT_TOKEN = "";
    try {
      await service.deliver({
        sessionKey: CHAT,
        idempotencyKey: "gw-cli-channel-1",
        input: {
          kind: "user",
          text: "Send the daily report to Telegram",
          inputProvenance: {
            kind: "external_user",
            sourceChannel: "telegram",
            origin: "operator",
          },
        },
        delivery: {
          deliver: true,
          channel: "telegram",
          to: "12345",
        },
      });

      await waitFor(() => turn1.isSpawned());
      expect(inspectCliTurnForSession(CHAT).kind).toBe("running_unresumable");

      const respond = await sendWebchatPageMessage("gw-cli-channel-op-2", "After the report, check metrics.");
      expect(respond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ runId: "gw-cli-channel-op-2", status: "queued" }),
        undefined,
        { runId: "gw-cli-channel-op-2" },
      );

      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(turn1.cancel).not.toHaveBeenCalled();
      expect(service.getComposerQueueSnapshot(CHAT).cliWaitReason).toBe("after_reply");

      turn1.finishExit(JSON.stringify({ message: "Daily report ready.", session_id: "saved-channel-sid" }));
      await waitFor(() => turn2.isSpawned());
      expect(turn2.argv().at(-1) ?? "").not.toContain("[Previous turn stopped by the operator's new message]");

      turn2.finishExit(JSON.stringify({ message: "Metrics look healthy.", session_id: "saved-channel-sid" }));
      await service.waitForIdle();
    } finally {
      if (prevTelegramToken === undefined) {
        delete process.env.TELEGRAM_BOT_TOKEN;
      } else {
        process.env.TELEGRAM_BOT_TOKEN = prevTelegramToken;
      }
      turn1.finishExit(JSON.stringify({ message: "cleanup", session_id: "saved-channel-sid" }));
      turn2.finishExit(JSON.stringify({ message: "cleanup", session_id: "saved-channel-sid" }));
    }

    expect(sendTelegramMock).toHaveBeenCalledWith(
      "12345",
      "Daily report ready.",
      expect.objectContaining({ verbose: false }),
    );
    expect(store.deliveryStatus({ sessionKey: CHAT, idempotencyKey: "gw-cli-channel-1" })).toMatchObject({
      status: "processed",
    });
    expect(store.deliveryStatus({ sessionKey: CHAT, idempotencyKey: "gw-cli-channel-op-2" })).toMatchObject({
      status: "processed",
    });
    const loaded = loadSessionEntry(CHAT);
    const messages = readSessionMessages(SESSION_ID, loaded.storePath, loaded.entry?.sessionFile);
    expect(messages).toHaveLength(4);
    expect(messages[1]).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "Daily report ready." }],
    });
    expect(messages[3]).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "Metrics look healthy." }],
    });
  });

  it("does not stop a scheduled CLI turn when the operator writes on the page and keeps its reply", async () => {
    await seedSavedCliSession("saved-cron-sid");
    const turn1 = createDeferredManagedRun();
    const turn2 = createDeferredManagedRun();
    hoisted.supervisorSpawnMock.mockImplementationOnce(turn1.spawnImpl).mockImplementationOnce(turn2.spawnImpl);

    const prevFastTestEnv = process.env.PLAYER_ONE_TEST_FAST;
    delete process.env.PLAYER_ONE_TEST_FAST;
    const job: CronJob = {
      id: "one-off-audit",
      name: "One-off audit",
      agentId: "general",
      enabled: true,
      deleteAfterRun: true,
      writtenBy: "operator",
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
      schedule: { kind: "at", at: new Date(Date.now() + 60_000).toISOString() },
      sessionTarget: `session:${CHAT}`,
      wakeMode: "now",
      payload: { kind: "agentTurn", message: "Run the one-off audit", origin: "operator" },
      delivery: { mode: "none" },
      state: {},
    };
    const cronPromise = runCronIsolatedAgentTurn({
      cfg: loadConfig(),
      deps: cliDeps,
      job,
      message: "Run the one-off audit",
      sessionKey: CHAT,
      agentId: "general",
      lane: "cron",
    });

    try {
      await waitFor(() => turn1.isSpawned());
      expect(inspectCliTurnForSession(CHAT).kind).toBe("running_unresumable");

      const respond = await sendWebchatPageMessage("gw-cli-cron-op-2", "What next after the audit?");
      expect(respond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ runId: "gw-cli-cron-op-2", status: "queued" }),
        undefined,
        { runId: "gw-cli-cron-op-2" },
      );

      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(turn1.cancel).not.toHaveBeenCalled();
      expect(service.getComposerQueueSnapshot(CHAT).cliWaitReason).toBe("after_reply");

      turn1.finishExit(JSON.stringify({ message: "One-off audit completed.", session_id: "saved-cron-sid" }));
      const cronResult = await cronPromise;
      expect(cronResult.status).toBe("ok");
      expect(cronResult.summary).toBe("One-off audit completed.");

      await waitFor(() => turn2.isSpawned());
      expect(turn2.argv().at(-1) ?? "").not.toContain("[Previous turn stopped by the operator's new message]");

      turn2.finishExit(JSON.stringify({ message: "Ready for next steps.", session_id: "saved-cron-sid" }));
      await service.waitForIdle();
    } finally {
      if (prevFastTestEnv === undefined) {
        delete process.env.PLAYER_ONE_TEST_FAST;
      } else {
        process.env.PLAYER_ONE_TEST_FAST = prevFastTestEnv;
      }
      turn1.finishExit(JSON.stringify({ message: "cleanup", session_id: "saved-cron-sid" }));
      turn2.finishExit(JSON.stringify({ message: "cleanup", session_id: "saved-cron-sid" }));
      await cronPromise.catch(() => undefined);
    }

    expect(store.deliveryStatus({ sessionKey: CHAT, idempotencyKey: "gw-cli-cron-op-2" })).toMatchObject({
      status: "processed",
    });
    const loaded = loadSessionEntry(CHAT);
    const messages = readSessionMessages(SESSION_ID, loaded.storePath, loaded.entry?.sessionFile);
    expect(messages).toHaveLength(4);
    expect(messages[1]).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "One-off audit completed." }],
    });
    expect(messages[3]).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "Ready for next steps." }],
    });
  });

  it("does not stop a non-page agent RPC CLI turn and returns its reply in the final result", async () => {
    await seedSavedCliSession("saved-rpc-sid");
    const turn1 = createDeferredManagedRun();
    const turn2 = createDeferredManagedRun();
    hoisted.supervisorSpawnMock.mockImplementationOnce(turn1.spawnImpl).mockImplementationOnce(turn2.spawnImpl);

    const rpcRespond = vi.fn();
    try {
      await agentHandlers.agent({
        req: {
          id: "req-gw-cli-rpc-1",
          type: "req",
          method: "agent",
          params: {
            sessionKey: CHAT,
            message: "Return the summary JSON",
            idempotencyKey: "gw-cli-rpc-1",
          },
        },
        params: {
          sessionKey: CHAT,
          message: "Return the summary JSON",
          idempotencyKey: "gw-cli-rpc-1",
        },
        client: cliOperatorClient() as never,
        isWebchatConnect: () => false,
        respond: rpcRespond,
        context: context as unknown as GatewayRequestContext,
      });

      await waitFor(() => turn1.isSpawned());
      expect(inspectCliTurnForSession(CHAT).kind).toBe("running_unresumable");

      const pageRespond = await sendWebchatPageMessage("gw-cli-rpc-op-2", "Run after the CLI RPC.");
      expect(pageRespond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ runId: "gw-cli-rpc-op-2", status: "queued" }),
        undefined,
        { runId: "gw-cli-rpc-op-2" },
      );

      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(turn1.cancel).not.toHaveBeenCalled();
      expect(service.getComposerQueueSnapshot(CHAT).cliWaitReason).toBe("after_reply");

      turn1.finishExit(JSON.stringify({ message: "RPC reply intact.", session_id: "saved-rpc-sid" }));
      await waitFor(() =>
        rpcRespond.mock.calls.some((call) => (call[1] as { status?: string } | undefined)?.status === "ok"),
      );
      const finalCall = rpcRespond.mock.calls.find(
        (call) => (call[1] as { status?: string } | undefined)?.status === "ok",
      );
      expect(finalCall?.[0]).toBe(true);
      expect(finalCall?.[1]).toMatchObject({
        runId: "gw-cli-rpc-1",
        status: "ok",
        result: { payloads: [{ text: "RPC reply intact." }] },
      });

      await waitFor(() => turn2.isSpawned());
      turn2.finishExit(JSON.stringify({ message: "Operator reply after RPC.", session_id: "saved-rpc-sid" }));
      await service.waitForIdle();
    } finally {
      turn1.finishExit(JSON.stringify({ message: "cleanup", session_id: "saved-rpc-sid" }));
      turn2.finishExit(JSON.stringify({ message: "cleanup", session_id: "saved-rpc-sid" }));
    }

    expect(store.deliveryStatus({ sessionKey: CHAT, idempotencyKey: "gw-cli-rpc-op-2" })).toMatchObject({
      status: "processed",
    });
  });
});
