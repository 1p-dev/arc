import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentCommandOpts } from "../../agents/command/types.js";
import type { StoredSessionInputPayload } from "../../agents/session-input/types.js";
import type { SessionOwnerAuthoritySource } from "../../agents/session-owner-authority.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import type { SidebarChatPage } from "../../sidebar/store.js";
import type { VaultAuthorizationContext } from "../../vault/types.js";
import type { PlatformCallerConnection } from "../platform-caller.js";
import type { PlayerOneAuthService, PlayerOneAuthUser } from "../player-one-auth-service.js";
import type { GatewayRequestContext } from "./types.js";

/**
 * Primary-owner queued and joined composer messages:
 * - Every `SessionOwnerAuthoritySource` is judged across every source classifier on base.
 * - End to end through `chat.queue.enqueue`, `chat.queue.edit`, `session-input` delivery,
 *   `runGatewaySubagentFromSessionInput`, and `agent`: only the primary owner's direct admin
 *   connection carries `primaryOperatorQueued`, resolves as `queued-owner` with
 *   `primaryOperatorTurn: true`, records `session_operator_last` when a turn takes or drains the
 *   message, and leaves no sticky `ownerAuthority` stamp on an unstamped chat.
 * - Every refusal case differs from the allowed primary-owner case in one factor.
 * - All three turn-authority readers (`questions answered_here`, `oc_vault` delete,
 *   `harness_computer_consent` revoke) accept a queued primary-owner turn.
 */

const agentCommand = vi.hoisted(() => vi.fn());

vi.mock("../../commands/agent.js", () => ({ agentCommand, agentCommandFromIngress: agentCommand }));

const { createA2aTestEnvironment, createA2aTestKeys } = await import("../../a2a/a2a.test-helpers.js");
const { isA2aHostedChat } = await import("../../a2a/conversation/admission.js");
const { A2A_LOCAL_ONLY_RETURN_ROUTE } = await import("../../a2a/conversation/return-route.js");
const { ensureSelfA2aPeer } = await import("../../a2a/service.js");
const { openA2aContext } = await import("../../a2a/store/contexts.js");
const { createA2aGrant } = await import("../../a2a/store/grants.js");
const { upsertA2aPeer } = await import("../../a2a/store/peers.js");
const { upsertA2aPublishedAgent } = await import("../../a2a/store/publications.js");
const { grantOrdinaryHarnessComputerConsent, hasOrdinaryHarnessComputerConsent } =
  await import("../../agents/agent-harness/ordinary-computer-consent.js");
const { helperInheritsOwnerAuthority } = await import("../../agents/helper-owner-authority.js");
const { resolveRunSteeringClosure } = await import("../../agents/pi-embedded-runner/run/queue-handle.js");
const { __testing: runsTesting, setActiveEmbeddedRun } = await import("../../agents/pi-embedded-runner/runs.js");
const { invalidateAgentLocalResourcePrincipalCache } = await import("../../agents/policy/local-resource-principal.js");
const { createGatewaySessionInputDeliveryService } = await import("../../agents/session-input/gateway.js");
const { createSessionInputQueueStore } = await import("../../agents/session-input/store.js");
const { resolveSessionOwnerAuthority, shouldStampSessionOwnerAuthority } =
  await import("../../agents/session-owner-authority.js");
const { __testingPendingSteers, notifyMidTurnSteerDrained } = await import("../../agents/steering-pending.js");
const { steerIntoActiveRun } = await import("../../agents/steering.js");
const { createHarnessComputerConsentTool } = await import("../../agents/tools/harness-computer-consent.js");
const { deleteVaultItem } = await import("../../agents/tools/oc-vault-tool.delete.js");
const { isOperatorOwnerAuthoritySource } = await import("../../agents/tools/user-prompt-verify.js");
const { holdRunTurnOrigin, resetRunTurnOriginsForTest } = await import("../../agents/turn-origin.js");
const { isHostedOwnerTurnOfRun } = await import("../../agents/turn-use-context-of-run.js");
const { isOperatorsOwnMessage } = await import("../../auto-reply/reply/operators-own-message.js");
const { currentTurnCarriesOperatorAuthority } = await import("../../channels/operator/operator-turn-authority.js");
const { answerOwnQuestionHere } = await import("../../channels/operator/own-questions.js");
const { askOperator, getOperatorRequest } = await import("../../channels/operator/registry.js");
const { sessionIndexSetLineage } = await import("../../chat-catalog/session-index.js");
const { closeChatCatalogDbForTests, recordExternalUserActivity, setChatCatalogDbPathForTests } =
  await import("../../chat-catalog/store.js");
const { SessionStore } = await import("../../config/sessions.js");
const { closeSessionsDb, setSessionsDbPathForTests } = await import("../../config/sessions/sessions-db.js");
const { getPlayerOneDb } = await import("../../player-one-db/database.js");
const { closeOrchestrationDb, setOrchestrationDbPathForTests } =
  await import("../../player-one-db/orchestration-store.js");
const { DEFAULT_PROJECT_ID } = await import("../../projects/types.js");
const { resolveEntryOrigin } = await import("../../sessions/message-origin.js");
const { getPrimaryOperatorLastAt, recordOperatorParticipation, shouldRecordAgentParticipation } =
  await import("../../sidebar/operator-participation.js");
const { StaticVaultKeyProvider } = await import("../../vault/key-provider.js");
const { closeVaultRuntimeForTests, getVaultService, setVaultRuntimeOptionsForTests } =
  await import("../../vault/runtime.js");
const { clearGatewayComposerQueueService, setGatewayComposerQueueService } =
  await import("../composer-queue-runtime.js");
const { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } = await import("../method-scopes.js");
const { setProcessPlayerOneAuthServiceForTest } = await import("../player-one-auth-process.js");
const { runGatewaySubagentFromSessionInput, setFallbackGatewayContext } = await import("../server-plugins.js");
const { ensureSessionInputTarget } = await import("../session-input-target.js");
const { loadSessionEntry } = await import("../session-utils.js");
const { chatQueueHandlers } = await import("./chat-queue.js");
const { sidebarHandlers } = await import("./sidebar.js");

const EXISTING_CHAT = "agent:main:aa:11111111-1111-4111-8111-111111111111";
const EMPTY_CHAT = "agent:main:aa:22222222-2222-4222-8222-222222222222";
const OTHER_ORDINARY_CHAT = "agent:main:aa:33333333-3333-4333-8333-333333333333";
const HELPER_CHAT = "agent:scout:subagent:a2a-44444444-4444-4444-8444-444444444444";
const HOSTED_INACTIVE_CHAT = "agent:main:a2a:0123456789abcdef";
const HOSTED_ACTIVE_CHAT = "agent:main:a2a:fedcba9876543210";
const OPERATOR_STEER_PROVENANCE: InputProvenance = {
  kind: "external_user",
  sourceChannel: "webchat",
  origin: "operator",
};

const PRIMARY_OWNER: PlayerOneAuthUser = {
  id: "user-primary-owner",
  username: "primary-owner",
  role: "admin",
  createdAt: "2026-01-01T00:00:00.000Z",
  isSeedUser: true,
};

const CO_ADMIN: PlayerOneAuthUser = {
  id: "user-co-admin",
  username: "co-admin",
  role: "admin",
  createdAt: "2026-01-02T00:00:00.000Z",
  isSeedUser: false,
};

const OUTSIDE_APP = { source: "workspace", name: "org-map", scopeProjectId: "p-1", credential: "cred-1" };
const OWNER_APP = { ...OUTSIDE_APP, name: "owner-app", credential: "cred-2", mintedByOwner: true };

const OPERATOR_VAULT_CTX: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "operator-ui",
  projectId: DEFAULT_PROJECT_ID,
  consumer: "vault-ui",
  purpose: "test setup",
  operator: true,
};

let env: ReturnType<typeof createA2aTestEnvironment>;
let service: ReturnType<typeof createGatewaySessionInputDeliveryService> | undefined;

