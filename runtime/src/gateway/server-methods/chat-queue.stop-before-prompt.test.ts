import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatAbortContext, invokeChatAbortHandler } from "./chat.abort.test-helpers.js";
import type { GatewayRequestContext } from "./types.js";

/**
 * A Stop while the operator's queued message is in a turn that has not handed it to the model yet: the check that
 * follows a compaction runs first. The queue, the `agent`, `agent.wait` and `chat.abort` methods, the agent command and
 * the session store are the real ones. The model run is the double, and answers as the runner does for a stopped check
 * (`agents/pi-embedded-runner/run.stopped-check.test.ts`).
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

const { createA2aTestEnvironment } = await import("../../a2a/a2a.test-helpers.js");
const { createGatewaySessionInputDeliveryService, resolveTranscriptPath } =
  await import("../../agents/session-input/gateway.js");
const { createSessionInputQueueStore } = await import("../../agents/session-input/store.js");
const { resetModelFallbackFixture, seedConnectedRoutingDefaultChain } =
  await import("../../agents/test-helpers/model-fallback-config-fixture.js");
const { clearConfigCache, clearRuntimeConfigSnapshot } = await import("../../config/config.js");
const { clearSessionStoreCacheForTest, mutateSessionStoreEntry } = await import("../../config/sessions.js");
const { getPlayerOneDb } = await import("../../player-one-db/database.js");
const { markGatewayDraining, resetAllLanes } = await import("../../process/command-queue.js");
const { readClientMessageId } = await import("../../sessions/client-message-id.js");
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
const { chatHandlers } = await import("./chat.js");

const CHAT = "agent:general:aa:stop-before-prompt";
const MESSAGE_ID = "written-by-the-operator";

let env: ReturnType<typeof createA2aTestEnvironment>;
let previousHome: string | undefined;
let store: ReturnType<typeof createSessionInputQueueStore>;
let service: ReturnType<typeof createGatewaySessionInputDeliveryService>;
let context: ReturnType<typeof createChatAbortContext>;

/** How often the operator's message stands in the chat. */
function timesInChat(): number {
  const transcript = resolveTranscriptPath(CHAT);
  if (!transcript || !fs.existsSync(transcript)) {
    return 0;
  }
  return fs
    .readFileSync(transcript, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as { type?: string; message?: { role?: string } })
    .filter(
      (entry) =>
        entry.type === "message" && entry.message?.role === "user" && readClientMessageId(entry.message) === MESSAGE_ID,
    ).length;
}

/** What a gateway process holds: a context and the queue's service, on the database the last one left. */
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
  env = createA2aTestEnvironment("stop-before-prompt-");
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
    mutate: () => ({ sessionId: "session-stop-before-prompt", updatedAt: Date.now() }),
  });

  startProcess();
});

afterEach(() => {
  service.stop();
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

function operatorWrites(): void {
  service.enqueueComposerMessage({
    delivery: {
      sessionKey: CHAT,
      idempotencyKey: MESSAGE_ID,
      input: { kind: "user", text: "please check the build" },
      steerMode: "interrupt",
    },
    displayText: "please check the build",
    steerMode: "interrupt",
    steerProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
    operatorConnection: true,
    composerAuthor: { ownerAuthority: true },
  });
}

/** The runner's answer for a turn stopped during the check. */
const STOPPED_CHECK = {
  payloads: [],
  meta: {
    durationMs: 5,
    aborted: true,
    stoppedBeforePrompt: true,
    agentMeta: { sessionId: "s", provider: "anthropic", model: "claude-test-opus-d" },
  },
};

describe("a Stop before the operator's queued message is handed to the model", () => {
  it("leaves the message in the chat, once, and does not run it again", async () => {
    embeddedRun.mockReset();
    embeddedRun.mockImplementation(async (params: { abortSignal?: AbortSignal }) => {
      await new Promise<void>((resolve) => {
        params.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return STOPPED_CHECK;
    });

    operatorWrites();
    await vi.waitFor(() => expect(embeddedRun).toHaveBeenCalledOnce(), { timeout: 20_000, interval: 20 });
    expect(timesInChat()).toBe(0);

    const respond = await invokeChatAbortHandler({
      handler: chatHandlers["chat.abort"],
      context,
      request: { sessionKey: CHAT },
      client: {
        connId: "conn-operator",
        connect: { device: { id: "dev-operator" }, scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE] },
      },
    });
    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true, aborted: true }));

    // Long enough for the queue's second try, a second after the first.
    await vi.waitFor(() => expect(store.countQueued()).toBe(0), { timeout: 20_000, interval: 50 });
    expect(timesInChat()).toBe(1);
    expect(embeddedRun).toHaveBeenCalledOnce();
  }, 60_000);
});

describe("a shutdown before the operator's queued message is handed to the model", () => {
  it("leaves the message in the queue, and the next process runs it once", async () => {
    let cut: () => void = () => {};
    embeddedRun.mockReset();
    embeddedRun.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        cut = resolve;
      });
      return STOPPED_CHECK;
    });
    operatorWrites();
    await vi.waitFor(() => expect(embeddedRun).toHaveBeenCalledOnce(), { timeout: 20_000, interval: 20 });

    markGatewayDraining();
    cut();
    await service.waitForIdle();
    expect(timesInChat()).toBe(0);
    expect(store.countQueued()).toBe(1);

    service.stop();
    resetAllLanes();
    embeddedRun.mockReset();
    embeddedRun.mockResolvedValue({
      payloads: [{ text: "done" }],
      meta: { durationMs: 5, agentMeta: { sessionId: "s", provider: "anthropic", model: "claude-test-opus-d" } },
    });
    startProcess();
    await vi.waitFor(() => expect(store.countQueued()).toBe(0), { timeout: 20_000, interval: 50 });
    expect(embeddedRun).toHaveBeenCalledOnce();
  }, 60_000);
});
