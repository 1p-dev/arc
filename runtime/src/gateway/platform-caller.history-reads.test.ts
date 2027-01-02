import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { claimExport } from "../backup/export.js";
import { registerBackupGatewayMethods } from "../backup/gateway.js";
import type { HealthSummary } from "../commands/health.js";
import { clearConfigCache, loadConfig } from "../config/config.js";
import { SessionStore, resolveStorePath } from "../config/sessions.js";
import { appendAssistantMessageToSessionTranscript } from "../config/sessions/transcript.js";
import {
  resetResourceMonitorForTests,
  setResourceMonitorSnapshotForTests,
  type ResourceSnapshot,
} from "../infra/resource-monitor.js";
import { closeResourceStore, recordResourceEvent } from "../infra/resource-store.js";
import { enqueueSystemEvent, resetSystemEventsForTest } from "../infra/system-events.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import { enqueueCommandInLane } from "../process/command-queue.js";
import { resetTurnBudgetForTests, setTurnBackgroundHold } from "../process/turn-budget.js";
import { createUiCardsHandlers } from "../ui-cards/rpc.js";
import type { CardRecord } from "../ui-cards/types.js";
import { eventProjectScopeOf, listDeclaredEvents } from "./event-project-scope.js";
import {
  listClassifiedGatewayMethods,
  READ_SCOPE,
  resolveRequiredOperatorScopeForMethod,
  WRITE_SCOPE,
} from "./method-scopes.js";
import {
  clearPlatformCallerCheckerForTest,
  openPlatformCallerConnection,
  PLATFORM_CALLER_EVENT_POLICY,
  PLATFORM_CALLER_READ_METHOD_POLICY,
  registerPlatformCallerCheckerFor,
  resolvePlatformCallerMethodTier,
} from "./platform-caller.js";
import { createGatewayBroadcaster, EVENT_SCOPE_GUARDS } from "./server-broadcast.js";
import { GATEWAY_EVENTS } from "./server-methods-list.js";
import { handleGatewayRequest } from "./server-methods.js";
import type {
  GatewayClient,
  GatewayRequestContext,
  GatewayRequestHandlers,
  RespondFn,
} from "./server-methods/types.js";
import type { GatewayWsClient } from "./server/ws-types.js";
import { handleSessionHistoryHttpRequest } from "./sessions-history-http.js";

// routing.test primes the router via loadModelCatalog; keep the catalogue empty so tests do not
// trigger cold jiti [source-plugin-load] transpilation of bundled providers ("ollama", "player-one-models").
vi.mock("../agents/model-catalog.runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/model-catalog.runtime.js")>();
  return { ...actual, loadModelCatalog: async () => [] };
});

const EXCHANGED_JWT =
  "eyJhbGciOiJSUzI1NiIsInR5cCI6ImF0K2p3dCJ9.eyJzdWIiOiJvcmdhbml6YXRpb246b3JnLTEiLCJhY3QiOnsic3ViIjoicHJvZHVjdDpmb2xkIn19.c2lnbmF0dXJlX2ZpeHR1cmU"; // secret-scan-ok: inert fixture
const SHARED_GATEWAY_TOKEN = "shared-gateway-secret-token-for-history-test"; // secret-scan-ok: inert fixture

const ACTOR_A = "product:fold";
const ACTOR_B = "product:other";

const MAIN_KEY = "agent:main:main";
const OWN_KEY = "agent:main:software:own-session-1";
const OTHER_ACTOR_KEY = "agent:main:software:other-actor-session-1";
const MISSING_SOFTWARE_KEY = "agent:main:software:does-not-exist";
const MISSING_NON_SOFTWARE_KEY = "agent:main:dashboard:does-not-exist";

function makeSoftwareClient(actor = ACTOR_A): GatewayClient {
  const conn = openPlatformCallerConnection({
    actor,
    expiresAtMs: Date.now() + 300_000,
    token: EXCHANGED_JWT,
    checker: {
      check: async () => ({
        outcome: "allow",
        actor,
        expiresAtMs: Date.now() + 300_000,
      }),
    },
    onExpired: vi.fn(),
  });
  return {
    connId: `conn-software-${actor}`,
    connect: {
      minProtocol: 1,
      maxProtocol: 3,
      client: {
        id: "cli",
        version: "1.0.0",
        platform: "linux",
        mode: "backend",
      },
      role: "operator",
      scopes: [READ_SCOPE, WRITE_SCOPE],
    },
    internal: {
      platformCaller: conn,
    },
  };
}

function makeOperatorClient(): GatewayClient {
  return {
    connId: "conn-operator-1",
    connect: {
      minProtocol: 1,
      maxProtocol: 3,
      client: {
        id: "player-one-control-ui",
        version: "1.0.0",
        platform: "web",
        mode: "webchat",
      },
      role: "operator",
      scopes: ["operator.admin", READ_SCOPE, WRITE_SCOPE],
    },
  };
}

function makeGatewayContext(): GatewayRequestContext {
  return {
    deps: {} as GatewayRequestContext["deps"],
    cron: {} as GatewayRequestContext["cron"],
    cronStorePath: "",
    loadGatewayModelCatalog: vi.fn(async () => []),
    getHealthCache: vi.fn(() => null),
    refreshHealthSnapshot: vi.fn(
      async () => ({}) as Awaited<ReturnType<GatewayRequestContext["refreshHealthSnapshot"]>>,
    ),
    logHealth: {
      error: vi.fn(),
      warn: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
    } as unknown as GatewayRequestContext["logHealth"],
    logGateway: {
      error: vi.fn(),
      warn: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
    } as unknown as GatewayRequestContext["logGateway"],
    incrementPresenceVersion: vi.fn(() => 1),
    getHealthVersion: vi.fn(() => 1),
    broadcast: vi.fn(),
    broadcastToConnIds: vi.fn(),
    getSessionEventSubscriberConnIds: vi.fn(() => new Set<string>()),
    nodeSendToSession: vi.fn(),
    nodeSendToAllSubscribed: vi.fn(),
    nodeSubscribe: vi.fn(),
    nodeUnsubscribe: vi.fn(),
    nodeUnsubscribeAll: vi.fn(),
    hasConnectedMobileNode: vi.fn(() => false),
    nodeRegistry: {} as GatewayRequestContext["nodeRegistry"],
    agentRunSeq: new Map(),
    chatAbortControllers: new Map(),
    chatAbortedRuns: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    addChatRun: vi.fn(),
    removeChatRun: vi.fn(),
    registerToolEventRecipient: vi.fn(),
    dedupe: new Map(),
    wizardSessions: new Map(),
    findRunningWizard: vi.fn(() => null),
    purgeWizardSession: vi.fn(),
    getRuntimeSnapshot: vi.fn(() => ({}) as ReturnType<GatewayRequestContext["getRuntimeSnapshot"]>),
    startChannel: vi.fn(async () => {}),
    stopChannel: vi.fn(async () => {}),
    markChannelLoggedOut: vi.fn(),
    wizardRunner: vi.fn(async () => {}),
    broadcastVoiceWakeChanged: vi.fn(),
    subscribeSessionEvents: vi.fn(),
    unsubscribeSessionEvents: vi.fn(),
    subscribeSessionMessageEvents: vi.fn(),
    unsubscribeSessionMessageEvents: vi.fn(),
    getSessionMessageSubscriberConnIds: vi.fn(() => new Set<string>()),
    unsubscribeAllSessionEventsForConn: vi.fn(),
    resetAllSessions: vi.fn(async () => {}),
  } as unknown as GatewayRequestContext;
}

