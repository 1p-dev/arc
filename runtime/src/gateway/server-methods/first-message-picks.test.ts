import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { GatewayRequestContext } from "./types.js";

/**
 * The picks sent with a chat's first message, at every door that takes one, through the real doors, queue, routing and
 * session store. Doubled: the harness process (`initializeSession` records its session row as the ACP manager does),
 * the transcription, the command and the run.
 */

const state = vi.hoisted(() => ({
  agentCommand: vi.fn(),
  started: [] as Array<{ sessionKey: string; agent: string }>,
  /** Runs while the harness starts, before its session row is written. */
  whileStarting: undefined as (() => Promise<unknown>) | undefined,
  /** Holds a message sent straight to the `agent` RPC between its start decision and its row. */
  directSend: undefined as Promise<void> | undefined,
  dispatchInbound: vi.fn(),
  /** The decision model Auto asks. */
  judge: vi.fn(),
  transcribedOn: [] as Array<string | undefined>,
  /** The gateway the queue dispatches to. */
  gateway: undefined as GatewayRequestContext | undefined,
}));

vi.mock("./agent-audio-transcription.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./agent-audio-transcription.js")>();
  return {
    ...actual,
    transcribeAudioAttachments: async (params: Parameters<typeof actual.transcribeAudioAttachments>[0]) => {
      state.transcribedOn.push(params.turnContext?.poolId);
      if (params.message === DIRECT_TEXT) {
        await state.directSend;
      }
      return await actual.transcribeAudioAttachments(params);
    },
  };
});
vi.mock("../../judge/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../judge/service.js")>()),
  judge: state.judge,
}));
vi.mock("../../auto-reply/dispatch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../auto-reply/dispatch.js")>()),
  dispatchInboundMessage: state.dispatchInbound,
}));

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin]);

vi.mock("../../commands/agent.js", () => ({
  agentCommand: state.agentCommand,
  agentCommandFromIngress: state.agentCommand,
}));

vi.mock("../../sessions/chat-attachment-manifest.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/chat-attachment-manifest.js")>()),
  requireChatAttachmentRefsAccess: async () => undefined,
}));

vi.mock("../../acp/control-plane/manager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../acp/control-plane/manager.js")>()),
  getAcpSessionManager: () => ({
    resolveSession: () => ({ kind: "none" as const, sessionKey: "" }),
    hasRunningTurn: () => false,
    hasLiveTurn: () => false,
    initializeSession: async (input: {
      cfg: PlayerOneConfig;
      sessionKey: string;
      agent: string;
      expectNoSession?: true;
      pickedPool?: { poolId: string; coversChildren?: boolean };
    }) => {
      state.started.push({ sessionKey: input.sessionKey, agent: input.agent });
      await state.whileStarting?.();
      const target = createSessionTarget({
        sessionKey: input.sessionKey,
        kind: "harness",
        harness: "claude",
        place: { kind: "gateway" },
        recordedAt: 1,
      });
      if (!target.ok) {
        throw new Error(target.error);
      }
      await upsertAcpSessionMeta({
        cfg: input.cfg,
        sessionKey: input.sessionKey,
        sessionTarget: target.target,
        ...(input.expectNoSession ? { expectNoSession: true as const } : {}),
        ...(input.pickedPool ? { pickedPool: input.pickedPool } : {}),
        mutate: () => ({
          backend: "arc-harness",
          agent: input.agent,
          runtimeSessionName: input.sessionKey,
          mode: "persistent",
          state: "idle",
          lastActivityAt: 1,
        }),
      });
    },
  }),
}));

const { createA2aTestEnvironment } = await import("../../a2a/a2a.test-helpers.js");
const { upsertAcpSessionMeta } = await import("../../acp/runtime/session-meta.js");
const { defaultAgentHarnessRow, setAgentHarness } = await import("../../agents/agent-harness/store.js");
const { saveAuthProfileStore } = await import("../../agents/auth-profiles/store.js");
const { invalidateAgentLocalResourcePrincipalCache } = await import("../../agents/policy/local-resource-principal.js");
const { UNREADABLE_ACCOUNT_POOL_ID, writeAccountPool } = await import("../../agents/routing/pools-store.js");
const { isRoutingStoreAvailable } = await import("../../agents/routing/pool-fence-seen.js");
const { setProvidersDbPathForTests, upsertProvider } = await import("../../agents/providers/store.js");
const { _routerInternals, flushRouterCaches } = await import("../../agents/routing/router.js");
const { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } =
  await import("../../agents/routing/store.js");
const { createGatewaySessionInputDeliveryService } = await import("../../agents/session-input/gateway.js");
const { setSessionWaitingForComputer } = await import("../../agents/session-input/computer-wait.js");
const { createSessionInputQueueStore } = await import("../../agents/session-input/store.js");
const { currentTurnUseScope } = await import("../../agents/turn-use-scope.js");
const { __clearAllowlistCache } = await import("../../agents/tools/policy/allowlist.js");
const { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } = await import("../../chat-catalog/store.js");
const { clearConfigCache, loadConfig } = await import("../../config/config.js");
const { closeSessionsDb, setSessionsDbPathForTests } = await import("../../config/sessions/sessions-db.js");
const { getPlayerOneDb } = await import("../../player-one-db/database.js");
const { clearGatewaySessionInputRuntime, setGatewaySessionInputRuntime } =
  await import("../../plugins/runtime/index.js");
const { closeOrchestrationDb } = await import("../../player-one-db/orchestration-store.js");
const { createProject, setSessionProjectId } = await import("../../projects/store.js");
const { createSessionTarget } = await import("../../sessions/session-target.js");
const { clearGatewayComposerQueueService, setGatewayComposerQueueService } =
  await import("../composer-queue-runtime.js");
const { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } = await import("../method-scopes.js");
const { runGatewaySubagentFromSessionInput, setFallbackGatewayContext } = await import("../server-plugins.js");
const { createGatewayBoundSessionInputRuntime } = await import("../session-input-runtime.js");
const { performGatewaySessionReset } = await import("../session-reset-service.js");
const { loadSessionEntry } = await import("../session-utils.js");
const { agentHandlers } = await import("./agent.js");
const { chatAppendHandlers } = await import("./chat-append.js");
const { chatQueueHandlers } = await import("./chat-queue.js");
const { picksForQueuedTurn } = await import("./chat-queue-start.js");
const { storeStartPicks } = await import("./start-picks-store.js");
const { chatHandlers } = await import("./chat.js");
const { createComposerCommandRunner } = await import("./chat-queue-executors.js");
const { resolvePickedPoolId } = await import("./new-chat-pool.js");
const { TurnGivenBackError } = await import("../../agents/session-input/given-back-turn.js");
const { CommandLaneClearedError } = await import("../../process/command-queue.js");
const { toSubagentWaitResult } = await import("../agent-wait-result.js");
const { persistChatRequestFailureInSessionLane } = await import("../chat-request-failure.js");
const { updateSessionStoreEntry } = await import("../../config/sessions/store.js");