function installAuthRoster(): void {
  const byId = new Map<string, PlayerOneAuthUser>([
    [PRIMARY_OWNER.id, PRIMARY_OWNER],
    [CO_ADMIN.id, CO_ADMIN],
  ]);
  const byDevice: Record<string, PlayerOneAuthUser> = {
    "dev-primary": PRIMARY_OWNER,
    "dev-coadmin": CO_ADMIN,
  };
  const fake = {
    getUser: (id: string) => byId.get(id) ?? null,
    getUserByDeviceId: (deviceId: string) => byDevice[deviceId] ?? null,
    listUsers: () => [PRIMARY_OWNER, CO_ADMIN],
  } as unknown as PlayerOneAuthService;
  setProcessPlayerOneAuthServiceForTest(fake);
}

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
    loadGatewayModelCatalog: async () => [],
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() },
  } as unknown as GatewayRequestContext;
}

function makeBrowserClient(overrides?: {
  deviceId?: string;
  scopes?: string[];
  clientInfo?: Record<string, unknown>;
  internal?: Record<string, unknown>;
}) {
  return {
    connId: "conn-web",
    connect: {
      role: "operator",
      scopes: overrides?.scopes ?? [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
      device: { id: overrides?.deviceId ?? "dev-primary" },
      client: overrides?.clientInfo ?? { id: "player-one-control-ui", mode: "webchat" },
    },
    ...(overrides?.internal ? { internal: overrides.internal } : {}),
  };
}

function primaryOwnerClient() {
  return makeBrowserClient();
}

function coAdminClient() {
  return makeBrowserClient({ deviceId: "dev-coadmin" });
}

function ownerAppClient() {
  return makeBrowserClient({ internal: { app: OWNER_APP } });
}

function nonOwnerAppClient() {
  return makeBrowserClient({ internal: { app: OUTSIDE_APP } });
}

function softwareCallerClient() {
  return makeBrowserClient({
    internal: { platformCaller: { actor: "product:fold" } as PlatformCallerConnection },
  });
}

function runtimeBackendClient() {
  return makeBrowserClient({
    clientInfo: { id: "gateway-client", mode: "backend", version: "internal", platform: "node" },
  });
}

async function callQueue(
  method: "chat.queue.enqueue" | "chat.queue.edit",
  client: unknown,
  params: Record<string, unknown>,
) {
  const respond = vi.fn();
  await chatQueueHandlers[method]({
    req: { id: `req-${method}`, type: "req", method, params },
    params,
    client: client as never,
    isWebchatConnect: () => true,
    respond,
    context: createContext(),
  });
  expect(respond.mock.calls[0]?.[0], JSON.stringify(respond.mock.calls[0])).toBe(true);
}

async function listMyChats(client: unknown): Promise<SidebarChatPage> {
  const params = {
    projectId: DEFAULT_PROJECT_ID,
    folder: null,
    allProjects: true,
    participated: true,
    excludeSessionKeyContains: [":subagent:", ":flowdown:", ":cron:", "agent:passthrough:"],
  };
  const respond = vi.fn();
  await sidebarHandlers["sidebar.chats.list"]({
    req: { id: "req-sidebar-chats-list", type: "req", method: "sidebar.chats.list", params },
    params,
    client: client as never,
    isWebchatConnect: () => true,
    respond,
    context: createContext(),
  });
  expect(respond.mock.calls[0]?.[0], JSON.stringify(respond.mock.calls[0])).toBe(true);
  return respond.mock.calls[0]?.[1] as SidebarChatPage;
}

function readStoredPayload(idempotencyKey: string): StoredSessionInputPayload {
  const row = getPlayerOneDb()
    .prepare("SELECT payload_json FROM session_input_queue WHERE idempotency_key = ?")
    .get(idempotencyKey) as { payload_json: string } | undefined;
  if (!row) {
    throw new Error(`expected queued row for ${idempotencyKey}`);
  }
  return JSON.parse(row.payload_json) as StoredSessionInputPayload;
}

function seedExistingChatRow(sessionKey: string, sessionId: string, messageCount: number, agentId = "main"): void {
  const ts = new Date().toISOString();
  getPlayerOneDb()
    .prepare(
      `INSERT OR REPLACE INTO session_index (sessionKey, sessionId, agentId, projectId, messageCount, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(sessionKey, sessionId, agentId, DEFAULT_PROJECT_ID, messageCount, ts, ts);
}

async function patchSession(sessionKey: string, patch: Partial<SessionEntry>): Promise<void> {
  const { storePath, entry } = loadSessionEntry(sessionKey);
  if (!entry) {
    throw new Error(`missing session row for ${sessionKey}`);
  }
  await SessionStore.upsert(storePath, sessionKey, { ...entry, ...patch });
}

async function waitMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function parseToolResult(result: { content: Array<{ type?: string; text?: string }> }): Record<string, unknown> {
  const text = result.content[0]?.text;
  if (typeof text !== "string") {
    throw new Error("expected text tool result");
  }
  return JSON.parse(text) as Record<string, unknown>;
}

beforeEach(async () => {
  env = createA2aTestEnvironment("owner-queued-mark-");
  env.writeAgentsConfig([{ id: "main", default: true }, { id: "scout" }]);
  invalidateAgentLocalResourcePrincipalCache();
  setSessionsDbPathForTests(path.join(env.directory, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(env.directory, "catalog.db"));
  setOrchestrationDbPathForTests(path.join(env.directory, "orchestration.db"));
  setVaultRuntimeOptionsForTests({
    dbPath: ":memory:",
    keyProvider: new StaticVaultKeyProvider({
      activeKeyId: "test-key",
      keys: { "test-key": Buffer.alloc(32, 7) },
      protection: "memory",
    }),
  });
  installAuthRoster();
  agentCommand.mockReset();
  agentCommand.mockResolvedValue({ payloads: [] });
  setFallbackGatewayContext(createContext());
  service = createGatewaySessionInputDeliveryService({
    store: createSessionInputQueueStore(getPlayerOneDb()),
    logger: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
    subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
    runFromStoredAuthority: runGatewaySubagentFromSessionInput,
  });
  setGatewayComposerQueueService(service);
  await recordExternalUserActivity({ sessionKey: EXISTING_CHAT, agentId: "main" });
  await ensureSessionInputTarget({ sessionKey: EXISTING_CHAT });
  await patchSession(EXISTING_CHAT, { messageOrigin: "operator" });
  const existingSessionId = loadSessionEntry(EXISTING_CHAT).entry?.sessionId ?? "sid-existing";
  seedExistingChatRow(EXISTING_CHAT, existingSessionId, 2);
});

afterEach(() => {
  clearGatewayComposerQueueService();
  service?.stop();
  service = undefined;
  runsTesting.resetActiveEmbeddedRuns();
  __testingPendingSteers.reset();
  resetRunTurnOriginsForTest();
  setProcessPlayerOneAuthServiceForTest(undefined);
  closeVaultRuntimeForTests();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  invalidateAgentLocalResourcePrincipalCache();
  env.dispose();
});

describe("exhaustive SessionOwnerAuthoritySource classification", () => {
  const EXPECTED_BY_SOURCE = {
    connection: {
      stampsSession: true,
      carriesOperatorAuthority: true,
      operatorSource: true,
      helperInherits: true,
      operatorsOwnMessage: true,
      recordsAgentParticipation: true,
      steeringClosure: undefined,
      hostedOwnerTurn: false,
      entryOrigin: "operator",
      ownerBySessionStamp: false,
    },
    "queued-owner": {
      stampsSession: false,
      carriesOperatorAuthority: true,
      operatorSource: true,
      helperInherits: true,
      operatorsOwnMessage: true,
      recordsAgentParticipation: true,
      steeringClosure: undefined,
      hostedOwnerTurn: false,
      entryOrigin: "operator",
      ownerBySessionStamp: false,
    },
    "owner-turn": {
      stampsSession: false,
      carriesOperatorAuthority: true,
      operatorSource: true,
      helperInherits: false,
      operatorsOwnMessage: true,
      recordsAgentParticipation: false,
      steeringClosure: "owner-turn",
      hostedOwnerTurn: true,
      entryOrigin: "operator",
      ownerBySessionStamp: false,
    },
    "session-stamp": {
      stampsSession: false,
      carriesOperatorAuthority: false,
      operatorSource: false,
      helperInherits: true,
      operatorsOwnMessage: false,
      recordsAgentParticipation: false,
      steeringClosure: undefined,
      hostedOwnerTurn: false,
      entryOrigin: "operator",
      ownerBySessionStamp: true,
    },
    delegated: {
      stampsSession: false,
      carriesOperatorAuthority: false,
      operatorSource: false,
      helperInherits: false,
      operatorsOwnMessage: false,
      recordsAgentParticipation: false,
      steeringClosure: undefined,
      hostedOwnerTurn: false,
      entryOrigin: "operator",
      ownerBySessionStamp: false,
    },
    none: {
      stampsSession: false,
      carriesOperatorAuthority: false,
      operatorSource: false,
      helperInherits: false,
      operatorsOwnMessage: false,
      recordsAgentParticipation: false,
      steeringClosure: undefined,
      hostedOwnerTurn: false,
      entryOrigin: "api",
      ownerBySessionStamp: false,
    },
  } as const satisfies Record<
    SessionOwnerAuthoritySource,
    {
      stampsSession: boolean;
      carriesOperatorAuthority: boolean;
      operatorSource: boolean;
      helperInherits: boolean;
      operatorsOwnMessage: boolean;
      recordsAgentParticipation: boolean;
      steeringClosure: "owner-turn" | undefined;
      hostedOwnerTurn: boolean;
      entryOrigin: "operator" | "api";
      ownerBySessionStamp: boolean;
    }
  >;

  const ALL_SOURCES = Object.keys(EXPECTED_BY_SOURCE) as SessionOwnerAuthoritySource[];

  it.each(ALL_SOURCES)("classifies %s consistently across every authority reader", (source) => {
    const expected = EXPECTED_BY_SOURCE[source];
    const isOwner = source !== "none";
    const externalUser: InputProvenance = { kind: "external_user", sourceChannel: "webchat" };
    const insideOrigin = { origin: "operator" as const, passedOn: false };

    expect(shouldStampSessionOwnerAuthority({ isOwner, source })).toBe(expected.stampsSession);
    expect(
      currentTurnCarriesOperatorAuthority({
        messageChannel: "webchat",
        senderIsOwner: isOwner,
        ownerAuthoritySource: source,
        primaryOperatorTurn: true,
        inputProvenanceKind: "external_user",
        telephonyTurn: false,
      }),
    ).toBe(expected.carriesOperatorAuthority);
    expect(isOperatorOwnerAuthoritySource(source)).toBe(expected.operatorSource);
    expect(
      helperInheritsOwnerAuthority({
        senderIsOwner: isOwner,
        ownerAuthoritySource: source,
        origin: insideOrigin,
      }),
    ).toBe(expected.helperInherits);
    expect(
      isOperatorsOwnMessage({
        senderIsOwner: isOwner,
        ownerAuthoritySource: source,
        inputProvenance: externalUser,
      }),
    ).toBe(expected.operatorsOwnMessage);
    expect(
      shouldRecordAgentParticipation({
        inputProvenanceKind: "external_user",
        ownerAuthoritySource: source,
      }),
    ).toBe(expected.recordsAgentParticipation);
    expect(resolveRunSteeringClosure({ ownerAuthoritySource: source })).toBe(expected.steeringClosure);
    expect(
      isHostedOwnerTurnOfRun(
        {
          sessionKey: EXISTING_CHAT,
          senderIsOwner: isOwner,
          ownerAuthoritySource: source,
          inputProvenance: externalUser,
          trigger: "user",
        },
        insideOrigin,
      ),
    ).toBe(expected.hostedOwnerTurn);
    expect(
      resolveEntryOrigin({
        provenanceKind: "external_user",
        senderIsOwner: isOwner,
        ownerAuthoritySource: source,
      }),
    ).toBe(expected.entryOrigin);
    expect(isOwner && source === "session-stamp").toBe(expected.ownerBySessionStamp);
  });

  it("keeps queued-owner runs open to operator steering while refusing teammate steers", () => {
    const sessionId = "sid-queued-owner-steer";
    const runId = "run-queued-owner-steer";
    const closure = resolveRunSteeringClosure({ ownerAuthoritySource: "queued-owner" });
    expect(closure).toBeUndefined();

    setActiveEmbeddedRun(
      sessionId,
      {
        queueMessage: async () => {},
        steerCustom: (message) => ({ role: "custom", ...message }),
        steerMessage: (message) => message,
        isStreaming: () => true,
        isCompacting: () => false,
        abort: () => {},
        closedToSteering: closure,
        ownerTurn: true,
        ownerBySessionStamp: false,
        runId,
      },
      EXISTING_CHAT,
      "main",
    );
    const release = holdRunTurnOrigin(runId, { origin: "operator", passedOn: true }, EXISTING_CHAT);

    // Check teammate steer first (before any operator steer joins) so the refusal depends on ownerBySessionStamp=false.
    const rejected: string[] = [];
    expect(
      steerIntoActiveRun(sessionId, "teammate note", {
        source: "inter_session",
        sessionKey: EXISTING_CHAT,
        inputProvenance: {
          kind: "inter_session",
          origin: "operator",
          sourceSessionKey: "agent:scout:subagent:worker",
        },
        onRejected: (reason) => rejected.push(reason),
      }),
    ).toBe(false);
    expect(rejected).toEqual(["origin_mismatch"]);

    // Operator's own message joins the queued-owner run.
    expect(
      steerIntoActiveRun(sessionId, "follow up from primary owner", {
        source: "user",
        sessionKey: EXISTING_CHAT,
        inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
      }),
    ).toBe(true);
    release();
  });

  it("resolves queuedOwnerAuthorized only on non-hosted non-external inside turns", () => {
    expect(resolveSessionOwnerAuthority({ sessionKey: EXISTING_CHAT, queuedOwnerAuthorized: true })).toEqual({
      isOwner: true,
      source: "queued-owner",
    });
    expect(
      resolveSessionOwnerAuthority({
        sessionKey: "agent:main:a2a:0123456789abcdef",
        hostedChat: true,
        queuedOwnerAuthorized: true,
      }),
    ).toEqual({ isOwner: false, source: "none" });
    expect(
      resolveSessionOwnerAuthority({
        sessionKey: EXISTING_CHAT,
        queuedOwnerAuthorized: true,
        senderIsExternalUser: true,
      }),
    ).toEqual({ isOwner: false, source: "none" });
    expect(
      resolveSessionOwnerAuthority({
        sessionKey: EXISTING_CHAT,
        queuedOwnerAuthorized: true,
        ownerAuthorityWithheld: true,
      }),
    ).toEqual({ isOwner: false, source: "none" });
    expect(
      resolveSessionOwnerAuthority({
        sessionKey: EXISTING_CHAT,
        queuedOwnerAuthorized: true,
        senderOrigin: "trusted",
      }),
    ).toEqual({ isOwner: false, source: "none" });
    expect(
      resolveSessionOwnerAuthority({
        sessionKey: EXISTING_CHAT,
        queuedOwnerAuthorized: true,
        connection: { fromApp: true },
      }),
    ).toEqual({ isOwner: false, source: "none" });
    expect(
      resolveSessionOwnerAuthority({
        sessionKey: EXISTING_CHAT,
        queuedOwnerAuthorized: true,
        connection: { fromSoftware: true },
      }),
    ).toEqual({ isOwner: false, source: "none" });
  });
});

describe("primary owner queued turn mark, participation recording, and mark readers", () => {
  it("records participation at turn take (keeping empty-chat sidebar visibility), marks the turn, leaves no sticky stamp, and satisfies all three mark readers", async () => {
    const oldTimeMs = Date.now() - 60_000;
    await recordOperatorParticipation({
      sessionKey: EXISTING_CHAT,
      agentId: "main",
      client: primaryOwnerClient() as never,
      activityAtMs: oldTimeMs,
    });
    const beforeLastAt = getPrimaryOperatorLastAt(EXISTING_CHAT);
    expect(beforeLastAt).toBe(new Date(oldTimeMs).toISOString());

    const asked = await askOperator({
      question: "Proceed with release?",
      source: { kind: "agent", agentId: "main", sessionKey: EXISTING_CHAT },
      hold: true,
    });
    const storedQuestion = getOperatorRequest(asked.requestId)!;
    expect(storedQuestion.heldUntil).toBeTruthy();
    const createdAt = storedQuestion.createdAt;
    await waitMs(15);

    // Enqueueing into an existing chat keeps the prior participation timestamp until a turn takes the message.
    await callQueue("chat.queue.enqueue", primaryOwnerClient(), {
      sessionKey: EXISTING_CHAT,
      idempotencyKey: "owner-msg-1",
      kind: "message",
      text: "Yes, proceed",
    });
    expect(readStoredPayload("owner-msg-1").primaryOperatorQueued).toBe(true);
    expect(getPrimaryOperatorLastAt(EXISTING_CHAT)).toBe(beforeLastAt);

    // Empty chat enqueue creates the session and catalogue row via chat.queue.enqueue itself and records initial
    // participation so a waiting new chat appears in the sidebar.
    await callQueue("chat.queue.enqueue", primaryOwnerClient(), {
      sessionKey: EMPTY_CHAT,
      idempotencyKey: "empty-chat-msg-1",
      kind: "message",
      text: "Start a new chat",
    });
    expect(getPrimaryOperatorLastAt(EMPTY_CHAT)).not.toBeNull();

    // Drain the queued message into a turn.
    service?.start();
    await service?.drainNow();
    await service?.waitForIdle();

    const callForExisting = agentCommand.mock.calls.find(
      (call) => (call[0] as AgentCommandOpts | undefined)?.sessionKey === EXISTING_CHAT,
    );
    expect(callForExisting).toBeDefined();
    const run = callForExisting![0] as AgentCommandOpts;
    expect(run).toMatchObject({
      senderIsOwner: true,
      ownerAuthoritySource: "queued-owner",
      primaryOperatorTurn: true,
    });

    // No sticky session stamp was written on the unstamped chat.
    expect(loadSessionEntry(EXISTING_CHAT).entry?.ownerAuthority).toBeUndefined();

    // Participation was updated when the turn took the message.
    const afterLastAt = getPrimaryOperatorLastAt(EXISTING_CHAT);
    expect(afterLastAt).not.toBeNull();
    expect(afterLastAt! >= createdAt).toBe(true);

    const ownerContext = {
      messageChannel: "webchat",
      senderIsOwner: run.senderIsOwner,
      ownerAuthoritySource: run.ownerAuthoritySource,
      primaryOperatorTurn: run.primaryOperatorTurn,
      inputProvenanceKind: run.inputProvenance?.kind,
      telephonyTurn: false,
    };

    // Reader 1: questions answered_here settles the held question.
    const settled = await answerOwnQuestionHere({
      requestId: asked.requestId,
      sessionKey: EXISTING_CHAT,
      answer: "Yes, proceed",
      ownerContext,
    });
    expect(settled).toEqual({ ok: true, answer: "Yes, proceed" });

    // Reader 2: oc_vault delete recognizes the queued primary-owner turn as operator authority.
    const vaultService = await getVaultService();
    const vaultItem = await vaultService.createItem(OPERATOR_VAULT_CTX, {
      metadata: { kind: "api-key", title: "Release key", tags: [], aliases: [] },
      material: Buffer.from("vault-test-material"),
    });
    const vaultRef = { source: "vault", provider: "player-one", id: vaultItem.id };
    const queuedVaultRes = parseToolResult(
      await deleteVaultItem(
        { ref: vaultRef },
        {
          agentId: "main",
          sessionKey: EXISTING_CHAT,
          projectId: DEFAULT_PROJECT_ID,
          config: { agents: { list: [{ id: "main", default: true }] } },
          runId: "run-queued-vault-1",
          sessionId: "sid-queued-vault-1",
          sandboxed: false,
          operatorDeviceTurn: {
            sessionKey: EXISTING_CHAT,
            agentId: "main",
            origin: { origin: "operator", passedOn: false },
          },
          ...ownerContext,
        },
      ),
    );
    expect(queuedVaultRes).toMatchObject({
      ok: false,
      error: "confirm_required",
      message: expect.stringContaining("as the operator's own request in this chat"),
    });

    const sessionStampVaultRes = parseToolResult(
      await deleteVaultItem(
        { ref: vaultRef },
        {
          agentId: "main",
          sessionKey: EXISTING_CHAT,
          projectId: DEFAULT_PROJECT_ID,
          config: { agents: { list: [{ id: "main", default: true }] } },
          runId: "run-stamp-vault-1",
          sessionId: "sid-stamp-vault-1",
          sandboxed: false,
          operatorDeviceTurn: {
            sessionKey: EXISTING_CHAT,
            agentId: "main",
            origin: { origin: "operator", passedOn: false },
          },
          ...ownerContext,
          ownerAuthoritySource: "session-stamp",
        },
      ),
    );
    expect(sessionStampVaultRes).toMatchObject({ ok: false, error: "access_denied" });

    // Reader 3: harness_computer_consent revoke accepts queued-owner and still refuses session-stamp.
    const consentFile = path.join(env.directory, "ordinary-harness-computer-consent.json");
    grantOrdinaryHarnessComputerConsent({
      agentId: "scout",
      nodeId: "node-1",
      machine: "runner-host",
      approvedBy: "operator",
      filePath: consentFile,
    });
    const endSessions = vi.fn(async () => 0);
    const consentOps = {
      filePath: consentFile,
      readMachine: () => ({ name: "runner-host", kind: "sidekick" as const, nodeId: "node-1", setup: [], notes: "" }),
      endSessions,
    };

    const stampTool = createHarnessComputerConsentTool({
      agentId: "main",
      sessionKey: EXISTING_CHAT,
      sessionId: "sid-consent-1",
      runId: "run-consent-stamp",
      sandboxed: false,
      operatorDeviceTurn: {
        sessionKey: EXISTING_CHAT,
        agentId: "main",
        origin: { origin: "operator", passedOn: false },
      },
      ...ownerContext,
      ownerAuthoritySource: "session-stamp",
      opsDeps: consentOps,
    });
    expect(
      parseToolResult(await stampTool.execute("c1", { action: "revoke", agentId: "scout", nodeId: "node-1" })),
    ).toMatchObject({
      status: "error",
      error: "operator_only",
    });
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "scout", nodeId: "node-1", filePath: consentFile })).toBe(true);

    const queuedTool = createHarnessComputerConsentTool({
      agentId: "main",
      sessionKey: EXISTING_CHAT,
      sessionId: "sid-consent-2",
      runId: "run-consent-queued",
      sandboxed: false,
      operatorDeviceTurn: {
        sessionKey: EXISTING_CHAT,
        agentId: "main",
        origin: { origin: "operator", passedOn: false },
      },
      ...ownerContext,
      opsDeps: consentOps,
    });
    expect(
      parseToolResult(await queuedTool.execute("c2", { action: "revoke", agentId: "scout", nodeId: "node-1" })),
    ).toMatchObject({
      status: "ok",
    });
    expect(hasOrdinaryHarnessComputerConsent({ agentId: "scout", nodeId: "node-1", filePath: consentFile })).toBe(
      false,
    );
  });

  const ONE_DIFF_REFUSALS: Array<{
    name: string;
    enqueuer: () => unknown;
    editor?: () => unknown;
  }> = [
    { name: "co-admin", enqueuer: coAdminClient },
    { name: "owner app", enqueuer: ownerAppClient },
    { name: "non-owner app", enqueuer: nonOwnerAppClient },
    { name: "software caller", enqueuer: softwareCallerClient },
    { name: "runtime backend client", enqueuer: runtimeBackendClient },
    { name: "edited by co-admin", enqueuer: primaryOwnerClient, editor: coAdminClient },
    { name: "edited by owner app", enqueuer: primaryOwnerClient, editor: ownerAppClient },
  ];

  it.each(ONE_DIFF_REFUSALS)(
    "withholds primaryOperatorQueued and refuses held-question settlement for: $name",
    async ({ enqueuer, editor }) => {
      const oldTimeMs = Date.now() - 60_000;
      await recordOperatorParticipation({
        sessionKey: EXISTING_CHAT,
        agentId: "main",
        client: primaryOwnerClient() as never,
        activityAtMs: oldTimeMs,
      });
      const beforeLastAt = getPrimaryOperatorLastAt(EXISTING_CHAT);

      const asked = await askOperator({
        question: "Approve deployment?",
        source: { kind: "agent", agentId: "main", sessionKey: EXISTING_CHAT },
        hold: true,
      });
      expect(getOperatorRequest(asked.requestId)?.heldUntil).toBeTruthy();
      await waitMs(15);

      await callQueue("chat.queue.enqueue", enqueuer(), {
        sessionKey: EXISTING_CHAT,
        idempotencyKey: "refused-msg-1",
        kind: "message",
        text: "Approved",
      });
      if (editor) {
        await callQueue("chat.queue.edit", editor(), {
          sessionKey: EXISTING_CHAT,
          idempotencyKey: "refused-msg-1",
          text: "Approved after edit",
        });
      }

      expect(readStoredPayload("refused-msg-1").primaryOperatorQueued).toBeUndefined();

      service?.start();
      await service?.drainNow();
      await service?.waitForIdle();

      expect(agentCommand).toHaveBeenCalledTimes(1);
      const run = agentCommand.mock.calls[0][0] as AgentCommandOpts;
      expect(run.primaryOperatorTurn).not.toBe(true);
      expect(run.ownerAuthoritySource).not.toBe("queued-owner");
      expect(getPrimaryOperatorLastAt(EXISTING_CHAT)).toBe(beforeLastAt);

      const attempt = await answerOwnQuestionHere({
        requestId: asked.requestId,
        sessionKey: EXISTING_CHAT,
        answer: "Approved",
        ownerContext: {
          messageChannel: "webchat",
          senderIsOwner: run.senderIsOwner,
          ownerAuthoritySource: run.ownerAuthoritySource,
          primaryOperatorTurn: run.primaryOperatorTurn,
          inputProvenanceKind: run.inputProvenance?.kind,
          telephonyTurn: false,
        },
      });
      expect(attempt).toMatchObject({ ok: false, error: "owner_only" });
    },
  );

  it("keeps primaryOperatorQueued when the primary owner edits their own queued message", async () => {
    await callQueue("chat.queue.enqueue", primaryOwnerClient(), {
      sessionKey: EXISTING_CHAT,
      idempotencyKey: "self-edit-1",
      kind: "message",
      text: "Draft answer",
    });
    await callQueue("chat.queue.edit", primaryOwnerClient(), {
      sessionKey: EXISTING_CHAT,
      idempotencyKey: "self-edit-1",
      text: "Final answer",
    });
    expect(readStoredPayload("self-edit-1").primaryOperatorQueued).toBe(true);

    service?.start();
    await service?.drainNow();
    await service?.waitForIdle();

    expect(agentCommand).toHaveBeenCalledTimes(1);
    const run = agentCommand.mock.calls[0][0] as AgentCommandOpts;
    expect(run).toMatchObject({
      senderIsOwner: true,
      ownerAuthoritySource: "queued-owner",
      primaryOperatorTurn: true,
    });
  });

  it("does not stamp primaryOperatorQueued when the primary owner edits a co-admin row carrying preserved content", async () => {
    // 1. Co-admin row with inline composerAttachments.
    await callQueue("chat.queue.enqueue", coAdminClient(), {
      sessionKey: EXISTING_CHAT,
      idempotencyKey: "coadmin-inline-att",
      kind: "message",
      text: "See image",
      attachments: [{ type: "image", mimeType: "image/png", fileName: "shot.png", content: "iVBORw0KGgo=" }],
    });
    await callQueue("chat.queue.edit", primaryOwnerClient(), {
      sessionKey: EXISTING_CHAT,
      idempotencyKey: "coadmin-inline-att",
      text: "Updated caption",
    });
    expect(readStoredPayload("coadmin-inline-att").primaryOperatorQueued).toBeUndefined();

    // 2. Co-admin row with extraSystemPrompt.
    await callQueue("chat.queue.enqueue", coAdminClient(), {
      sessionKey: EXISTING_CHAT,
      idempotencyKey: "coadmin-extra-prompt",
      kind: "message",
      text: "Check status",
      extraSystemPrompt: "Use concise format.",
    });
    await callQueue("chat.queue.edit", primaryOwnerClient(), {
      sessionKey: EXISTING_CHAT,
      idempotencyKey: "coadmin-extra-prompt",
      text: "Check build status",
    });
    expect(readStoredPayload("coadmin-extra-prompt").primaryOperatorQueued).toBeUndefined();

    // 3. Co-admin row with workspace voice note attachment.
    const voiceAttachment = {
      workspaceId: "ws-1",
      path: "notes/voice.webm",
      fileName: "voice.webm",
      mimeType: "audio/webm",
      size: 128,
      origin: "voice-recorder" as const,
    };
    service!.enqueueComposerMessage({
      delivery: {
        sessionKey: EXISTING_CHAT,
        idempotencyKey: "coadmin-voice-att",
        input: { kind: "user", text: "Voice note", attachments: [voiceAttachment] },
        steerMode: "defer",
      },
      steerMode: "defer",
      steerProvenance: OPERATOR_STEER_PROVENANCE,
      operatorConnection: true,
      composerAuthor: { ownerAuthority: true },
    });
    await callQueue("chat.queue.edit", primaryOwnerClient(), {
      sessionKey: EXISTING_CHAT,
      idempotencyKey: "coadmin-voice-att",
      text: "Edited voice caption",
    });
    expect(readStoredPayload("coadmin-voice-att").primaryOperatorQueued).toBeUndefined();

    // 4. Primary owner editing their own row carrying inline attachment, extraSystemPrompt, or voice note keeps the mark.
    await callQueue("chat.queue.enqueue", primaryOwnerClient(), {
      sessionKey: EXISTING_CHAT,
      idempotencyKey: "owner-own-rich",
      kind: "message",
      text: "My image",
      attachments: [{ type: "image", mimeType: "image/png", fileName: "mine.png", content: "iVBORw0KGgo=" }],
      extraSystemPrompt: "Keep brief.",
    });
    await callQueue("chat.queue.edit", primaryOwnerClient(), {
      sessionKey: EXISTING_CHAT,
      idempotencyKey: "owner-own-rich",
      text: "My updated image caption",
    });
    expect(readStoredPayload("owner-own-rich").primaryOperatorQueued).toBe(true);

    service!.enqueueComposerMessage({
      delivery: {
        sessionKey: EXISTING_CHAT,
        idempotencyKey: "owner-own-voice",
        input: { kind: "user", text: "My voice note", attachments: [voiceAttachment] },
        steerMode: "defer",
      },
      steerMode: "defer",
      steerProvenance: OPERATOR_STEER_PROVENANCE,
      operatorConnection: true,
      primaryOperatorQueued: true,
      composerAuthor: { ownerAuthority: true },
    });
    const ownVoiceEdited = service!.editComposerItem({
      sessionKey: EXISTING_CHAT,
      idempotencyKey: "owner-own-voice",
      text: "My edited voice caption",
      steerProvenance: OPERATOR_STEER_PROVENANCE,
      operatorConnection: true,
      primaryOperatorQueued: true,
      editor: { ownerAuthority: true },
    });
    expect(ownVoiceEdited.ok).toBe(true);
    expect(readStoredPayload("owner-own-voice").primaryOperatorQueued).toBe(true);

    // 5. Co-admin plain-text row with no preserved content replaced completely by primary owner carries the mark.
    await callQueue("chat.queue.enqueue", coAdminClient(), {
      sessionKey: EXISTING_CHAT,
      idempotencyKey: "coadmin-plain",
      kind: "message",
      text: "Draft text",
    });
    await callQueue("chat.queue.edit", primaryOwnerClient(), {
      sessionKey: EXISTING_CHAT,
      idempotencyKey: "coadmin-plain",
      text: "Primary owner text",
    });
    expect(readStoredPayload("coadmin-plain").primaryOperatorQueued).toBe(true);
  });

  it("never writes primaryOperatorQueued or records steer-drain participation on hosted-shape session keys", async () => {
    // 1. Inactive/ended hosted-shape key (isA2aHostedChat === false, isA2aHostedSessionKeyShape === true).
    expect(isA2aHostedChat(HOSTED_INACTIVE_CHAT)).toBe(false);
    await callQueue("chat.queue.enqueue", primaryOwnerClient(), {
      sessionKey: HOSTED_INACTIVE_CHAT,
      idempotencyKey: "hosted-inactive-1",
      kind: "message",
      text: "Message in ended hosted chat",
    });
    expect(readStoredPayload("hosted-inactive-1").primaryOperatorQueued).toBeUndefined();
    await callQueue("chat.queue.edit", primaryOwnerClient(), {
      sessionKey: HOSTED_INACTIVE_CHAT,
      idempotencyKey: "hosted-inactive-1",
      text: "Edited in ended hosted chat",
    });
    expect(readStoredPayload("hosted-inactive-1").primaryOperatorQueued).toBeUndefined();

    // 2. Active hosted chat (isA2aHostedChat === true).
    const self = await ensureSelfA2aPeer();
    if (!self.ok) {
      throw new Error("expected self peer");
    }
    const peer = await upsertA2aPeer({ publicKey: createA2aTestKeys().publicKey, label: "acme" });
    const publication = await upsertA2aPublishedAgent({ hostPeerId: self.peer.peerId, hostAgentId: "main" });
    const grant = await createA2aGrant({
      direction: "export",
      granteePeerId: peer.peerId,
      publicationId: publication.publicationId,
      state: "active",
    });
    await openA2aContext({
      grantId: grant.grantId,
      role: "server",
      peerContextId: "peer-context-hosted-mark-1",
      localSessionKey: HOSTED_ACTIVE_CHAT,
      localAgentId: "main",
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    });
    expect(isA2aHostedChat(HOSTED_ACTIVE_CHAT)).toBe(true);
    await callQueue("chat.queue.enqueue", primaryOwnerClient(), {
      sessionKey: HOSTED_ACTIVE_CHAT,
      idempotencyKey: "hosted-active-1",
      kind: "message",
      text: "Message in active hosted chat",
    });
    expect(readStoredPayload("hosted-active-1").primaryOperatorQueued).toBeUndefined();
    await callQueue("chat.queue.edit", primaryOwnerClient(), {
      sessionKey: HOSTED_ACTIVE_CHAT,
      idempotencyKey: "hosted-active-1",
      text: "Edited in active hosted chat",
    });
    expect(readStoredPayload("hosted-active-1").primaryOperatorQueued).toBeUndefined();

    // Remove the enqueue/edit test rows so step 3 drains only hosted-steer-row-1.
    await service!.removeComposerItem({
      sessionKey: HOSTED_INACTIVE_CHAT,
      idempotencyKey: "hosted-inactive-1",
      editor: { ownerAuthority: true },
    });
    await service!.removeComposerItem({
      sessionKey: HOSTED_ACTIVE_CHAT,
      idempotencyKey: "hosted-active-1",
      editor: { ownerAuthority: true },
    });

    // 3. Steer drain on a hosted-shape session key does not record operator participation.
    const oldTimeMs = Date.now() - 60_000;
    await recordOperatorParticipation({
      sessionKey: HOSTED_INACTIVE_CHAT,
      agentId: "main",
      client: primaryOwnerClient() as never,
      activityAtMs: oldTimeMs,
    });
    const beforeLastAt = getPrimaryOperatorLastAt(HOSTED_INACTIVE_CHAT);
    await waitMs(15);

    const hostedSessionId = loadSessionEntry(HOSTED_INACTIVE_CHAT).entry!.sessionId;
    const refs: unknown[] = [];
    setActiveEmbeddedRun(
      hostedSessionId,
      {
        queueMessage: async () => {},
        steerCustom: (message) => {
          const ref = { role: "custom", ...message };
          refs.push(ref);
          return ref;
        },
        steerMessage: (message) => {
          refs.push(message);
          return message;
        },
        isStreaming: () => true,
        isCompacting: () => false,
        abort: () => {},
        ownerTurn: true,
        runId: "run-hosted-inactive-live",
      },
      HOSTED_INACTIVE_CHAT,
      "main",
    );
    const release = holdRunTurnOrigin(
      "run-hosted-inactive-live",
      { origin: "operator", passedOn: false },
      HOSTED_INACTIVE_CHAT,
    );
    service!.enqueueComposerMessage({
      delivery: {
        sessionKey: HOSTED_INACTIVE_CHAT,
        idempotencyKey: "hosted-steer-row-1",
        input: { kind: "user", text: "Steered on hosted-shape key" },
        steerMode: "interrupt",
      },
      steerMode: "interrupt",
      steerProvenance: OPERATOR_STEER_PROVENANCE,
      operatorConnection: true,
      primaryOperatorQueued: true,
      composerAuthor: { ownerAuthority: true },
    });

    service?.start();
    void service?.drainNow();
    await vi.waitFor(() => expect(refs).toHaveLength(1), { timeout: 10_000 });
    expect(notifyMidTurnSteerDrained(refs[0])).toBe(true);
    await service?.waitForIdle();
    await waitMs(30);

    expect(getPrimaryOperatorLastAt(HOSTED_INACTIVE_CHAT)).toBe(beforeLastAt);
    release();
  });
});

describe("joined-turn participation recording on steer drain", () => {
  function startRunningEmbeddedTurn(
    runId: string,
    opts?: {
      sessionKey?: string;
      agentId?: string;
      ownerBySessionStamp?: boolean;
      passedOn?: boolean;
    },
  ) {
    const sessionKey = opts?.sessionKey ?? EXISTING_CHAT;
    const agentId = opts?.agentId ?? "main";
    const entry = loadSessionEntry(sessionKey).entry;
    if (!entry?.sessionId) {
      throw new Error(`missing session row for ${sessionKey}`);
    }
    const refs: unknown[] = [];
    setActiveEmbeddedRun(
      entry.sessionId,
      {
        queueMessage: async () => {},
        steerCustom: (message) => {
          const ref = { role: "custom", ...message };
          refs.push(ref);
          return ref;
        },
        steerMessage: (message) => {
          refs.push(message);
          return message;
        },
        isStreaming: () => true,
        isCompacting: () => false,
        abort: () => {},
        ownerTurn: true,
        ...(opts?.ownerBySessionStamp !== undefined ? { ownerBySessionStamp: opts.ownerBySessionStamp } : {}),
        runId,
      },
      sessionKey,
      agentId,
    );
    return {
      refs,
      release: holdRunTurnOrigin(runId, { origin: "operator", passedOn: opts?.passedOn ?? false }, sessionKey),
    };
  }

  it("records primary-owner participation on drain so his own running turn can settle a held question", async () => {
    const oldTimeMs = Date.now() - 60_000;
    await recordOperatorParticipation({
      sessionKey: EXISTING_CHAT,
      agentId: "main",
      client: primaryOwnerClient() as never,
      activityAtMs: oldTimeMs,
    });
    const asked = await askOperator({
      question: "Ship patch now?",
      source: { kind: "agent", agentId: "main", sessionKey: EXISTING_CHAT },
      hold: true,
    });
    const storedQuestion = getOperatorRequest(asked.requestId)!;
    expect(storedQuestion.heldUntil).toBeTruthy();
    const createdAt = storedQuestion.createdAt;
    await waitMs(15);

    const active = startRunningEmbeddedTurn("run-own-live");
    await callQueue("chat.queue.enqueue", primaryOwnerClient(), {
      sessionKey: EXISTING_CHAT,
      idempotencyKey: "join-own-1",
      kind: "message",
      text: "Yes, ship it",
    });

    service?.start();
    void service?.drainNow();
    await vi.waitFor(() => expect(active.refs).toHaveLength(1), { timeout: 10_000 });
    expect(notifyMidTurnSteerDrained(active.refs[0])).toBe(true);
    await service?.waitForIdle();

    await vi.waitFor(
      () => {
        const lastAt = getPrimaryOperatorLastAt(EXISTING_CHAT);
        expect(lastAt).not.toBeNull();
        expect(lastAt! >= createdAt).toBe(true);
      },
      { timeout: 10_000 },
    );
    expect(agentCommand).not.toHaveBeenCalled();

    // Joining his own running turn lets answered_here succeed.
    const ownTurnResult = await answerOwnQuestionHere({
      requestId: asked.requestId,
      sessionKey: EXISTING_CHAT,
      answer: "Yes, ship it",
      ownerContext: {
        messageChannel: "webchat",
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        primaryOperatorTurn: true,
        inputProvenanceKind: "external_user",
        telephonyTurn: false,
      },
    });
    expect(ownTurnResult).toEqual({ ok: true, answer: "Yes, ship it" });
    active.release();
  });

  it("records participation when joining a turn that is not his without giving that turn primaryOperatorTurn", async () => {
    const oldTimeMs = Date.now() - 60_000;
    await recordOperatorParticipation({
      sessionKey: EXISTING_CHAT,
      agentId: "main",
      client: primaryOwnerClient() as never,
      activityAtMs: oldTimeMs,
    });
    const asked = await askOperator({
      question: "Confirm action?",
      source: { kind: "agent", agentId: "main", sessionKey: EXISTING_CHAT },
      hold: true,
    });
    const storedQuestion = getOperatorRequest(asked.requestId)!;
    expect(storedQuestion.heldUntil).toBeTruthy();
    const createdAt = storedQuestion.createdAt;
    await waitMs(15);

    const active = startRunningEmbeddedTurn("run-other-live");
    const nonOwnerTurnContext = {
      messageChannel: "webchat",
      senderIsOwner: true,
      ownerAuthoritySource: "session-stamp" as const,
      primaryOperatorTurn: false,
      inputProvenanceKind: "inter_session",
      telephonyTurn: false,
    };

    await callQueue("chat.queue.enqueue", primaryOwnerClient(), {
      sessionKey: EXISTING_CHAT,
      idempotencyKey: "join-other-1",
      kind: "message",
      text: "Confirmed",
    });

    service?.start();
    void service?.drainNow();
    await vi.waitFor(() => expect(active.refs).toHaveLength(1), { timeout: 10_000 });
    expect(notifyMidTurnSteerDrained(active.refs[0])).toBe(true);
    await service?.waitForIdle();

    await vi.waitFor(
      () => {
        const lastAt = getPrimaryOperatorLastAt(EXISTING_CHAT);
        expect(lastAt).not.toBeNull();
        expect(lastAt! >= createdAt).toBe(true);
      },
      { timeout: 10_000 },
    );

    // Participation was recorded, while the running turn itself still refuses primary-owner-only actions.
    expect(
      await answerOwnQuestionHere({
        requestId: asked.requestId,
        sessionKey: EXISTING_CHAT,
        answer: "Confirmed",
        ownerContext: nonOwnerTurnContext,
      }),
    ).toMatchObject({ ok: false, error: "owner_only" });
    active.release();
  });

  it("does not update primary-owner participation when a co-admin's queued message drains into a running turn", async () => {
    const oldTimeMs = Date.now() - 60_000;
    await recordOperatorParticipation({
      sessionKey: EXISTING_CHAT,
      agentId: "main",
      client: primaryOwnerClient() as never,
      activityAtMs: oldTimeMs,
    });
    const beforeLastAt = getPrimaryOperatorLastAt(EXISTING_CHAT);
    await waitMs(15);

    const active = startRunningEmbeddedTurn("run-coadmin-join");
    await callQueue("chat.queue.enqueue", coAdminClient(), {
      sessionKey: EXISTING_CHAT,
      idempotencyKey: "join-coadmin-1",
      kind: "message",
      text: "Co-admin note",
    });

    service?.start();
    void service?.drainNow();
    await vi.waitFor(() => expect(active.refs).toHaveLength(1), { timeout: 10_000 });
    expect(notifyMidTurnSteerDrained(active.refs[0])).toBe(true);
    await service?.waitForIdle();
    await waitMs(30);

    expect(getPrimaryOperatorLastAt(EXISTING_CHAT)).toBe(beforeLastAt);
    active.release();
  });

  it("lists a helper chat in My chats after an owner message joins its running turn, while a teammate join changes nothing", async () => {
    const queueService = service;
    if (!queueService) {
      throw new Error("expected session input service");
    }

    sessionIndexSetLineage(HELPER_CHAT, { leadKey: EXISTING_CHAT, rootKey: EXISTING_CHAT, depth: 1 });
    const helperTarget = await ensureSessionInputTarget({ sessionKey: HELPER_CHAT });
    await patchSession(HELPER_CHAT, { messageOrigin: "operator" });
    seedExistingChatRow(HELPER_CHAT, helperTarget.sessionId, 2, "scout");
    sessionIndexSetLineage(HELPER_CHAT, { leadKey: EXISTING_CHAT, rootKey: EXISTING_CHAT, depth: 1 });

    // Owner has never written in the helper chat, so My chats omits it.
    expect(getPrimaryOperatorLastAt(HELPER_CHAT)).toBeNull();
    expect((await listMyChats(primaryOwnerClient())).sessions.map((row) => row.sessionKey)).not.toContain(HELPER_CHAT);

    const active = startRunningEmbeddedTurn("run-helper-live", {
      sessionKey: HELPER_CHAT,
      agentId: "scout",
      ownerBySessionStamp: true,
      passedOn: true,
    });
    try {
      // A teammate's message joins the running turn and changes nothing in participation or My chats.
      await queueService.deliver({
        sessionKey: HELPER_CHAT,
        idempotencyKey: "teammate-helper-join-1",
        input: {
          kind: "user",
          text: "Teammate update for helper",
          inputProvenance: {
            kind: "inter_session",
            origin: "operator",
            sourceSessionKey: EXISTING_CHAT,
            sourceTool: "teammate",
          },
        },
        steerMode: "interrupt",
      });

      queueService.start();
      void queueService.drainNow();
      await vi.waitFor(() => expect(active.refs).toHaveLength(1), { timeout: 10_000 });
      expect(notifyMidTurnSteerDrained(active.refs[0])).toBe(true);
      await queueService.waitForIdle();
      await waitMs(30);

      expect(agentCommand).not.toHaveBeenCalled();
      expect(getPrimaryOperatorLastAt(HELPER_CHAT)).toBeNull();
      expect((await listMyChats(primaryOwnerClient())).sessions.map((row) => row.sessionKey)).not.toContain(
        HELPER_CHAT,
      );

      // The primary owner's message joins the running turn; My chats lists the helper chat once drained.
      await waitMs(15);
      const beforeOwnerJoinIso = new Date().toISOString();
      await callQueue("chat.queue.enqueue", primaryOwnerClient(), {
        sessionKey: HELPER_CHAT,
        idempotencyKey: "owner-helper-join-1",
        kind: "message",
        text: "Owner follow-up in helper chat",
      });

      void queueService.drainNow();
      await vi.waitFor(() => expect(active.refs).toHaveLength(2), { timeout: 10_000 });
      expect(getPrimaryOperatorLastAt(HELPER_CHAT)).toBeNull();
      expect((await listMyChats(primaryOwnerClient())).sessions.map((row) => row.sessionKey)).not.toContain(
        HELPER_CHAT,
      );

      expect(notifyMidTurnSteerDrained(active.refs[1])).toBe(true);
      await queueService.waitForIdle();
      expect(agentCommand).not.toHaveBeenCalled();

      await vi.waitFor(
        async () => {
          const page = await listMyChats(primaryOwnerClient());
          const helperRow = page.sessions.find((row) => row.sessionKey === HELPER_CHAT);
          expect(helperRow).toBeDefined();
          expect(helperRow?.chatKind).toBe("helper");
          expect(helperRow?.agentId).toBe("scout");
          expect(typeof helperRow?.lastOperatorAt).toBe("string");
          expect((helperRow?.lastOperatorAt ?? "") >= beforeOwnerJoinIso).toBe(true);
          expect(getPrimaryOperatorLastAt(HELPER_CHAT)).toBe(helperRow?.lastOperatorAt ?? null);
        },
        { timeout: 10_000 },
      );
    } finally {
      active.release();
    }
  });

  it("moves an ordinary chat's My chats time to the new joined owner message and puts it first, while a teammate join changes nothing", async () => {
    const queueService = service;
    if (!queueService) {
      throw new Error("expected session input service");
    }

    await recordExternalUserActivity({ sessionKey: OTHER_ORDINARY_CHAT, agentId: "main" });
    const otherTarget = await ensureSessionInputTarget({ sessionKey: OTHER_ORDINARY_CHAT });
    await patchSession(OTHER_ORDINARY_CHAT, { messageOrigin: "operator" });
    seedExistingChatRow(OTHER_ORDINARY_CHAT, otherTarget.sessionId, 2, "main");

    const earlierTimeMs = Date.now() - 120_000;
    const newerTimeMs = Date.now() - 60_000;
    const earlierIso = new Date(earlierTimeMs).toISOString();
    const newerIso = new Date(newerTimeMs).toISOString();

    await recordOperatorParticipation({
      sessionKey: EXISTING_CHAT,
      agentId: "main",
      client: primaryOwnerClient() as never,
      activityAtMs: earlierTimeMs,
    });
    await recordOperatorParticipation({
      sessionKey: OTHER_ORDINARY_CHAT,
      agentId: "main",
      client: primaryOwnerClient() as never,
      activityAtMs: newerTimeMs,
    });

    const initialPage = await listMyChats(primaryOwnerClient());
    expect(initialPage.sessions.map((row) => row.sessionKey)).toEqual([OTHER_ORDINARY_CHAT, EXISTING_CHAT]);
    expect(initialPage.sessions[0].lastOperatorAt).toBe(newerIso);
    expect(initialPage.sessions[1].lastOperatorAt).toBe(earlierIso);

    const active = startRunningEmbeddedTurn("run-ordinary-join-order", {
      sessionKey: EXISTING_CHAT,
      agentId: "main",
      ownerBySessionStamp: true,
      passedOn: true,
    });
    try {
      // A teammate's message joins the running turn and leaves the chat's time and order unchanged.
      await queueService.deliver({
        sessionKey: EXISTING_CHAT,
        idempotencyKey: "teammate-ordinary-join-1",
        input: {
          kind: "user",
          text: "Teammate update for ordinary chat",
          inputProvenance: {
            kind: "inter_session",
            origin: "operator",
            sourceSessionKey: HELPER_CHAT,
            sourceTool: "teammate",
          },
        },
        steerMode: "interrupt",
      });

      queueService.start();
      void queueService.drainNow();
      await vi.waitFor(() => expect(active.refs).toHaveLength(1), { timeout: 10_000 });
      expect(notifyMidTurnSteerDrained(active.refs[0])).toBe(true);
      await queueService.waitForIdle();
      await waitMs(30);

      expect(agentCommand).not.toHaveBeenCalled();
      expect(getPrimaryOperatorLastAt(EXISTING_CHAT)).toBe(earlierIso);
      const afterTeammatePage = await listMyChats(primaryOwnerClient());
      expect(afterTeammatePage.sessions.map((row) => row.sessionKey)).toEqual([OTHER_ORDINARY_CHAT, EXISTING_CHAT]);
      expect(afterTeammatePage.sessions[0].lastOperatorAt).toBe(newerIso);
      expect(afterTeammatePage.sessions[1].lastOperatorAt).toBe(earlierIso);

      // The primary owner's message joins the running turn; once drained, its time moves and it comes first.
      await waitMs(15);
      const beforeOwnerJoinIso = new Date().toISOString();
      await callQueue("chat.queue.enqueue", primaryOwnerClient(), {
        sessionKey: EXISTING_CHAT,
        idempotencyKey: "owner-ordinary-join-order-1",
        kind: "message",
        text: "Owner follow-up in ordinary chat",
      });

      void queueService.drainNow();
      await vi.waitFor(() => expect(active.refs).toHaveLength(2), { timeout: 10_000 });
      expect(getPrimaryOperatorLastAt(EXISTING_CHAT)).toBe(earlierIso);
      expect((await listMyChats(primaryOwnerClient())).sessions.map((row) => row.sessionKey)).toEqual([
        OTHER_ORDINARY_CHAT,
        EXISTING_CHAT,
      ]);

      expect(notifyMidTurnSteerDrained(active.refs[1])).toBe(true);
      await queueService.waitForIdle();
      expect(agentCommand).not.toHaveBeenCalled();

      await vi.waitFor(
        async () => {
          const page = await listMyChats(primaryOwnerClient());
          expect(page.sessions.map((row) => row.sessionKey)).toEqual([EXISTING_CHAT, OTHER_ORDINARY_CHAT]);
          const movedTime = page.sessions[0].lastOperatorAt;
          expect(typeof movedTime).toBe("string");
          expect((movedTime ?? "") >= beforeOwnerJoinIso).toBe(true);
          expect((movedTime ?? "") > newerIso).toBe(true);
          expect((movedTime ?? "") > earlierIso).toBe(true);
          expect(page.sessions[1].lastOperatorAt).toBe(newerIso);
          expect(getPrimaryOperatorLastAt(EXISTING_CHAT)).toBe(movedTime ?? null);
        },
        { timeout: 10_000 },
      );
    } finally {
      active.release();
    }
  });
});

describe("stored primaryOperatorQueued payload validation", () => {
  it("refuses a stored row carrying primaryOperatorQueued without operatorConnection", async () => {
    const now = Date.now();
    const invalidPayload: StoredSessionInputPayload = {
      version: 1,
      input: { kind: "user", text: "Invalid row" },
      runDispatchId: "run-invalid-1",
      steerMode: "defer",
      steerProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
      primaryOperatorQueued: true,
    };
    getPlayerOneDb()
      .prepare(
        `INSERT INTO session_input_queue
           (delivery_id, session_key, idempotency_key, input_kind, payload_json, created_at, available_at, updated_at, composer_item, item_kind, steer_mode)
         VALUES (?, ?, ?, 'user', ?, ?, ?, ?, 1, 'message', 'defer')`,
      )
      .run("del-invalid-1", EXISTING_CHAT, "invalid-row-1", JSON.stringify(invalidPayload), now, now, now);

    service?.start();
    await service?.drainNow();
    await service?.waitForIdle();

    expect(agentCommand).not.toHaveBeenCalled();
    expect(
      getPlayerOneDb()
        .prepare("SELECT attempts, last_error FROM session_input_queue WHERE delivery_id = ?")
        .get("del-invalid-1"),
    ).toMatchObject({
      attempts: 1,
      last_error: "stored session input payload is invalid",
    });
  });

  it("refuses a stored row carrying primaryOperatorQueued alongside stated inputProvenance", async () => {
    const now = Date.now();
    const invalidPayload: StoredSessionInputPayload = {
      version: 1,
      input: {
        kind: "user",
        text: "App text",
        inputProvenance: { kind: "external_user", sourceChannel: "arc-app", origin: "operator" },
      },
      runDispatchId: "run-invalid-2",
      steerMode: "defer",
      steerProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
      operatorConnection: true,
      primaryOperatorQueued: true,
    };
    getPlayerOneDb()
      .prepare(
        `INSERT INTO session_input_queue
           (delivery_id, session_key, idempotency_key, input_kind, payload_json, created_at, available_at, updated_at, composer_item, item_kind, steer_mode)
         VALUES (?, ?, ?, 'user', ?, ?, ?, ?, 1, 'message', 'defer')`,
      )
      .run("del-invalid-2", EXISTING_CHAT, "invalid-row-2", JSON.stringify(invalidPayload), now, now, now);

    service?.start();
    await service?.drainNow();
    await service?.waitForIdle();

    expect(agentCommand).not.toHaveBeenCalled();
    expect(
      getPlayerOneDb()
        .prepare("SELECT attempts, last_error FROM session_input_queue WHERE delivery_id = ?")
        .get("del-invalid-2"),
    ).toMatchObject({
      attempts: 1,
      last_error: "stored session input payload is invalid",
    });
  });
});