function makeMockHttpRes() {
  let statusCode = 200;
  const headers: Record<string, string> = {};
  const chunks: string[] = [];
  let ended = false;
  const res = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(code: number) {
      statusCode = code;
    },
    get writableEnded() {
      return ended;
    },
    setHeader(name: string, value: string | string[]) {
      headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
    },
    getHeader(name: string) {
      return headers[name.toLowerCase()];
    },
    write(chunk: string | Buffer) {
      chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
      return true;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
      }
      ended = true;
      return res;
    },
    on: vi.fn(),
  } as unknown as ServerResponse;
  return {
    res,
    getStatus: () => statusCode,
    getBody: () => chunks.join(""),
    getJson: () => JSON.parse(chunks.join("")) as Record<string, unknown>,
  };
}

function makeMockHttpReq(urlPath: string, token: string): IncomingMessage {
  return {
    method: "GET",
    url: urlPath,
    headers: {
      host: "127.0.0.1:18789",
      authorization: `Bearer ${token}`,
    },
    socket: { remoteAddress: "127.0.0.1" },
    on: vi.fn(),
  } as unknown as IncomingMessage;
}

describe("software caller history-read and event-broadcast isolation (D-1126)", () => {
  let tmpDir: string;
  let prevStateDir: string | undefined;
  let prevConfigPath: string | undefined;
  let storePath: string;
  const openClients: GatewayClient[] = [];

  function trackSoftwareClient(actor = ACTOR_A): GatewayClient {
    const client = makeSoftwareClient(actor);
    openClients.push(client);
    return client;
  }

  beforeEach(async () => {
    clearPlatformCallerCheckerForTest();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-software-history-reads-"));
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    prevConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    process.env.PLAYER_ONE_STATE_DIR = tmpDir;
    const cfgPath = path.join(tmpDir, "config.json");
    fs.writeFileSync(cfgPath, JSON.stringify({}), "utf8");
    process.env.PLAYER_ONE_CONFIG_PATH = cfgPath;
    clearConfigCache();
    closeResourceStore();
    closePlayerOneDb();

    const cfg = loadConfig();
    storePath = resolveStorePath(cfg.session?.store, { agentId: "main" });
    fs.mkdirSync(path.dirname(storePath), { recursive: true });

    await SessionStore.upsert(storePath, MAIN_KEY, {
      sessionId: "sess-main-operator",
      updatedAt: Date.now(),
      messageOrigin: "operator",
      startedBy: "operator",
    });
    await SessionStore.upsert(storePath, OWN_KEY, {
      sessionId: "sess-software-own",
      updatedAt: Date.now(),
      messageOrigin: "api",
      startedBy: `software:${ACTOR_A}`,
    });
    await SessionStore.upsert(storePath, OTHER_ACTOR_KEY, {
      sessionId: "sess-software-other",
      updatedAt: Date.now(),
      messageOrigin: "api",
      startedBy: `software:${ACTOR_B}`,
    });

    await appendAssistantMessageToSessionTranscript({
      sessionKey: MAIN_KEY,
      text: "operator private secret message",
      storePath,
    });
    await appendAssistantMessageToSessionTranscript({
      sessionKey: OWN_KEY,
      text: "software own conversation reply",
      storePath,
    });
    await appendAssistantMessageToSessionTranscript({
      sessionKey: OTHER_ACTOR_KEY,
      text: "other software actor reply",
      storePath,
    });
  });

  afterEach(() => {
    for (const c of openClients.splice(0)) {
      c.internal?.platformCaller?.end();
    }
    clearPlatformCallerCheckerForTest();
    resetSystemEventsForTest();
    resetResourceMonitorForTests();
    resetTurnBudgetForTests();
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    if (prevConfigPath === undefined) {
      delete process.env.PLAYER_ONE_CONFIG_PATH;
    } else {
      process.env.PLAYER_ONE_CONFIG_PATH = prevConfigPath;
    }
    clearConfigCache();
    closeResourceStore();
    closePlayerOneDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  describe("HTTP GET /sessions/:sessionKey/history", () => {
    const auth = {
      mode: "token" as const,
      token: SHARED_GATEWAY_TOKEN,
      allowTailscale: false,
      allowLoopbackWithoutAuth: false,
    };

    beforeEach(() => {
      registerPlatformCallerCheckerFor("player-one-cloud", {
        check: async () => ({
          outcome: "allow",
          actor: ACTOR_A,
          expiresAtMs: Date.now() + 300_000,
        }),
      });
    });

    test("refuses agent:main:main, missing sessions, and another software actor's session with the exact same 403 manage-is-a-persons (no existence oracle), and allows own software session", async () => {
      const readAsSoftware = async (key: string) => {
        const mock = makeMockHttpRes();
        const handled = await handleSessionHistoryHttpRequest(
          makeMockHttpReq(`/sessions/${encodeURIComponent(key)}/history`, EXCHANGED_JWT),
          mock.res,
          { auth },
        );
        expect(handled).toBe(true);
        return { status: mock.getStatus(), body: mock.getJson() };
      };

      const mainRes = await readAsSoftware(MAIN_KEY);
      const missingSwRes = await readAsSoftware(MISSING_SOFTWARE_KEY);
      const missingOtherRes = await readAsSoftware(MISSING_NON_SOFTWARE_KEY);
      const otherActorRes = await readAsSoftware(OTHER_ACTOR_KEY);

      for (const refused of [mainRes, missingSwRes, missingOtherRes, otherActorRes]) {
        expect(refused.status).toBe(403);
        expect(refused.body).toMatchObject({
          error: {
            code: "manage-is-a-persons",
            type: "permission_error",
          },
        });
      }
      // Identical status, code, and message across existing non-owned and missing keys (no existence oracle).
      expect(mainRes.body).toEqual(missingSwRes.body);
      expect(mainRes.body).toEqual(missingOtherRes.body);
      expect(mainRes.body).toEqual(otherActorRes.body);

      // Own software session succeeds.
      const ownRes = await readAsSoftware(OWN_KEY);
      expect(ownRes.status).toBe(200);
      expect(ownRes.body).toMatchObject({ sessionKey: OWN_KEY });
      expect(JSON.stringify(ownRes.body)).toContain("software own conversation reply");

      // Normal shared-token caller still reads agent:main:main.
      const opMock = makeMockHttpRes();
      const opHandled = await handleSessionHistoryHttpRequest(
        makeMockHttpReq(`/sessions/${encodeURIComponent(MAIN_KEY)}/history`, SHARED_GATEWAY_TOKEN),
        opMock.res,
        { auth },
      );
      expect(opHandled).toBe(true);
      expect(opMock.getStatus()).toBe(200);
      expect(JSON.stringify(opMock.getJson())).toContain("operator private secret message");
    });
  });

  describe("WebSocket own-session READ methods through handleGatewayRequest", () => {
    const OWN_SESSION_CASES: ReadonlyArray<{
      method: string;
      paramsFor: (key: string) => Record<string, unknown>;
    }> = [
      { method: "chat.history", paramsFor: (key) => ({ sessionKey: key }) },
      { method: "chat.history.page", paramsFor: (key) => ({ sessionKey: key }) },
      { method: "chat.activity", paramsFor: (key) => ({ sessionKey: key }) },
      { method: "chat.deliveryStatus", paramsFor: (key) => ({ sessionKey: key, idempotencyKey: "idem-1" }) },
      { method: "chat.reports.list", paramsFor: (key) => ({ sessionKey: key }) },
      { method: "cron.callbacks", paramsFor: (key) => ({ sessionKey: key }) },
      { method: "panels.get", paramsFor: (key) => ({ sessionKey: key }) },
      { method: "pins.list", paramsFor: (key) => ({ sessionKey: key }) },
      { method: "routing.session.get", paramsFor: (key) => ({ sessionKey: key }) },
      { method: "session_group.get", paramsFor: (key) => ({ key }) },
      { method: "session_team.get", paramsFor: (key) => ({ sessionKey: key }) },
      { method: "session_team.tree", paramsFor: (key) => ({ rootKey: key }) },
      { method: "sessions.compaction.get", paramsFor: (key) => ({ key }) },
      { method: "sessions.get", paramsFor: (key) => ({ key }) },
      { method: "sessions.messages.open", paramsFor: (key) => ({ key }) },
      { method: "sessions.messages.subscribe", paramsFor: (key) => ({ key }) },
      { method: "sessions.messages.unsubscribe", paramsFor: (key) => ({ key }) },
      { method: "sessions.preview", paramsFor: (key) => ({ keys: [key] }) },
      { method: "sessions.resolve", paramsFor: (key) => ({ key }) },
      { method: "sessions.usage.logs", paramsFor: (key) => ({ key }) },
      { method: "sessions.usage.timeseries", paramsFor: (key) => ({ key }) },
      { method: "ui.cards.get", paramsFor: (key) => ({ uiId: "card-1", sessionKey: key }) },
      { method: "ui.cards.list", paramsFor: (key) => ({ sessionKey: key }) },
    ];

    test.each(OWN_SESSION_CASES)(
      "$method refuses agent:main:main, missing, and other-actor keys identically, and allows own software session",
      async ({ method, paramsFor }) => {
        const client = trackSoftwareClient(ACTOR_A);
        const stubHandler = vi.fn(({ respond }: { respond: RespondFn }) => {
          respond(true, { ok: true, stubbed: method }, undefined);
        });
        const extraHandlers: GatewayRequestHandlers = { [method]: stubHandler };

        const callWith = async (params: Record<string, unknown>) => {
          const respond = vi.fn<RespondFn>();
          await handleGatewayRequest({
            req: { type: "req", id: `req-${method}`, method, params },
            client,
            isWebchatConnect: () => false,
            respond,
            context: makeGatewayContext(),
            extraHandlers,
          });
          expect(respond).toHaveBeenCalledTimes(1);
          const [ok, payload, error] = respond.mock.calls[0] ?? [];
          return { ok, payload, error };
        };

        const mainRes = await callWith(paramsFor(MAIN_KEY));
        const missingSwRes = await callWith(paramsFor(MISSING_SOFTWARE_KEY));
        const otherActorRes = await callWith(paramsFor(OTHER_ACTOR_KEY));

        for (const refused of [mainRes, missingSwRes, otherActorRes]) {
          expect(refused.ok, method).toBe(false);
          expect(refused.error, method).toMatchObject({
            code: "INVALID_REQUEST",
            details: { code: "manage-is-a-persons", reason: "manage-is-a-persons" },
          });
        }
        // No existence oracle: identical refusal for operator session, missing session, and another actor's session.
        expect(mainRes.error?.message, method).toBe(missingSwRes.error?.message);
        expect(mainRes.error?.message, method).toBe(otherActorRes.error?.message);
        expect(stubHandler).not.toHaveBeenCalled();

        // Own software session passes the gate and reaches the handler.
        // Note: UNSHADOWABLE_CORE_METHODS (chat.history.page, chat.reports.list, sessions.messages.open)
        // execute the real core handler rather than extraHandlers, so we assert ok === true on the call!
        const ownRes = await callWith(paramsFor(OWN_KEY));
        expect(ownRes.ok, `${method} own-session: ${ownRes.error?.message ?? ""}`).toBe(true);
      },
    );

    test("refuses cross-session/optional-key bypasses on chat.reports.list, sessions.resolve, sessions.preview, and ui.cards.get", async () => {
      const client = trackSoftwareClient(ACTOR_A);
      const runCall = async (method: string, params: Record<string, unknown>) => {
        const respond = vi.fn<RespondFn>();
        await handleGatewayRequest({
          req: { type: "req", id: `bypass-${method}`, method, params },
          client,
          isWebchatConnect: () => false,
          respond,
          context: makeGatewayContext(),
          extraHandlers: {
            [method]: ({ respond: r }) => r(true, { ok: true }, undefined),
          },
        });
        const [ok, , error] = respond.mock.calls[0] ?? [];
        return { ok, error };
      };

      const bypassAttempts: Array<[string, Record<string, unknown>]> = [
        ["chat.reports.list", {}],
        ["chat.reports.list", { limit: 10 }],
        ["sessions.resolve", { sessionId: "sess-main-operator" }],
        ["sessions.resolve", { label: "Operator chat" }],
        ["sessions.resolve", { key: OWN_KEY, sessionId: "sess-main-operator" }],
        ["sessions.preview", { keys: [] }],
        ["sessions.preview", { keys: [OWN_KEY, MAIN_KEY] }],
        ["sessions.get", { key: OWN_KEY, sessionKey: MAIN_KEY }],
        ["ui.cards.get", { uiId: "op-card-1" }],
      ];

      for (const [method, params] of bypassAttempts) {
        const res = await runCall(method, params);
        expect(res.ok, `${method} ${JSON.stringify(params)}`).toBe(false);
        expect(res.error, `${method} ${JSON.stringify(params)}`).toMatchObject({
          details: { code: "manage-is-a-persons" },
        });
      }
    });

    test("ui.cards.get suppresses a card belonging to agent:main:main even when software supplies its own sessionKey", async () => {
      const mainCard: CardRecord = {
        uiId: "card-in-main",
        sessionKey: MAIN_KEY,
        state: "open",
        round: 1,
        revision: 1,
        spec: { components: [] },
      } as unknown as CardRecord;
      const ownCard: CardRecord = {
        uiId: "card-in-own",
        sessionKey: OWN_KEY,
        state: "open",
        round: 1,
        revision: 1,
        spec: { components: [] },
      } as unknown as CardRecord;
      const cards = new Map<string, CardRecord>([
        [mainCard.uiId, mainCard],
        [ownCard.uiId, ownCard],
      ]);
      const handlers = createUiCardsHandlers({
        runtime: () => ({
          store: {
            get: (id: string) => cards.get(id),
            listBySession: () => [],
            sessionIsStale: () => false,
            replaceSession: vi.fn(),
            deleteBySession: vi.fn(),
            listPending: () => [],
          } as never,
          rebuild: () => null,
        }),
        now: () => Date.now(),
      });

      const swClient = trackSoftwareClient(ACTOR_A);
      const readCard = async (uiId: string, client: GatewayClient) => {
        const respond = vi.fn<RespondFn>();
        await handlers["ui.cards.get"]({
          req: { type: "req", id: `card-${uiId}`, method: "ui.cards.get", params: { uiId, sessionKey: OWN_KEY } },
          params: { uiId, sessionKey: OWN_KEY },
          client,
          isWebchatConnect: () => false,
          respond,
          context: makeGatewayContext(),
        });
        return respond.mock.calls[0]?.[1] as { card: CardRecord | null };
      };

      // Software trying to read operator's card by uiId gets { card: null }, identical to a missing uiId.
      expect((await readCard("card-in-main", swClient)).card).toBeNull();
      expect((await readCard("card-does-not-exist", swClient)).card).toBeNull();
      // Software reading its own card succeeds.
      expect((await readCard("card-in-own", swClient)).card?.uiId).toBe("card-in-own");
      // Operator reading main card succeeds.
      expect((await readCard("card-in-main", makeOperatorClient())).card?.uiId).toBe("card-in-main");
    });
  });

  describe("WebSocket refused READ methods (cross-session / logs / memory / shares / arc / config)", () => {
    const REFUSED_READ_METHODS = [
      "chat.queue.held",
      "sessions.list",
      "sessions.active",
      "sessions.usage",
      "sidebar.chats.get",
      "sidebar.chats.list",
      "sidebar.chats.unread_summary",
      "usage.log",
      "logs.tail",
      "last-sentry",
      "cron.list",
      "cron.runs",
      "locks.status",
      "engram.coordinator.status",
      "engram.queue.list",
      "engram.runs.list",
      "harnesses.pool.get",
      "journal.board",
      "journal.query",
      "context_connections.inspect",
      "context_connections.entity_projects",
      "context_connections.preview",
      "inbox.read",
      "arc.tree",
      "arc.waiting",
      "arc.records.list",
      "arc.target",
      "shares.list",
      "shares.get",
      "shares.requests.list",
      "shares.sends.list",
      "shares.readonly.signin",
      "agents.files.list",
      "agents.files.get",
      "instructions.get",
      "skills.notes",
      "config.get",
      "ui.prefs.get",
      "channels.inbound.get",
      "project.chatProjects.get",
      "project.links.list",
      "project.members.list",
      "project.membership.get",
      "auth.renew",
      "backup.export.notes",
      "backup.import.items",
      "backup.import.status",
      "backup.pull.status",
      "backup.audit.list",
      "debug.session.read",
    ] as const;

    test("refuses every cross-session or content-bearing READ method with manage-is-a-persons before the checker", async () => {
      const client = trackSoftwareClient(ACTOR_A);
      for (const method of REFUSED_READ_METHODS) {
        expect(resolvePlatformCallerMethodTier(method), method).toBeNull();
        const respond = vi.fn<RespondFn>();
        await handleGatewayRequest({
          req: { type: "req", id: `refuse-${method}`, method, params: {} },
          client,
          isWebchatConnect: () => false,
          respond,
          context: makeGatewayContext(),
          extraHandlers: {
            [method]: ({ respond: r }) => r(true, { leaked: true }, undefined),
          },
        });
        expect(respond).toHaveBeenCalledTimes(1);
        expect(respond.mock.calls[0]?.[0], method).toBe(false);
        expect(respond.mock.calls[0]?.[2], method).toMatchObject({
          details: { code: "manage-is-a-persons" },
        });
      }
    });

    test("keeps non-conversation installation state READ methods allowed", async () => {
      const client = trackSoftwareClient(ACTOR_A);
      for (const method of [
        "health",
        "status",
        "models.list",
        "agents.list",
        "instance.overview",
        "sessions.subscribe",
      ]) {
        expect(resolvePlatformCallerMethodTier(method), method).toBe("read");
        const respond = vi.fn<RespondFn>();
        await handleGatewayRequest({
          req: { type: "req", id: `keep-${method}`, method, params: {} },
          client,
          isWebchatConnect: () => false,
          respond,
          context: makeGatewayContext(),
          extraHandlers: {
            [method]: ({ respond: r }) => r(true, { ok: true }, undefined),
          },
        });
        expect(respond.mock.calls[0]?.[0], method).toBe(true);
      }
    });

    test("harnesses.pool.get refuses software callers before the checker without leaking operator sessions, while operator and UI reads remain unchanged", async () => {
      const operatorHarnessKey = "agent:main:acp:operator-harness-1";
      const now = Date.now();
      await SessionStore.upsert(storePath, operatorHarnessKey, {
        sessionId: "sess-operator-harness-1",
        updatedAt: now,
        label: "Operator private harness session",
        messageOrigin: "operator",
        startedBy: "operator",
        acp: {
          backend: "acpx",
          agent: "claude",
          runtimeSessionName: "op-claude-1",
          mode: "persistent",
          state: "running",
          lastActivityAt: now,
        },
      });

      const checkerSpy = vi.fn(async () => ({
        outcome: "allow" as const,
        actor: ACTOR_A,
        expiresAtMs: Date.now() + 300_000,
      }));
      const conn = openPlatformCallerConnection({
        actor: ACTOR_A,
        expiresAtMs: Date.now() + 300_000,
        token: EXCHANGED_JWT,
        checker: { check: checkerSpy },
        onExpired: vi.fn(),
      });
      const swClient: GatewayClient = {
        connId: "conn-software-harnesses-pool-get",
        connect: {
          minProtocol: 1,
          maxProtocol: 3,
          client: {
            id: "cli",
            version: "1.0.0",
            platform: "linux",
            mode: "backend",
          },
          role: "operator",
          scopes: [READ_SCOPE, WRITE_SCOPE],
        },
        internal: {
          platformCaller: conn,
        },
      };
      openClients.push(swClient);

      const callPoolGet = async (client: GatewayClient) => {
        const respond = vi.fn<RespondFn>();
        await handleGatewayRequest({
          req: {
            type: "req",
            id: "req-harnesses-pool-get",
            method: "harnesses.pool.get",
            params: { harness: "claude" },
          },
          client,
          isWebchatConnect: () => false,
          respond,
          context: makeGatewayContext(),
        });
        expect(respond).toHaveBeenCalledTimes(1);
        const [ok, payload, error] = respond.mock.calls[0] ?? [];
        return { ok, payload, error };
      };

      // Software caller is refused before the checker and receives no session data.
      const swRes = await callPoolGet(swClient);
      expect(swRes.ok).toBe(false);
      expect(swRes.payload).toBeUndefined();
      expect(swRes.error).toMatchObject({
        details: { code: "manage-is-a-persons" },
      });
      expect(resolvePlatformCallerMethodTier("harnesses.pool.get")).toBeNull();
      expect(checkerSpy).not.toHaveBeenCalled();

      // Operator and read-only Control UI clients still read the harness pool and its sessions unchanged.
      const uiReadOnlyClient: GatewayClient = {
        connId: "conn-ui-readonly-1",
        connect: {
          minProtocol: 1,
          maxProtocol: 3,
          client: {
            id: "player-one-control-ui",
            version: "1.0.0",
            platform: "web",
            mode: "ui",
          },
          role: "operator",
          scopes: [READ_SCOPE],
        },
      };
      for (const allowedClient of [makeOperatorClient(), uiReadOnlyClient]) {
        const res = await callPoolGet(allowedClient);
        expect(res.ok, res.error?.message).toBe(true);
        const view = res.payload as {
          harness?: string;
          sessions?: Array<{ sessionKey?: string; label?: string }>;
        };
        expect(view.harness).toBe("claude");
        expect(view.sessions).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              sessionKey: operatorHarnessKey,
              label: "Operator private harness session",
            }),
          ]),
        );
      }
    });
  });

  describe("WebSocket event broadcast fence (server-broadcast.ts hasEventScope)", () => {
    function makeWsClient(base: GatewayClient): {
      wsClient: GatewayWsClient;
      sentFrames: () => Array<{ event: string; payload: unknown }>;
    } {
      const send = vi.fn();
      const wsClient: GatewayWsClient = {
        ...base,
        connId: base.connId ?? "conn-test",
        socket: {
          bufferedAmount: 0,
          send,
          close: vi.fn(),
        } as unknown as GatewayWsClient["socket"],
      };
      return {
        wsClient,
        sentFrames: () =>
          send.mock.calls.map(([raw]) => JSON.parse(String(raw)) as { event: string; payload: unknown }),
      };
    }

    test("drops chat, agent, session.*, ui.cards.changed, panels.changed, and sessions.changed for non-owned sessions while delivering own software session events and installation events", () => {
      const sw = makeWsClient(trackSoftwareClient(ACTOR_A));
      const op = makeWsClient(makeOperatorClient());
      const { broadcast, broadcastToConnIds } = createGatewayBroadcaster({
        clients: new Set([sw.wsClient, op.wsClient]),
      });

      const sessionBoundEvents = [
        "chat",
        "agent",
        "chat.side_result",
        "session.message",
        "session.tool",
        "session.participants.changed",
        "ui.cards.changed",
        "panels.changed",
        "sessions.changed",
      ] as const;

      // 1. Broadcasts for operator main session, other software actor, missing session, and missing sessionKey -> NEVER reach software.
      for (const event of sessionBoundEvents) {
        broadcast(event, { sessionKey: MAIN_KEY, message: { text: "operator secret" } });
        broadcast(event, { sessionKey: OTHER_ACTOR_KEY, message: { text: "other actor secret" } });
        broadcast(event, { sessionKey: MISSING_SOFTWARE_KEY, message: { text: "missing secret" } });
        broadcast(event, { message: { text: "no sessionKey secret" } });
        broadcastToConnIds(
          event,
          { sessionKey: MAIN_KEY, message: { text: "targeted secret" } },
          new Set([sw.wsClient.connId]),
        );
      }

      // 2. Operator/content/private/unknown events -> NEVER reach software.
      const fencedEvents = [
        "arc.changed",
        "sentry",
        "cron",
        "routing.event",
        "engram.coordinator.updated",
        "shares.changed",
        "contacts.changed",
        "contacts.modes.changed",
        "apps.changed",
        "voice.config.changed",
        "voice.dictation.event",
        "talk.mode",
        "ui.prefs.updated",
        "notification.web.alert",
        "projects.updated",
        "config.changed",
        "apikeys.changed",
        "voicewake.changed",
        "exec.approval.requested",
        "device.pair.requested",
        "node.pair.requested",
        "node.invoke.request",
        "future.unclassified.event",
      ] as const;
      for (const event of fencedEvents) {
        broadcast(event, { sessionKey: OWN_KEY, text: "should never reach software" });
      }

      expect(sw.sentFrames()).toEqual([]);
      // Operator still hears operator broadcasts (no regression).
      expect(op.sentFrames().some((f) => f.event === "chat")).toBe(true);
      expect(op.sentFrames().some((f) => f.event === "agent")).toBe(true);

      // 3. Own software session events DO reach software (both broadcast and broadcastToConnIds).
      for (const event of sessionBoundEvents) {
        broadcast(event, { sessionKey: OWN_KEY, marker: `own-${event}` });
      }
      broadcastToConnIds(
        "sessions.changed",
        { sessionKey: OWN_KEY, marker: "targeted-own" },
        new Set([sw.wsClient.connId]),
      );

      // 4. Non-content installation events DO reach software.
      const allowedInstallationEvents = [
        "tick",
        "shutdown",
        "health",
        "presence",
        "system.resources.pressure",
        "system.resources.posture",
        "instance.overview.changed",
        "platform.upgrade.changed",
        "updates.status.changed",
        "cooldowns.changed",
        "teams.changed",
      ] as const;
      for (const event of allowedInstallationEvents) {
        broadcast(event, { ok: true, event });
      }

      const received = sw.sentFrames();
      for (const event of sessionBoundEvents) {
        expect(
          received.some((f) => f.event === event && (f.payload as { marker?: string }).marker === `own-${event}`),
          `expected own-session ${event}`,
        ).toBe(true);
      }
      expect(
        received.some(
          (f) => f.event === "sessions.changed" && (f.payload as { marker?: string }).marker === "targeted-own",
        ),
      ).toBe(true);
      for (const event of allowedInstallationEvents) {
        expect(
          received.some((f) => f.event === event),
          `expected installation event ${event}`,
        ).toBe(true);
      }
    });
  });

  describe("exhaustive classification table tests (every READ method and every gateway event)", () => {
    test("classifies every READ_SCOPE method in method-scopes.ts with no omissions or stale entries", () => {
      const readScopeMethods = listClassifiedGatewayMethods()
        .filter((method) => resolveRequiredOperatorScopeForMethod(method) === READ_SCOPE)
        .toSorted((a, b) => a.localeCompare(b));
      const classifiedReadMethods = Object.keys(PLATFORM_CALLER_READ_METHOD_POLICY).toSorted((a, b) =>
        a.localeCompare(b),
      );

      expect(classifiedReadMethods).toEqual(readScopeMethods);

      for (const method of readScopeMethods) {
        const rule = PLATFORM_CALLER_READ_METHOD_POLICY[method];
        expect(rule, method).toBeDefined();
        if (rule.decision === "refuse") {
          expect(resolvePlatformCallerMethodTier(method), method).toBeNull();
        } else {
          expect(resolvePlatformCallerMethodTier(method), method).toBe("read");
          if (rule.decision === "own-session") {
            const hasKeyParam =
              (rule.sessionKeyParams?.length ?? 0) > 0 || (rule.sessionKeyArrayParams?.length ?? 0) > 0;
            expect(hasKeyParam, `${method} must declare at least one session key param`).toBe(true);
          }
        }
      }
    });

    test("classifies every advertised, project-scoped, and scope-guarded gateway event and exercises every one against createGatewayBroadcaster", () => {
      const allKnownEvents = Array.from(
        new Set([...GATEWAY_EVENTS, ...listDeclaredEvents(), ...Object.keys(EVENT_SCOPE_GUARDS)]),
      ).toSorted((a, b) => a.localeCompare(b));
      const classifiedEvents = Object.keys(PLATFORM_CALLER_EVENT_POLICY).toSorted((a, b) => a.localeCompare(b));

      expect(classifiedEvents).toEqual(allKnownEvents);

      // Every "own-session" event is also declared chat-scoped in event-project-scope.ts.
      for (const [event, decision] of Object.entries(PLATFORM_CALLER_EVENT_POLICY)) {
        if (decision === "own-session") {
          expect(eventProjectScopeOf(event), event).toBe("chat");
        }
      }

      // Exercise every single classified event through createGatewayBroadcaster (hasEventScope).
      const swBase = trackSoftwareClient(ACTOR_A);
      const send = vi.fn();
      const swWs: GatewayWsClient = {
        ...swBase,
        connId: swBase.connId ?? "conn-sw-test",
        socket: {
          bufferedAmount: 0,
          send,
          close: vi.fn(),
        } as unknown as GatewayWsClient["socket"],
      };
      const { broadcast } = createGatewayBroadcaster({ clients: new Set([swWs]) });

      for (const event of allKnownEvents) {
        const decision = PLATFORM_CALLER_EVENT_POLICY[event];
        send.mockClear();
        broadcast(event, { sessionKey: MAIN_KEY, text: "operator secret" });
        const heardMain = send.mock.calls.length > 0;

        send.mockClear();
        broadcast(event, { sessionKey: OWN_KEY, text: "own software event" });
        const heardOwn = send.mock.calls.length > 0;

        if (decision === "keep") {
          expect(heardMain, `${event} (keep) should deliver`).toBe(true);
          expect(heardOwn, `${event} (keep) should deliver`).toBe(true);
        } else if (decision === "own-session") {
          expect(heardMain, `${event} (own-session) must drop agent:main:main`).toBe(false);
          expect(heardOwn, `${event} (own-session) must deliver own software session`).toBe(true);
        } else {
          expect(heardMain, `${event} (fence) must drop agent:main:main`).toBe(false);
          expect(heardOwn, `${event} (fence) must drop even with own sessionKey`).toBe(false);
        }
      }
    });
  });

  describe("kept installation-state redactions and probes (D-1126 rulings)", () => {
    test("status redacts queuedSystemEvents from agent:main:main for software while keeping queuedSystemEventCount", async () => {
      enqueueSystemEvent("Cron secret summary from main session", { sessionKey: MAIN_KEY });

      const callStatus = async (client: GatewayClient) => {
        const respond = vi.fn<RespondFn>();
        await handleGatewayRequest({
          req: { type: "req", id: "req-status", method: "status", params: {} },
          client,
          isWebchatConnect: () => false,
          respond,
          context: makeGatewayContext(),
        });
        expect(respond).toHaveBeenCalledTimes(1);
        expect(respond.mock.calls[0]?.[0]).toBe(true);
        return respond.mock.calls[0]?.[1] as { queuedSystemEvents?: string[]; queuedSystemEventCount?: number };
      };

      const swRes = await callStatus(trackSoftwareClient(ACTOR_A));
      expect(swRes.queuedSystemEvents).toEqual([]);
      expect(swRes.queuedSystemEventCount).toBe(1);
      expect(JSON.stringify(swRes)).not.toContain("Cron secret summary");

      const opRes = await callStatus(makeOperatorClient());
      expect(opRes.queuedSystemEvents).toContain("Cron secret summary from main session");
    });

    test("system.resources.status, system.resources.events, and system.resources.pressure redact topProcesses[].owner (sessionKey + command) for software", async () => {
      const secretCmd = "curl -H 'Authorization: Bearer secret' https://internal.example/dump";
      const fakeSnapshot = {
        atMs: Date.now(),
        state: "high",
        memory: { workingSetBytes: 100, limitBytes: 200, fraction: 0.5 },
        cpu: { percent: 40, throttledPercent: 0, cpuLimit: 4, state: "normal" },
        topProcesses: [
          {
            pid: 4242,
            command: "bash",
            rssBytes: 123456,
            owner: { runId: "run-op-1", sessionKey: MAIN_KEY, command: secretCmd },
          },
        ],
        projectedMsToLimit: null,
      } as unknown as ResourceSnapshot;

      setResourceMonitorSnapshotForTests(fakeSnapshot);
      recordResourceEvent("pressure", {
        from: "normal",
        to: "high",
        topProcesses: fakeSnapshot.topProcesses,
      });

      const callRpc = async (client: GatewayClient, method: string, params: Record<string, unknown>) => {
        const respond = vi.fn<RespondFn>();
        await handleGatewayRequest({
          req: { type: "req", id: `req-${method}`, method, params },
          client,
          isWebchatConnect: () => false,
          respond,
          context: makeGatewayContext(),
        });
        expect(respond.mock.calls[0]?.[0], method).toBe(true);
        return respond.mock.calls[0]?.[1] as Record<string, unknown>;
      };

      const swClient = trackSoftwareClient(ACTOR_A);
      const opClient = makeOperatorClient();

      // 1. system.resources.status
      const swStatus = await callRpc(swClient, "system.resources.status", {});
      const opStatus = await callRpc(opClient, "system.resources.status", {});
      expect(JSON.stringify(swStatus)).not.toContain(secretCmd);
      expect(JSON.stringify(swStatus)).not.toContain(MAIN_KEY);
      expect(((swStatus.snapshot as ResourceSnapshot).topProcesses[0] as { owner?: unknown }).owner).toBeUndefined();
      expect(JSON.stringify(opStatus)).toContain(secretCmd);

      // 2. system.resources.events
      const range = { fromMs: Date.now() - 60_000, toMs: Date.now() + 60_000 };
      const swEventsRes = await callRpc(swClient, "system.resources.events", range);
      const opEventsRes = await callRpc(opClient, "system.resources.events", range);
      expect(JSON.stringify(swEventsRes)).not.toContain(secretCmd);
      expect(JSON.stringify(swEventsRes)).not.toContain(MAIN_KEY);
      expect(JSON.stringify(opEventsRes)).toContain(secretCmd);

      // 3. system.resources.pressure broadcast
      const swSend = vi.fn();
      const opSend = vi.fn();
      const swWs: GatewayWsClient = {
        ...swClient,
        connId: swClient.connId ?? "sw-res",
        socket: { bufferedAmount: 0, send: swSend, close: vi.fn() } as unknown as GatewayWsClient["socket"],
      };
      const opWs: GatewayWsClient = {
        ...opClient,
        connId: opClient.connId ?? "op-res",
        socket: { bufferedAmount: 0, send: opSend, close: vi.fn() } as unknown as GatewayWsClient["socket"],
      };
      const { broadcast } = createGatewayBroadcaster({ clients: new Set([swWs, opWs]) });
      broadcast("system.resources.pressure", { snapshot: fakeSnapshot, previous: "normal" });

      expect(swSend).toHaveBeenCalledTimes(1);
      expect(opSend).toHaveBeenCalledTimes(1);
      const swFrameText = String(swSend.mock.calls[0]?.[0] ?? "");
      const opFrameText = String(opSend.mock.calls[0]?.[0] ?? "");
      expect(swFrameText).not.toContain(secretCmd);
      expect(swFrameText).not.toContain(MAIN_KEY);
      expect(opFrameText).toContain(secretCmd);
    });

    test("health redacts sessions.recent (top-level and per-agent) and heartbeat.prompt for software on cached and refreshed reads", async () => {
      const secretPrompt = "Secret operator heartbeat checklist";
      const fakeHealth = {
        ok: true,
        ts: Date.now(),
        durationMs: 5,
        channels: {},
        channelOrder: [],
        channelLabels: {},
        heartbeatSeconds: 300,
        defaultAgentId: "main",
        agents: [
          {
            agentId: "main",
            isDefault: true,
            heartbeat: { enabled: true, every: "5m", everyMs: 300_000, prompt: secretPrompt },
            sessions: {
              path: "/var/lib/player-one/sessions.json",
              count: 3,
              recent: [{ key: MAIN_KEY, updatedAt: Date.now(), age: 10 }],
            },
          },
        ],
        sessions: {
          path: "/var/lib/player-one/sessions.json",
          count: 3,
          recent: [{ key: MAIN_KEY, updatedAt: Date.now(), age: 10 }],
        },
        degraded: { active: false, entries: [] },
        idleCompactionFailures: [{ sessionKey: MAIN_KEY, reason: "op failure", atMs: Date.now() }],
      } as unknown as HealthSummary;

      const makeCtx = (cached: HealthSummary | null) => {
        const ctx = makeGatewayContext();
        ctx.getHealthCache = vi.fn(() => cached);
        ctx.refreshHealthSnapshot = vi.fn(async () => fakeHealth);
        return ctx;
      };

      const callHealth = async (client: GatewayClient, cached: HealthSummary | null) => {
        const respond = vi.fn<RespondFn>();
        await handleGatewayRequest({
          req: { type: "req", id: "req-health", method: "health", params: {} },
          client,
          isWebchatConnect: () => false,
          respond,
          context: makeCtx(cached),
        });
        expect(respond.mock.calls[0]?.[0]).toBe(true);
        return respond.mock.calls[0]?.[1] as HealthSummary;
      };

      const swClient = trackSoftwareClient(ACTOR_A);
      for (const cached of [fakeHealth, null]) {
        const swRes = await callHealth(swClient, cached);
        expect(swRes.sessions.recent).toEqual([]);
        expect(swRes.agents[0]?.sessions.recent).toEqual([]);
        expect((swRes.agents[0]?.heartbeat as { prompt?: string } | undefined)?.prompt).toBeUndefined();
        expect(swRes.idleCompactionFailures).toBeUndefined();
        expect(JSON.stringify(swRes)).not.toContain(MAIN_KEY);
        expect(JSON.stringify(swRes)).not.toContain(secretPrompt);
      }

      const opRes = await callHealth(makeOperatorClient(), fakeHealth);
      expect(opRes.sessions.recent[0]?.key).toBe(MAIN_KEY);
      expect((opRes.agents[0]?.heartbeat as { prompt?: string } | undefined)?.prompt).toBe(secretPrompt);
    });

    test("system.queues.status redacts operator session lanes and turns.holds for software while keeping software's own session lane", async () => {
      let releaseMain: (() => void) | undefined;
      let releaseOwn: (() => void) | undefined;
      const mainHoldPromise = enqueueCommandInLane(
        `session:${MAIN_KEY}`,
        () =>
          new Promise<void>((r) => {
            releaseMain = r;
          }),
      );
      const ownHoldPromise = enqueueCommandInLane(
        `session:${OWN_KEY}`,
        () =>
          new Promise<void>((r) => {
            releaseOwn = r;
          }),
      );
      setTurnBackgroundHold(`session:${MAIN_KEY}`, "operator hold");
      try {
        // Yield a tick so both lanes start running and show up in snapshotCommandLanes.
        await new Promise((r) => setTimeout(r, 10));

        const callQueues = async (client: GatewayClient) => {
          const respond = vi.fn<RespondFn>();
          await handleGatewayRequest({
            req: { type: "req", id: "req-queues", method: "system.queues.status", params: {} },
            client,
            isWebchatConnect: () => false,
            respond,
            context: makeGatewayContext(),
          });
          expect(respond.mock.calls[0]?.[0]).toBe(true);
          return respond.mock.calls[0]?.[1] as {
            lanes: Array<{ lane: string }>;
            turns: { holds: string[] };
          };
        };

        const swRes = await callQueues(trackSoftwareClient(ACTOR_A));
        expect(JSON.stringify(swRes)).not.toContain(MAIN_KEY);
        expect(swRes.lanes.some((l) => l.lane === "session:<redacted>")).toBe(true);
        expect(swRes.lanes.some((l) => l.lane === `session:${OWN_KEY}`)).toBe(true);
        expect(swRes.turns.holds).toContain("session:<redacted>");
        expect(swRes.turns.holds).not.toContain(`session:${MAIN_KEY}`);

        const opRes = await callQueues(makeOperatorClient());
        expect(opRes.lanes.some((l) => l.lane === `session:${MAIN_KEY}`)).toBe(true);
        expect(opRes.turns.holds).toContain(`session:${MAIN_KEY}`);
      } finally {
        setTurnBackgroundHold(`session:${MAIN_KEY}`, null);
        releaseMain?.();
        releaseOwn?.();
        await Promise.allSettled([mainHoldPromise, ownHoldPromise]);
      }
    });

    test("backup.export.status and backup.export.list redact startedBySessionKey and selection.chats for software", async () => {
      const rec = claimExport({
        actor: "operator",
        scope: { kind: "instance" },
        selection: { chats: [MAIN_KEY, "agent:main:dashboard:secret-chat"], agents: "all" },
        exclude: { chats: ["agent:main:dashboard:excluded-chat"] },
        flags: { includeSecrets: false, includeDependencies: false, includeWorkspaceFiles: false },
        startedBySessionKey: MAIN_KEY,
      });

      const backupHandlers: GatewayRequestHandlers = {};
      registerBackupGatewayMethods(
        {
          registerGatewayMethod: (name: string, handler: GatewayRequestHandlers[string]) => {
            backupHandlers[name] = handler;
          },
        } as unknown as Parameters<typeof registerBackupGatewayMethods>[0],
        { platformVersion: "4.0.55" },
      );

      const callBackup = async (client: GatewayClient, method: string, params: Record<string, unknown>) => {
        const respond = vi.fn<RespondFn>();
        await handleGatewayRequest({
          req: { type: "req", id: `req-${method}`, method, params },
          client,
          isWebchatConnect: () => false,
          respond,
          context: makeGatewayContext(),
          extraHandlers: backupHandlers,
        });
        expect(respond.mock.calls[0]?.[0], method).toBe(true);
        return respond.mock.calls[0]?.[1] as Record<string, unknown>;
      };

      const swClient = trackSoftwareClient(ACTOR_A);
      const opClient = makeOperatorClient();

      const swStatus = await callBackup(swClient, "backup.export.status", { exportId: rec.id });
      const opStatus = await callBackup(opClient, "backup.export.status", { exportId: rec.id });
      expect(JSON.stringify(swStatus)).not.toContain(MAIN_KEY);
      expect(JSON.stringify(swStatus)).not.toContain("agent:main:dashboard:secret-chat");
      expect(JSON.stringify(swStatus)).not.toContain("agent:main:dashboard:excluded-chat");
      expect((swStatus.export as { startedBySessionKey?: unknown }).startedBySessionKey).toBeUndefined();
      expect(((swStatus.export as { selection?: { chats?: unknown } }).selection ?? {}).chats).toBeUndefined();
      expect(JSON.stringify(opStatus)).toContain(MAIN_KEY);
      expect(JSON.stringify(opStatus)).toContain("agent:main:dashboard:secret-chat");

      const swList = await callBackup(swClient, "backup.export.list", {});
      const opList = await callBackup(opClient, "backup.export.list", {});
      expect(JSON.stringify(swList)).not.toContain(MAIN_KEY);
      expect(JSON.stringify(swList)).not.toContain("agent:main:dashboard:secret-chat");
      expect(JSON.stringify(swList)).not.toContain("agent:main:dashboard:excluded-chat");
      expect(JSON.stringify(opList)).toContain("agent:main:dashboard:secret-chat");
    });

    test("routing.test refuses non-owned context.chatSessionKey and context.sessionId with uniform manage-is-a-persons, and allows own software session or session-less simulation", async () => {
      const callRoutingTest = async (client: GatewayClient, params: Record<string, unknown>) => {
        const respond = vi.fn<RespondFn>();
        await handleGatewayRequest({
          req: { type: "req", id: "req-routing-test", method: "routing.test", params },
          client,
          isWebchatConnect: () => false,
          respond,
          context: makeGatewayContext(),
        });
        expect(respond).toHaveBeenCalledTimes(1);
        const [ok, payload, error] = respond.mock.calls[0] ?? [];
        return { ok, payload, error };
      };

      const swClient = trackSoftwareClient(ACTOR_A);
      const mainRes = await callRoutingTest(swClient, { context: { chatSessionKey: MAIN_KEY } });
      const missingRes = await callRoutingTest(swClient, { context: { chatSessionKey: MISSING_SOFTWARE_KEY } });
      const otherActorRes = await callRoutingTest(swClient, { context: { chatSessionKey: OTHER_ACTOR_KEY } });
      const sessionIdRes = await callRoutingTest(swClient, { context: { sessionId: MAIN_KEY, need: "fast" } });

      for (const refused of [mainRes, missingRes, otherActorRes, sessionIdRes]) {
        expect(refused.ok).toBe(false);
        expect(refused.error).toMatchObject({
          code: "INVALID_REQUEST",
          details: { code: "manage-is-a-persons", reason: "manage-is-a-persons" },
        });
      }
      expect(mainRes.error?.message).toBe(missingRes.error?.message);
      expect(mainRes.error?.message).toBe(otherActorRes.error?.message);
      expect(mainRes.error?.message).toBe(sessionIdRes.error?.message);

      // Own software session and session-less simulation succeed.
      const ownRes = await callRoutingTest(swClient, { context: { chatSessionKey: OWN_KEY } });
      expect(ownRes.ok, ownRes.error?.message).toBe(true);
      const noSessionRes = await callRoutingTest(swClient, { context: { agentId: "main" } });
      expect(noSessionRes.ok, noSessionRes.error?.message).toBe(true);

      // Operator calling routing.test on agent:main:main still succeeds.
      const opRes = await callRoutingTest(makeOperatorClient(), { context: { chatSessionKey: MAIN_KEY } });
      expect(opRes.ok, opRes.error?.message).toBe(true);
    });
  });
});