const CATALOG = [
  { id: "claude-opus-4-6", name: "Claude Opus 4.6", provider: "anthropic", contextWindow: 200_000 },
  { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic", contextWindow: 200_000 },
  { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", provider: "anthropic", contextWindow: 100_000 },
];

/** The text of a message sent straight to a door, not through the queue. */
const DIRECT_TEXT = "sent straight";

/** An ordinary agent's new chat, and a harness agent's. */
const ORDINARY_CHAT = "agent:planner:chat:11111111-1111-4111-8111-111111111111";

/** What the microphone recorder sends (`AgentRuntimeProvider`'s voice path). */
const VOICE_NOTE = {
  workspaceId: "ws-1",
  path: "uploads/voice-1.webm",
  fileName: "voice-1.webm",
  mimeType: "audio/webm",
  size: 2048,
  origin: "voice-recorder",
};

let env: ReturnType<typeof createA2aTestEnvironment>;
let service: ReturnType<typeof createGatewaySessionInputDeliveryService> | undefined;

function createContext(): GatewayRequestContext {
  return {
    broadcast: vi.fn(),
    broadcastToConnIds: vi.fn(),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map(),
    chatAbortControllers: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatAbortedRuns: new Map(),
    addChatRun: vi.fn(),
    removeChatRun: vi.fn(),
    getSessionEventSubscriberConnIds: () => new Set<string>(),
    dedupe: new Map(),
    registerToolEventRecipient: vi.fn(),
    loadGatewayModelCatalog: async () => CATALOG,
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() },
  } as unknown as GatewayRequestContext;
}

function browserClient(scopes = [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE], internal?: Record<string, unknown>) {
  return {
    connId: "conn-browser",
    connect: { role: "operator", scopes, client: { id: "player-one-control-ui", mode: "webchat" } },
    ...(internal ? { internal } : {}),
  };
}

/** A plugin route's client: admin scope, the runtime's backend id, no `internal`. */
function backendClient() {
  return {
    connect: {
      role: "operator",
      scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
      client: { id: "gateway-client", mode: "backend", version: "internal", platform: "node" },
    },
  };
}

/** What a test holds, and the requests it started: let go and awaited after it, so a failing one blocks no other. */
const holds: Array<() => void> = [];
const requests: Array<Promise<unknown>> = [];

function hold(): { until: Promise<void>; release: () => void } {
  let release = () => {};
  const until = new Promise<void>((resolve) => {
    release = resolve;
  });
  holds.push(release);
  return { until, release };
}

async function request(call: Promise<void> | void): Promise<void> {
  const sent = Promise.resolve(call);
  requests.push(sent);
  await sent;
}

type Door = "agent" | "chat.send" | "chat.queue.enqueue";
type Answer = { ok: boolean; payload?: Record<string, unknown>; message?: string; details?: unknown };

let nextMessage = 0;

/** Sends one message through a door as the operator's browser does, or as `client`. */
async function send(
  door: Door,
  sessionKey: string,
  extra: Record<string, unknown> = {},
  client: unknown = browserClient(),
  context: GatewayRequestContext = createContext(),
): Promise<Answer> {
  const params = {
    sessionKey,
    idempotencyKey: `message-${++nextMessage}`,
    ...(door === "chat.queue.enqueue" ? { kind: "message", text: "hello" } : { message: "hello" }),
    ...extra,
  };
  const respond = vi.fn();
  const handler = { ...agentHandlers, ...chatHandlers, ...chatQueueHandlers }[door];
  await request(
    handler({
      req: { id: "req-1", type: "req", method: door, params },
      params,
      client: client as never,
      isWebchatConnect: () => true,
      respond,
      context,
    }),
  );
  const [ok, payload, error] = respond.mock.calls[0] ?? [];
  const refused = error as { message?: string; details?: unknown } | undefined;
  return { ok, payload, message: refused?.message, details: refused?.details };
}

/** How a run ended, asked as the queue asks it. */
async function endOfRun(runId: string) {
  const respond = vi.fn();
  const params = { runId, timeoutMs: 5_000 };
  await agentHandlers["agent.wait"]({
    req: { id: "wait-1", type: "req", method: "agent.wait", params },
    params,
    client: null,
    isWebchatConnect: () => false,
    respond,
    context: state.gateway!,
  });
  return toSubagentWaitResult(respond.mock.calls[0]?.[1]);
}

async function runQueue(): Promise<void> {
  service?.start();
  await service?.drainNow();
  await service?.waitForIdle();
}

/** Keeps a refused first message in the chat, as the gateway does for the chat page. */
async function keepRefusedMessage(sessionKey: string): Promise<void> {
  const kept = await persistChatRequestFailureInSessionLane({
    sessionKey,
    message: "hello",
    idempotencyKey: "refused-1",
    rawError: "Refused.",
  });
  expect(kept.ok).toBe(true);
}

/** Makes a chat that has run and is larger than Haiku's window in `CATALOG`. */
async function haveLongChat(sessionKey: string): Promise<void> {
  await keepRefusedMessage(sessionKey);
  const { storePath } = loadSessionEntry(sessionKey);
  await updateSessionStoreEntry({
    storePath,
    sessionKey,
    update: async () => ({
      startedAt: 1,
      modelProvider: "anthropic",
      model: "claude-opus-4-6",
      totalTokens: 150_000,
      totalTokensFresh: true,
      usageModelProvider: "anthropic",
      usageModel: "claude-opus-4-6",
    }),
  });
}

const TOO_SMALL = { model: "anthropic/claude-haiku-4-5" };
const TOO_SMALL_WORDS = "this thread is ~150k tokens; that model's window is 100k";

const rowOf = (sessionKey: string) => loadSessionEntry(sessionKey).entry;

function writeConfig(acpEnabled = true): void {
  const config = {
    acp: { enabled: acpEnabled },
    agents: {
      list: [
        { id: "main", default: true },
        { id: "planner", tools: { profile: "coding" } },
      ],
    },
  };
  fs.writeFileSync(path.join(env.directory, "1p.json"), JSON.stringify(config));
  clearConfigCache();
  invalidateAgentLocalResourcePrincipalCache();
  __clearAllowlistCache();
}

function routePlannerTo(model: string): void {
  writeRoutingTable({
    rules: [{ id: "planner-rule", when: [{ provider: "agent", value: "planner" }], use: { models: [model] } }],
  });
  flushRouterCaches();
}

function writePool(id: string, allowedHarnesses: Array<"arc" | "claude">): void {
  writeAccountPool({
    id,
    name: id,
    isDefault: id === "default",
    strategy: { kind: "inherit" },
    accountOrder: ["anthropic:sub"],
    allowedHarnesses,
  });
}

beforeEach(async () => {
  env = createA2aTestEnvironment("queued-first-message-");
  setSessionsDbPathForTests(path.join(env.directory, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(env.directory, "catalog.db"));
  setRoutingDbPathForTests(path.join(env.directory, "routing.db"));
  writeConfig();
  saveAuthProfileStore({
    version: 1,
    profiles: {
      "anthropic:sub": { type: "oauth", provider: "anthropic", access: "tok", expires: Date.now() + 3_600_000 },
    },
    usageStats: {},
    accountPlace: { "anthropic:sub": "routable" },
  });
  writePool("default", ["arc", "claude"]);
  routePlannerTo("anthropic/claude-opus-4-6[harness=claude]");
  await setAgentHarness({ ...defaultAgentHarnessRow("robin", "claude"), model: "anthropic/claude-opus-4-6" });
  state.started = [];
  state.whileStarting = undefined;
  state.directSend = undefined;
  state.transcribedOn = [];
  state.dispatchInbound.mockReset();
  state.dispatchInbound.mockResolvedValue(undefined);
  state.judge.mockReset();
  state.judge.mockResolvedValue({ provider: "typesafe", model: "decision-fixture", latencyMs: 1, answers: {} });
  state.agentCommand.mockReset();
  state.agentCommand.mockResolvedValue({ payloads: [] });
  state.gateway = createContext();
  setFallbackGatewayContext(state.gateway);
  service = createGatewaySessionInputDeliveryService({
    store: createSessionInputQueueStore(getPlayerOneDb()),
    logger: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
    subagent: { waitForRun: vi.fn(async ({ runId }) => await endOfRun(runId)) },
    runFromStoredAuthority: runGatewaySubagentFromSessionInput,
    prepareAttachments: async () => {
      state.transcribedOn.push(currentTurnUseScope()?.poolId);
      return { agentId: "planner", message: "what the note says", attachments: [] };
    },
    completeAttachmentPreparation: async () => undefined,
    runComposerCommand: createComposerCommandRunner({ loadGatewayModelCatalog: async () => CATALOG }),
  });
  setGatewayComposerQueueService(service);
  setGatewaySessionInputRuntime(createGatewayBoundSessionInputRuntime(service));
});

afterEach(async () => {
  for (const release of holds.splice(0)) {
    release();
  }
  await Promise.allSettled(requests.splice(0));
  clearGatewayComposerQueueService();
  clearGatewaySessionInputRuntime();
  service?.stop();
  service = undefined;
  closeOrchestrationDb();
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  flushRouterCaches();
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  env.dispose();
  invalidateAgentLocalResourcePrincipalCache();
  __clearAllowlistCache();
});

const PICKS = { poolId: "picked", thinkingLevel: "high" };
const ON_THE_ROW = { poolId: "picked", poolAssignedBy: "operator", thinkingLevel: "high" };

describe("the picks sent with a chat's first message", () => {
  beforeEach(() => {
    routePlannerTo("anthropic/claude-opus-4-6");
    writePool("picked", ["arc", "claude"]);
  });

  it.each(["agent", "chat.send"] as const)("%s stores them before it answers, and names them", async (door) => {
    const answer = await send(door, ORDINARY_CHAT, { sessionOverrides: PICKS });
    expect(answer.ok).toBe(true);
    expect(answer.payload?.appliedOverrides).toEqual(["poolId", "thinkingLevel"]);
    expect(answer.payload).not.toHaveProperty("modelRefused");
    expect(rowOf(ORDINARY_CHAT)).toMatchObject(ON_THE_ROW);
  });

  it("has them on the row when a command sent with chat.send is dispatched", async () => {
    let seen: unknown;
    state.dispatchInbound.mockImplementation(async () => {
      seen = rowOf(ORDINARY_CHAT);
    });
    expect((await send("chat.send", ORDINARY_CHAT, { message: "/status", sessionOverrides: PICKS })).ok).toBe(true);
    expect(seen).toMatchObject(ON_THE_ROW);
  });

  it.each(["agent", "chat.send"] as const)("%s names a cleared pick as applied", async (door) => {
    const answer = await send(door, ORDINARY_CHAT, { sessionOverrides: { poolId: null } });
    expect(answer.payload?.appliedOverrides).toEqual(["poolId"]);
    expect(rowOf(ORDINARY_CHAT)?.poolId).toBeUndefined();
  });

  it.each(["agent", "chat.send"] as const)("%s says why a model too small for the chat was refused", async (door) => {
    await haveLongChat(ORDINARY_CHAT);
    const answer = await send(door, ORDINARY_CHAT, { sessionOverrides: { ...TOO_SMALL, thinkingLevel: "high" } });
    expect(answer).toMatchObject({
      ok: true,
      payload: {
        appliedOverrides: ["thinkingLevel"],
        modelRefused: { message: expect.stringContaining(TOO_SMALL_WORDS) },
      },
    });
    expect(rowOf(ORDINARY_CHAT)?.modelOverride).toBeUndefined();
  });

  it("answers as before when chat.send carries none", async () => {
    expect((await send("chat.send", ORDINARY_CHAT)).payload).not.toHaveProperty("appliedOverrides");
  });

  it.each(["agent", "chat.send"] as const)("%s transcribes a recording on the picked pool", async (door) => {
    await send(door, ORDINARY_CHAT, { attachments: [VOICE_NOTE], sessionOverrides: { poolId: "picked" } });
    expect(state.transcribedOn).toEqual(["picked"]);
  });

  it.each(["agent", "chat.send"] as const)(
    "%s lets nobody pay for a recording that clears the pool while the project's pools can't be read",
    async (door) => {
      const project = createProject({ name: "Client work", allowedPools: ["picked"] });
      setSessionProjectId(ORDINARY_CHAT, project.id);
      getPlayerOneDb().prepare("UPDATE projects SET allowed_pools_json = '{}' WHERE id = ?").run(project.id);
      const answer = await send(door, ORDINARY_CHAT, { attachments: [VOICE_NOTE], sessionOverrides: { poolId: null } });
      expect(answer).toMatchObject({ ok: false, details: { reason: "chat_start_refused" } });
      expect(state.transcribedOn).toEqual([]);
      // Asked past that refusal, the pool for the recording is still one that refuses every account.
      expect(
        resolvePickedPoolId({ picked: null, sessionKey: ORDINARY_CHAT, agentId: "planner", config: loadConfig() }),
      ).toBe(UNREADABLE_ACCOUNT_POOL_ID);
    },
  );

  it.each([
    ["poolId", { poolId: "picked" }, "account pool overrides are not authorized for this caller."],
    ["model", { model: "anthropic/claude-sonnet-4-6" }, "provider/model overrides are not authorized for this caller."],
    ["autoModel", { autoModel: true }, "provider/model overrides are not authorized for this caller."],
    ["runOn", { runOn: "arc" }, "runOn overrides are not authorized for this caller."],
  ])("both direct doors refuse %s from a write-only connection in the same words", async (_name, picks, words) => {
    const writeOnly = browserClient([READ_SCOPE, WRITE_SCOPE]);
    for (const door of ["agent", "chat.send"] as const) {
      expect(await send(door, ORDINARY_CHAT, { sessionOverrides: picks }, writeOnly)).toMatchObject({
        ok: false,
        message: words,
      });
    }
    expect(rowOf(ORDINARY_CHAT)).toBeUndefined();
  });

  it("chat.send takes a pool from the owner's own connection only, not from a backend client", async () => {
    expect((await send("chat.send", ORDINARY_CHAT, { sessionOverrides: PICKS }, backendClient())).ok).toBe(false);
    expect(rowOf(ORDINARY_CHAT)).toBeUndefined();
  });

  it.each([
    [{ poolId: "picked" }, { reason: "picks_refused", pick: "poolId" }],
    [{ runOn: "arc" }, { reason: "picks_refused", pick: "runOn" }],
    [
      { model: "anthropic/claude-sonnet-4-6" },
      { reason: "picked_model_refused", model: "anthropic/claude-sonnet-4-6" },
    ],
  ])("every door marks the refusal of %j, so the page keeps the message", async (picks, details) => {
    for (const door of ["agent", "chat.send", "chat.queue.enqueue"] as const) {
      const answer = await send(
        door,
        ORDINARY_CHAT,
        { sessionOverrides: picks },
        browserClient([READ_SCOPE, WRITE_SCOPE]),
      );
      expect(answer).toMatchObject({ ok: false, details });
    }
  });

  it.each(["agent", "chat.send", "chat.queue.enqueue"] as const)(
    "%s starts nothing for a picked pool while the account pools can't be read",
    async (door) => {
      const routingDb = path.join(env.directory, "routing.db");
      closeRoutingStore();
      for (const file of [routingDb, `${routingDb}-wal`, `${routingDb}-shm`]) {
        fs.rmSync(file, { force: true });
      }
      setRoutingDbPathForTests(routingDb);
      expect(isRoutingStoreAvailable()).toBe(false);
      const picks = { poolId: "picked", runOn: "claude" };
      expect(await send(door, ORDINARY_CHAT, { sessionOverrides: picks })).toMatchObject({
        ok: false,
        message: expect.stringContaining("The account pools can't be read now"),
        details: { reason: "picks_refused", pick: "poolId" },
      });
      expect(state.started).toEqual([]);
      expect(rowOf(ORDINARY_CHAT)).toBeUndefined();
    },
  );

  it("chat.send refuses picks while the chat's messages wait for its computer", async () => {
    setSessionWaitingForComputer(ORDINARY_CHAT, true);
    try {
      expect(await send("chat.send", ORDINARY_CHAT, { sessionOverrides: PICKS })).toMatchObject({
        ok: false,
        details: { reason: "picks_refused" },
      });
      expect(rowOf(ORDINARY_CHAT)).toBeUndefined();
    } finally {
      setSessionWaitingForComputer(ORDINARY_CHAT, false);
    }
  });

  it("chat.send refuses two different places to run", async () => {
    const answer = await send("chat.send", ORDINARY_CHAT, { runOn: "arc", sessionOverrides: { runOn: "claude" } });
    expect(answer.message).toContain("name different places");
  });

  it("chat.send refuses picks from a coding harness's key", async () => {
    const harness = browserClient([WRITE_SCOPE], {
      apiKeyCaller: { keyId: "k-1", displayName: "laptop", scopes: ["mcp.chat"], allowedMethods: new Set() },
    });
    const answer = await send("chat.send", ORDINARY_CHAT, { sessionOverrides: { thinkingLevel: "high" } }, harness);
    expect(answer.message).toContain("Send the message without picks");
  });

  it("leaves no chat behind when a pick can't be stored", async () => {
    for (const door of ["agent", "chat.send"] as const) {
      expect((await send(door, ORDINARY_CHAT, { sessionOverrides: { thinkingLevel: "no-such-level" } })).ok).toBe(
        false,
      );
      expect(rowOf(ORDINARY_CHAT)).toBeUndefined();
    }
  });
});

describe("the picks of a message a steer's restart gave back to the queue", () => {
  it("leave a choice made since then, a hand-picked account included", async () => {
    // In a chat that has started: a new one has the picks on its row already.
    await haveLongChat(ORDINARY_CHAT);
    routePlannerTo("anthropic/claude-opus-4-6");
    writePool("picked", ["arc", "claude"]);
    writePool("newer", ["arc", "claude"]);
    const newer = {
      poolId: "newer",
      providerOverride: "anthropic",
      modelOverride: "claude-sonnet-4-6",
      authProfileOverride: "anthropic:sub",
      authProfileOverrideSource: "user" as const,
    };
    const seen: unknown[] = [];
    state.agentCommand.mockImplementationOnce(async () => {
      seen.push(rowOf(ORDINARY_CHAT));
      const { storePath } = loadSessionEntry(ORDINARY_CHAT);
      await updateSessionStoreEntry({ storePath, sessionKey: ORDINARY_CHAT, update: async () => newer });
      throw new TurnGivenBackError(new CommandLaneClearedError(`session:${ORDINARY_CHAT}`, true));
    });
    state.agentCommand.mockImplementationOnce(async () => {
      seen.push(rowOf(ORDINARY_CHAT));
      return { payloads: [] };
    });

    const picks = { model: "anthropic/claude-opus-4-6", poolId: "picked" };
    expect((await send("chat.queue.enqueue", ORDINARY_CHAT, { sessionOverrides: picks })).ok).toBe(true);
    await vi.waitFor(async () => {
      await runQueue();
      expect(state.agentCommand).toHaveBeenCalledTimes(2);
    });

    expect(seen[0]).toMatchObject({ poolId: "picked", modelOverride: "claude-opus-4-6" });
    expect(seen[1]).toMatchObject(newer);
  });
});

describe("the message after a refused first one", () => {
  it.each(["agent", "chat.send", "chat.queue.enqueue"] as const)(
    "through %s still follows the routing rule to a harness",
    async (door) => {
      await keepRefusedMessage(ORDINARY_CHAT);
      expect(rowOf(ORDINARY_CHAT)).toMatchObject({ startRefused: true });
      expect((await send(door, ORDINARY_CHAT)).ok).toBe(true);
      expect(state.started).toEqual([{ sessionKey: ORDINARY_CHAT, agent: "claude" }]);
      expect(rowOf(ORDINARY_CHAT)).not.toHaveProperty("startRefused");
    },
  );

  it.each(["agent", "chat.send", "chat.queue.enqueue"] as const)("through %s may name where it runs", async (door) => {
    routePlannerTo("anthropic/claude-opus-4-6");
    await keepRefusedMessage(ORDINARY_CHAT);
    expect(await send(door, ORDINARY_CHAT, { sessionOverrides: { runOn: "claude" } })).toMatchObject({ ok: true });
    expect(state.started).toEqual([{ sessionKey: ORDINARY_CHAT, agent: "claude" }]);
  });

  it("starts on the harness with the picked pool and its helper flag on the row", async () => {
    routePlannerTo("anthropic/claude-opus-4-6");
    writePool("picked", ["arc", "claude"]);
    await keepRefusedMessage(ORDINARY_CHAT);
    const picks = { runOn: "claude", poolId: "picked", poolCoversChildren: false };
    expect(await send("chat.send", ORDINARY_CHAT, { sessionOverrides: picks })).toMatchObject({ ok: true });
    expect(rowOf(ORDINARY_CHAT)).toMatchObject({
      acp: { agent: "claude" },
      poolId: "picked",
      poolAssignedBy: "operator",
      poolCoversChildren: false,
    });
  });

  it("keeps its place once a message has started it", async () => {
    routePlannerTo("anthropic/claude-opus-4-6");
    await keepRefusedMessage(ORDINARY_CHAT);
    await send("agent", ORDINARY_CHAT);
    const moved = await send("agent", ORDINARY_CHAT, { sessionOverrides: { runOn: "claude" } });
    expect(moved.message).toContain("cannot change where it runs");
  });

  it("is refused in the queue when the one ahead of it lost its picks, unless it brings its own", async () => {
    writePool("picked", ["arc", "claude"]);
    const { until, release } = hold();
    state.directSend = until;
    const first = send("agent", ORDINARY_CHAT, {
      message: DIRECT_TEXT,
      sessionOverrides: { poolId: "picked", thinkingLevel: "no-such-level" },
    });
    const without = send("chat.queue.enqueue", ORDINARY_CHAT);
    const withPicks = send("chat.queue.enqueue", ORDINARY_CHAT, { sessionOverrides: { poolId: "picked" } });
    release();
    expect((await first).ok).toBe(false);
    expect((await without).message).toContain("Pick it again");
    expect(await withPicks).toMatchObject({ ok: true, message: undefined });
  });
});

describe("a chat started on Auto whose agent has a model set to a harness", () => {
  // Two models Auto may choose between.
  const OPUS = "anthropic/claude-opus-5-5";
  const SONNET = "anthropic/claude-sonnet-5-5";
  const onAuto = { sessionOverrides: { autoModel: true } };

  beforeEach(() => {
    setProvidersDbPathForTests(path.join(env.directory, "providers.db"));
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    _routerInternals.primedCatalogForTests = {
      known: new Set([OPUS, SONNET]),
      capabilities: new Map(),
      contextWindows: new Map(),
      inputs: new Map(),
      firstModelByProvider: new Map([["anthropic", "claude-opus-5-5"]]),
      signature: "first-message-picks-fixture",
    };
    writeRoutingTable({
      rules: [
        {
          id: "planner-rule",
          when: [{ provider: "agent", value: "planner" }],
          use: { models: [OPUS, `${SONNET}[harness=claude]`] },
        },
      ],
    });
    flushRouterCaches();
    state.dispatchInbound.mockImplementation(
      async ({ replyOptions }: { replyOptions: { onSessionRowSaved?: () => Promise<unknown> } }) => {
        await replyOptions.onSessionRowSaved?.();
      },
    );
  });

  afterEach(() => {
    _routerInternals.primedCatalogForTests = null;
    setProvidersDbPathForTests(null);
  });

  /** The queued first message has run, once, and nothing of it is held back. */
  function expectQueuedMessageRan(): void {
    expect(state.agentCommand).toHaveBeenCalledTimes(1);
    expect(state.agentCommand.mock.calls[0]?.[0]).toMatchObject({ sessionKey: ORDINARY_CHAT });
    expect(service?.getComposerQueueSnapshot(ORDINARY_CHAT).items).toEqual([]);
  }

  it.each(["agent", "chat.send", "chat.queue.enqueue"] as const)(
    "asks Auto once through %s, before its place is settled, and not again in its first turn",
    async (door) => {
      const answer = await send(door, ORDINARY_CHAT, onAuto);
      expect(answer).toMatchObject({ ok: true, message: undefined });
      if (door !== "chat.queue.enqueue") {
        expect(answer.payload?.appliedOverrides).toEqual(["autoModel"]);
      }
      await vi.waitFor(() => expect(rowOf(ORDINARY_CHAT)?.autoModelAsked).toBe(true));
      await runQueue();
      expect(rowOf(ORDINARY_CHAT)?.autoModelPending).toBeUndefined();
      expect(state.judge).toHaveBeenCalledTimes(1);
      if (door === "chat.queue.enqueue") {
        expectQueuedMessageRan();
      }
    },
  );

  it("runs a queued first message on Auto on the pool picked with it", async () => {
    writePool("picked", ["arc", "claude"]);
    let seen: unknown;
    state.agentCommand.mockImplementation(async () => {
      seen = rowOf(ORDINARY_CHAT);
      return { payloads: [] };
    });
    const sessionOverrides = { autoModel: true, poolId: "picked", poolCoversChildren: false };
    expect((await send("chat.queue.enqueue", ORDINARY_CHAT, { sessionOverrides })).ok).toBe(true);
    await runQueue();
    expectQueuedMessageRan();
    expect(seen).toMatchObject({
      autoModelAsked: true,
      poolId: "picked",
      poolAssignedBy: "operator",
      poolCoversChildren: false,
    });
    expect(state.judge).toHaveBeenCalledTimes(1);
  });

  it.each(["agent", "chat.send", "chat.queue.enqueue"] as const)(
    "takes fast mode off through %s, since its cost on the model that answers was never shown",
    async (door) => {
      const picks = { autoModel: true, fastMode: true, fastModeCostShown: true };
      expect((await send(door, ORDINARY_CHAT, { sessionOverrides: picks })).ok).toBe(true);
      await vi.waitFor(() => expect(rowOf(ORDINARY_CHAT)?.autoModelAsked).toBe(true));
      await runQueue();
      await vi.waitFor(() => expect(rowOf(ORDINARY_CHAT)?.fastMode).toBeUndefined());
      expect(rowOf(ORDINARY_CHAT)?.fastModeCostShown).toBeUndefined();
      if (door === "chat.queue.enqueue") {
        expectQueuedMessageRan();
      }
    },
  );

  it("has the pool picked with a message queued on Auto as soon as it is queued", async () => {
    writePool("picked", ["arc", "claude"]);
    const picks = { autoModel: true, poolId: "picked" };
    expect((await send("chat.queue.enqueue", ORDINARY_CHAT, { sessionOverrides: picks })).ok).toBe(true);
    expect(rowOf(ORDINARY_CHAT)).toMatchObject({ autoModelAsked: true, poolId: "picked", poolAssignedBy: "operator" });
    expect(rowOf(ORDINARY_CHAT)?.autoModelPending).toBeUndefined();
  });

  it("keeps the model the start gave the chat when the message clears the pick, once Auto was asked", async () => {
    await keepRefusedMessage(ORDINARY_CHAT);
    const { storePath, cfg } = loadSessionEntry(ORDINARY_CHAT);
    const pinned = {
      providerOverride: "anthropic",
      modelOverride: "claude-opus-5-5",
      modelInitiatedBy: "auto" as const,
    };
    await updateSessionStoreEntry({ storePath, sessionKey: ORDINARY_CHAT, update: async () => pinned });
    const picks = { named: ["model"], patch: { model: null }, onAuto: false, askedAuto: false };
    const store = { cfg, sessionKey: ORDINARY_CHAT, picks, loadGatewayModelCatalog: async () => CATALOG };
    expect(await storeStartPicks({ ...store, autoAnswered: true })).toMatchObject({ ok: true });
    expect(rowOf(ORDINARY_CHAT)).toMatchObject(pinned);
    expect(await storeStartPicks(store)).toMatchObject({ ok: true });
    expect(rowOf(ORDINARY_CHAT)?.modelOverride).toBeUndefined();
  });

  it("leaves a queued message's picks out where they would undo Auto's answer, and keeps the others", () => {
    const fast = { fastMode: true, fastModeCostShown: true as const };
    const picks = { autoModel: true as const, model: null, thinkingLevel: "high", poolId: "picked", ...fast };
    const chose = { model: OPUS, row: { autoModelAsked: true as const, thinkingLevel: "low" } };
    expect(picksForQueuedTurn(picks, chose)).toEqual({ poolId: "picked" });
    // Auto that named no level leaves the picked one, and one not asked yet leaves everything to the turn.
    expect(picksForQueuedTurn(picks, { row: { autoModelAsked: true } })).toEqual({
      poolId: "picked",
      thinkingLevel: "high",
    });
    expect(picksForQueuedTurn({ ...picks, runOn: "arc" }, undefined)).toEqual(picks);
    expect(picksForQueuedTurn({ runOn: "arc" }, undefined)).toBeUndefined();
  });

  it.each(["agent", "chat.send"] as const)(
    "leaves the asking to the first turn through %s when no model names a harness",
    async (door) => {
      routePlannerTo(OPUS);
      expect((await send(door, ORDINARY_CHAT, onAuto)).payload?.appliedOverrides).toEqual(["autoModel"]);
      expect(rowOf(ORDINARY_CHAT)).toMatchObject({ autoModelPending: true });
      expect(state.judge).not.toHaveBeenCalled();
    },
  );

  it("starts on Auto when the message clears the model along with it", async () => {
    routePlannerTo(OPUS);
    const picks = { autoModel: true, model: null, thinkingLevel: null };
    expect((await send("agent", ORDINARY_CHAT, { sessionOverrides: picks })).ok).toBe(true);
    expect(rowOf(ORDINARY_CHAT)).toMatchObject({ autoModelPending: true });
  });
});

describe("a queued first message's picks", () => {
  const queuedItems = () => service?.getComposerQueueSnapshot(ORDINARY_CHAT).items;

  /** Takes a waiting message out of the queue, as the chat page and the phone apps do. */
  async function takeOut(
    method: "chat.queue.remove" | "chat.queue.clear" | "chat.deliveryCancel",
    idempotencyKey: string,
  ): Promise<void> {
    const params = { sessionKey: ORDINARY_CHAT, ...(method === "chat.queue.clear" ? {} : { idempotencyKey }) };
    const respond = vi.fn();
    await request(
      { ...chatQueueHandlers, ...chatAppendHandlers }[method]({
        req: { id: "req-out", type: "req", method, params },
        params,
        client: browserClient() as never,
        isWebchatConnect: () => true,
        respond,
        context: createContext(),
      }),
    );
    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(queuedItems()).toEqual([]);
  }

  beforeEach(() => {
    routePlannerTo("anthropic/claude-opus-4-6");
    writePool("picked", ["arc", "claude"]);
  });

  it.each(["chat.queue.remove", "chat.queue.clear", "chat.deliveryCancel"] as const)(
    "stay the chat's when %s takes the message out before it runs",
    async (method) => {
      const queued = await send("chat.queue.enqueue", ORDINARY_CHAT, {
        idempotencyKey: "first",
        sessionOverrides: PICKS,
      });
      expect(queued).toMatchObject({ ok: true, message: undefined });
      await takeOut(method, "first");
      expect((await send("agent", ORDINARY_CHAT)).ok).toBe(true);
      expect(rowOf(ORDINARY_CHAT)).toMatchObject(ON_THE_ROW);
    },
  );

  it("have its recording transcribed on the picked pool", async () => {
    await send("chat.queue.enqueue", ORDINARY_CHAT, {
      text: "",
      attachments: [VOICE_NOTE],
      sessionOverrides: { poolId: "picked" },
    });
    await runQueue();
    expect(state.transcribedOn).toContain("picked");
    expect(state.transcribedOn.filter((poolId) => poolId !== "picked" && poolId !== undefined)).toEqual([]);
  });

  it("stay the chat's when it is reset while the message waits", async () => {
    await send("chat.queue.enqueue", ORDINARY_CHAT, { sessionOverrides: PICKS });
    const reset = await performGatewaySessionReset({
      key: ORDINARY_CHAT,
      reason: "reset",
      commandSource: "gateway:sessions.reset",
    });
    expect(reset.ok).toBe(true);
    await runQueue();
    expect(state.agentCommand).toHaveBeenCalledTimes(1);
    expect(rowOf(ORDINARY_CHAT)).toMatchObject(ON_THE_ROW);
  });

  it("leave the picked pool on a chat whose harness had started when another pick can't be stored", async () => {
    routePlannerTo("anthropic/claude-opus-4-6[harness=claude]");
    const refused = await send("chat.queue.enqueue", ORDINARY_CHAT, {
      sessionOverrides: { poolId: "picked", reasoningLevel: "no-such-level" },
    });
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain("invalid reasoningLevel");
    expect(queuedItems()).toEqual([]);
    expect(rowOf(ORDINARY_CHAT)).toMatchObject({ acp: { agent: "claude" }, poolId: "picked" });
    const again = await send("chat.queue.enqueue", ORDINARY_CHAT, { sessionOverrides: { poolId: "picked" } });
    expect(again).toMatchObject({ ok: true, message: undefined });
    await runQueue();
    expect(state.started).toHaveLength(1);
    expect(state.agentCommand).toHaveBeenCalledTimes(1);
    expect(rowOf(ORDINARY_CHAT)).toMatchObject({ poolId: "picked", poolAssignedBy: "operator" });
  });

  it("refuse a message waiting behind this one when storing them throws", async () => {
    const { until, release } = hold();
    // The model check reads the catalog first, storing the picks second.
    const loadGatewayModelCatalog = vi
      .fn(async (): Promise<typeof CATALOG> => {
        throw new Error("no catalog");
      })
      .mockImplementationOnce(async () => {
        await until;
        return CATALOG;
      });
    const context = { ...createContext(), loadGatewayModelCatalog } as unknown as GatewayRequestContext;
    const picks = { sessionOverrides: { model: "anthropic/claude-sonnet-4-6", poolId: "picked" } };
    const first = send("chat.queue.enqueue", ORDINARY_CHAT, picks, browserClient(), context);
    await vi.waitFor(() => expect(loadGatewayModelCatalog).toHaveBeenCalled());
    const behind = send("chat.queue.enqueue", ORDINARY_CHAT);
    release();
    expect((await first).ok).toBe(false);
    expect(loadGatewayModelCatalog).toHaveBeenCalledTimes(2);
    expect((await behind).message).toContain("Pick it again");
    expect(queuedItems()).toEqual([]);
  });

  it("wait for the message's turn in a chat that has started", async () => {
    await haveLongChat(ORDINARY_CHAT);
    await send("chat.queue.enqueue", ORDINARY_CHAT, { idempotencyKey: "later", sessionOverrides: PICKS });
    expect(rowOf(ORDINARY_CHAT)?.poolId).toBeUndefined();
    await takeOut("chat.queue.remove", "later");
    expect(rowOf(ORDINARY_CHAT)?.poolId).toBeUndefined();
  });
});

describe("a queued command's picks", () => {
  const command = { text: "/status", sessionOverrides: { poolId: "picked" } };

  beforeEach(() => {
    routePlannerTo("anthropic/claude-opus-4-6");
    writePool("picked", ["arc", "claude"]);
  });

  it("are on the chat's row before it runs", async () => {
    let seen: unknown;
    state.dispatchInbound.mockImplementation(async () => {
      seen = rowOf(ORDINARY_CHAT);
    });
    expect((await send("chat.queue.enqueue", ORDINARY_CHAT, command)).ok).toBe(true);
    await runQueue();
    expect(seen).toMatchObject({ poolId: "picked", poolAssignedBy: "operator" });
  });

  it("hold it with the reason when their model is too small for the chat", async () => {
    await haveLongChat(ORDINARY_CHAT);
    await send("chat.queue.enqueue", ORDINARY_CHAT, {
      text: "/status",
      sessionOverrides: { ...TOO_SMALL, poolId: "picked" },
    });
    await runQueue();
    expect(state.dispatchInbound).not.toHaveBeenCalled();
    const queue = service?.getComposerQueueSnapshot(ORDINARY_CHAT);
    expect(queue?.items[0]?.deliveryIssue).toContain(TOO_SMALL_WORDS);
    expect(rowOf(ORDINARY_CHAT)?.poolId).toBeUndefined();
  });

  it("hold it with the reason, once, when an edit removed the pool's stamp", async () => {
    // In a chat that has started: a new one has the picks on its row already.
    await haveLongChat(ORDINARY_CHAT);
    await send("chat.queue.enqueue", ORDINARY_CHAT, command);
    const db = getPlayerOneDb();
    const row = db.prepare("SELECT delivery_id, payload_json FROM session_input_queue").get() as {
      delivery_id: string;
      payload_json: string;
    };
    const { poolOverrideAuthorized: _stamp, ...unstamped } = JSON.parse(row.payload_json) as Record<string, unknown>;
    db.prepare("UPDATE session_input_queue SET payload_json = ? WHERE delivery_id = ?").run(
      JSON.stringify(unstamped),
      row.delivery_id,
    );
    await runQueue();
    expect(state.dispatchInbound).not.toHaveBeenCalled();
    const queue = service?.getComposerQueueSnapshot(ORDINARY_CHAT);
    expect(queue?.paused).toBe(true);
    expect(queue?.items[0]?.deliveryIssue).toContain("make the picks again");
    expect(rowOf(ORDINARY_CHAT)?.poolId).toBeUndefined();
  });
});

describe("a row a refused message made", () => {
  it("counts as started once a run has written to it", async () => {
    await keepRefusedMessage(ORDINARY_CHAT);
    const { storePath } = loadSessionEntry(ORDINARY_CHAT);
    await updateSessionStoreEntry({ storePath, sessionKey: ORDINARY_CHAT, update: async () => ({ startedAt: 1 }) });
    const moved = await send("agent", ORDINARY_CHAT, { sessionOverrides: { runOn: "claude" } });
    expect(moved.message).toContain("cannot change where it runs");
  });
});
