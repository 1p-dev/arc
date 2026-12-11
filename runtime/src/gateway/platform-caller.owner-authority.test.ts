import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toToolDefinitions } from "../agents/pi-tool-definition-adapter.js";
import { runBeforeToolCallHook, wrapToolWithBeforeToolCallHook } from "../agents/pi-tools.before-tool-call.js";
import { resolveSessionOwnerAuthority } from "../agents/session-owner-authority.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { withSessionPassOnMark } from "../agents/tools/policy/inside-session.js";
import { OUTSIDE_TURN_ERROR_CODE, OUTSIDE_TURN_REFUSAL_MESSAGE } from "../agents/tools/policy/outside-turn-gate.js";
import { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest } from "../agents/turn-origin.js";
import { resolveCommandAuthorization } from "../auto-reply/command-auth.js";
import { drainSystemEventsEntry } from "../auto-reply/reply/session-system-events.js";
import type { MsgContext } from "../auto-reply/templating.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resetOutsideAgentTurnLimitForTests } from "../infra/outside-turn-limit.js";
import { resetOutsideWakeLimitForTests } from "../infra/outside-wake-limit.js";
import { resolvePendingWakeOutsideOrigin } from "../infra/sentry-runner.js";
import { enqueueSystemEvent, peekSystemEventEntries, resetSystemEventsForTest } from "../infra/system-events.js";
import { setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { UNKNOWN_TURN_USE_CONTEXT } from "../sessions/turn-use-context.js";
import type { ResolvedGatewayAuth } from "./auth.js";
import { READ_SCOPE, WRITE_SCOPE } from "./method-scopes.js";
import {
  clearPlatformCallerCheckerForTest,
  openPlatformCallerConnection,
  PLATFORM_CALLER_SOURCE_CHANNEL,
  platformCallerProvenanceMayCommand,
  registerPlatformCallerCheckerFor,
} from "./platform-caller.js";
import { flowRunStarterOrigin, gatewayRuntimeParams } from "./player-one-registrations/flowRuntimeGateway.js";
import type { GatewayClient, GatewayRequestContext, RespondFn } from "./server-methods/types.js";

/**
 * End-to-end proof for every entry path a software platform caller (with Use / `operator.write`)
 * can reach (D-1126, plan 01 step 6). Each test runs the REAL entry handler (or real param/origin
 * helper), asserts `senderIsOwner: false` and `origin: "api"`, and feeds the turn into #1081's
 * REAL dispatch gate (`readTurnOrigin` -> `withSessionPassOnMark` -> `holdRunTurnOrigin` ->
 * `runBeforeToolCallHook` / `wrapToolWithBeforeToolCallHook` -> `outside-turn-gate.ts`) to prove
 * owner/non-allowlisted tools (`providers`, `gateway`, `exec`, `read`) are refused with exact code
 * `outside_turn` and exact message `"This isn't available for other people's chats."`.
 */

const state = vi.hoisted(() => ({
  tmpDir: "",
  transcriptPath: "",
  storePath: "",
  hostedChat: false,
  agentCommandCalls: [] as Array<Record<string, unknown>>,
  chatContexts: [] as MsgContext[],
  queuedInputs: [] as Array<Record<string, unknown>>,
  hostedOwnerDeliverCalls: [] as Array<Record<string, unknown>>,
  compactCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock("../commands/agent.js", () => ({
  agentCommand: vi.fn(async (opts: Record<string, unknown>) => {
    state.agentCommandCalls.push(opts);
    return { payloads: [{ text: "ok" }] };
  }),
  agentCommandFromIngress: vi.fn(async (opts: Record<string, unknown>) => {
    state.agentCommandCalls.push(opts);
    return { payloads: [{ text: "ok" }] };
  }),
}));

vi.mock("../auto-reply/dispatch.js", () => ({
  dispatchInboundMessage: vi.fn(
    async (params: {
      ctx: MsgContext;
      dispatcher: {
        sendFinalReply: (p: { text: string }) => boolean;
        markComplete: () => void;
        waitForIdle: () => Promise<void>;
      };
    }) => {
      state.chatContexts.push(params.ctx);
      params.dispatcher.sendFinalReply({ text: "ok" });
      params.dispatcher.markComplete();
      await params.dispatcher.waitForIdle();
      return { ok: true };
    },
  ),
}));

vi.mock("../chat-catalog/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../chat-catalog/store.js")>()),
  recordExternalUserActivity: vi.fn(),
}));

// Software-started sessions carry `messageOrigin: "api"` and `startedBy: "software:product:fold"`.
// `OWNER_SESSION` stays owner-stamped (`ownerAuthority: true`) so both session-ownership refusal
// and defence-in-depth non-owner resolution stay tested.
vi.mock("./session-utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./session-utils.js")>();
  return {
    ...original,
    loadSessionEntry: (rawKey: string) => ({
      cfg: { session: { mainKey: "main" } },
      storePath: state.storePath,
      store: {},
      entry:
        rawKey === "agent:main:software:owner-auth-test"
          ? {
              sessionId: "sess-software-1",
              sessionFile: state.transcriptPath,
              messageOrigin: "api" as const,
              startedBy: "software:product:fold",
              modelProvider: "anthropic",
              model: "claude-x",
              updatedAt: 1,
            }
          : {
              sessionId: "sess-owner-1",
              sessionFile: state.transcriptPath,
              ownerAuthority: true,
              modelProvider: "anthropic",
              model: "claude-x",
              updatedAt: 1,
            },
      canonicalKey: rawKey,
      legacyKey: undefined,
    }),
  };
});

vi.mock("../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/session-origin.js")>()),
  readSessionOrigin: () => "operator",
}));

vi.mock("../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => undefined,
}));

// Active operator voice call on the session: proves HTTP /v1 software callers bypass `hasActiveVoiceCall`.
vi.mock("../voice/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../voice/sessions.js")>()),
  hasActiveVoiceCall: () => true,
}));

vi.mock("../a2a/conversation/admission.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../a2a/conversation/admission.js")>()),
  isA2aHostedChat: () => state.hostedChat,
}));

vi.mock("./session-input-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-input-runtime.js")>()),
  deliverA2aHostedOwnerSessionInput: vi.fn(async (row: Record<string, unknown>) => {
    state.hostedOwnerDeliverCalls.push(row);
    return { deliveryId: "hosted-owner-1", status: "queued" };
  }),
}));

vi.mock("../sessions/chat-attachment-manifest.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureAppendableSession: async () => ({
    agentId: "main",
    sessionId: "sess-owner-1",
    filePath: state.transcriptPath,
    created: false,
    playerOneSessionVersion: 4,
  }),
}));

vi.mock("../plugins/runtime/index.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createPluginRuntime: () => ({
    sessionInput: {
      deliver: async (row: Record<string, unknown>) => {
        state.queuedInputs.push(row);
        return { deliveryId: `delivery-${state.queuedInputs.length}`, status: "queued" };
      },
    },
  }),
}));

vi.mock("../agents/compaction-request.js", () => ({
  requestSessionCompaction: vi.fn(
    async (_req: unknown, deps: { fallback: (episodeId: string) => Promise<unknown> }) => {
      await deps.fallback("ep-software-1");
      return { status: "compacted" };
    },
  ),
  liveSessionCompactionDeps: (own: Record<string, unknown>) => ({ live: true, ...own }),
}));

vi.mock("../agents/pi-embedded.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/pi-embedded.js")>()),
  compactEmbeddedPiSession: vi.fn(async (params: Record<string, unknown>) => {
    state.compactCalls.push(params);
    return { ok: true, compacted: true };
  }),
}));

vi.mock("../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles.js")>()),
  ensureAuthProfileStore: () => ({
    version: 1,
    profiles: { "anthropic:default": { type: "api_key", provider: "anthropic", key: "k" } }, // secret-scan-ok: inert fixture
  }),
}));

vi.mock("../agents/auth-profiles/order.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles/order.js")>()),
  resolveAuthProfileOrder: () => ["anthropic:default"],
}));

vi.mock("../agents/auth-profiles/usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles/usage.js")>()),
  isProfileInCooldown: () => false,
}));

const { handleOpenAiHttpRequest } = await import("./openai-http.js");
const { handleOpenResponsesHttpRequest } = await import("./openresponses-http.js");
const { agentHandlers } = await import("./server-methods/agent.js");
const { chatHandlers } = await import("./server-methods/chat.js");
const { chatAppendHandlers } = await import("./server-methods/chat-append.js");
const { chatCompactHandlers } = await import("./server-methods/chat-compact.js");
const { cronHandlers } = await import("./server-methods/cron.js");

const EXCHANGED_JWT =
  "eyJhbGciOiJSUzI1NiIsInR5cCI6ImF0K2p3dCJ9.eyJzdWIiOiJvcmdhbml6YXRpb246b3JnLTEiLCJhY3QiOnsic3ViIjoicHJvZHVjdDpmb2xkIn19.c2lnbmF0dXJlX2ZpeHR1cmU"; // secret-scan-ok: inert fixture
const GATEWAY_TOKEN = "gw-shared-secret-token"; // secret-scan-ok: inert fixture
const GATEWAY_AUTH: ResolvedGatewayAuth = {
  mode: "token",
  token: GATEWAY_TOKEN,
  allowTailscale: false,
};
const OWNER_SESSION = "agent:main:main";
const NO_CTX = undefined as unknown as Parameters<ReturnType<typeof toToolDefinitions>[number]["execute"]>[4];

let runCounter = 0;

function makeJsonPostReq(
  url: string,
  token: string,
  body: unknown,
  extraHeaders?: Record<string, string>,
): IncomingMessage {
  const payload = JSON.stringify(body);
  const stream = Readable.from([payload]) as unknown as IncomingMessage;
  stream.method = "POST";
  stream.url = url;
  stream.headers = {
    host: "127.0.0.1:18789",
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(payload)),
    ...extraHeaders,
  };
  stream.socket = { remoteAddress: "203.0.113.10" } as IncomingMessage["socket"];
  return stream;
}

function makeRes() {
  const headers = new Map<string, string>();
  let statusCode = 200;
  let body = "";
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
      headers.set(name.toLowerCase(), Array.isArray(value) ? value.join(", ") : String(value));
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase());
    },
    once() {
      return res;
    },
    off() {
      return res;
    },
    on() {
      return res;
    },
    write(chunk: string) {
      body += String(chunk);
      return true;
    },
    end(chunk?: string) {
      if (chunk !== undefined) {
        body += String(chunk);
      }
      ended = true;
    },
    flushHeaders() {},
  } as unknown as ServerResponse;
  return {
    res,
    getStatus: () => statusCode,
    getBody: () => body,
  };
}

function makeSoftwareWsClient(actor = "product:fold"): GatewayClient {
  const conn = openPlatformCallerConnection({
    actor,
    token: EXCHANGED_JWT,
    expiresAtMs: Date.now() + 300_000,
    checker: {
      check: async () => ({ outcome: "allow", actor, expiresAtMs: Date.now() + 300_000 }),
    },
    onExpired: () => {},
  });
  return {
    connect: {
      minProtocol: 3,
      maxProtocol: 3,
      role: "operator",
      scopes: [READ_SCOPE, WRITE_SCOPE],
      client: { id: "cli", mode: "backend", version: "1.0.0", platform: "linux" },
    },
    connId: "software-conn-1",
    internal: {
      platformCaller: conn,
    },
  } as unknown as GatewayClient;
}

function makeGatewayContext(): GatewayRequestContext {
  return {
    broadcast: vi.fn(),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map(),
    chatAbortControllers: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatAbortedRuns: new Map(),
    addChatRun: vi.fn(),
    removeChatRun: vi.fn(),
    dedupe: new Map(),
    registerToolEventRecipient: vi.fn(),
    getSessionEventSubscriberConnIds: () => new Set<string>(),
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() },
  } as unknown as GatewayRequestContext;
}

/**
 * Runs a stubbed owner-only tool through #1081's REAL dispatch gate (`readTurnOrigin` ->
 * `withSessionPassOnMark` -> `holdRunTurnOrigin` -> `wrapToolWithBeforeToolCallHook` ->
 * `toToolDefinitions`), matching `outside-turn-gate.test.ts` and `inside-turn.outside-tools.test.ts`.
 */
async function dispatchOwnerToolForTurn(
  toolName: string,
  turnFacts: Parameters<typeof readTurnOrigin>[0],
): Promise<{
  origin: ReturnType<typeof readTurnOrigin>;
  spy: ReturnType<typeof vi.fn>;
  details?: Record<string, unknown>;
}> {
  const runId = `run-sw-owner-gate-${(runCounter += 1)}`;
  const sessionKey = turnFacts.sessionKey ?? OWNER_SESSION;
  const origin = withSessionPassOnMark(readTurnOrigin(turnFacts), sessionKey);
  holdRunTurnOrigin(runId, origin, sessionKey);
  const spy = vi.fn(async () => ({
    content: [{ type: "text" as const, text: JSON.stringify({ status: "ok", tool: toolName }) }],
    details: { status: "ok", tool: toolName },
  }));
  const tool = {
    name: toolName,
    label: toolName,
    description: `stub ${toolName}`,
    parameters: { type: "object", properties: {} },
    execute: spy,
  } as unknown as AnyAgentTool;
  const wrapped = wrapToolWithBeforeToolCallHook(tool, {
    agentId: "main",
    sessionKey,
    runId,
    enforceOutsideTurnGate: true,
  });
  const def = toToolDefinitions([wrapped])[0];
  const result = (await def.execute("call-1", {}, undefined, undefined, NO_CTX)) as {
    details?: Record<string, unknown>;
  };
  return { origin, spy, details: result?.details };
}

beforeEach(() => {
  vi.clearAllMocks();
  clearPlatformCallerCheckerForTest();
  resetRunTurnOriginsForTest();
  resetSystemEventsForTest();
  state.hostedChat = false;
  state.agentCommandCalls = [];
  state.chatContexts = [];
  state.queuedInputs = [];
  state.hostedOwnerDeliverCalls = [];
  state.compactCalls = [];

  state.tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sw-owner-auth-"));
  state.storePath = path.join(state.tmpDir, "sessions.json");
  state.transcriptPath = path.join(state.tmpDir, "sess-owner-1.jsonl");
  fs.writeFileSync(state.storePath, JSON.stringify({}));
  fs.writeFileSync(
    state.transcriptPath,
    `${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: "sess-owner-1", timestamp: new Date().toISOString(), cwd: state.tmpDir })}\n`,
  );
  setPlayerOneDbPathForTests(path.join(state.tmpDir, "player-one.sqlite"));

  registerPlatformCallerCheckerFor("player-one-cloud", {
    check: async () => ({ outcome: "allow", actor: "product:fold", expiresAtMs: Date.now() + 300_000 }),
  });
});

afterEach(() => {
  clearPlatformCallerCheckerForTest();
  resetRunTurnOriginsForTest();
  resetSystemEventsForTest();
  resetOutsideWakeLimitForTests();
  resetOutsideAgentTurnLimitForTests();
  setPlayerOneDbPathForTests(null);
  if (state.tmpDir) {
    fs.rmSync(state.tmpDir, { recursive: true, force: true });
    state.tmpDir = "";
  }
});

const SOFTWARE_SESSION = "agent:main:software:owner-auth-test";

describe("software platform caller owner authority through #1081 dispatch gate", () => {
  it("POST /v1/chat/completions runs non-owner with origin=api (even during an active voice call) and #1081 refuses owner tools", async () => {
    const sink = makeRes();
    const handled = await handleOpenAiHttpRequest(
      makeJsonPostReq(
        "/v1/chat/completions",
        EXCHANGED_JWT,
        { model: "agent:main", messages: [{ role: "user", content: "change gateway config" }] },
        { "x-player-one-session-key": SOFTWARE_SESSION },
      ),
      sink.res,
      { auth: GATEWAY_AUTH },
    );
    expect(handled).toBe(true);
    expect(sink.getStatus()).toBe(200);
    expect(state.agentCommandCalls).toHaveLength(1);
    const call = state.agentCommandCalls[0];
    expect(call.senderIsOwner).toBe(false);
    expect(call.inputProvenance).toEqual({
      kind: "external_user",
      sourceChannel: "openai-http",
      origin: "api",
      app: { name: "product:fold" },
    });

    const dispatched = await dispatchOwnerToolForTurn("providers", {
      sessionKey: String(call.sessionKey),
      messageChannel: String(call.messageChannel),
      senderIsOwner: Boolean(call.senderIsOwner),
      inputProvenance: call.inputProvenance as InputProvenance,
    });
    expect(dispatched.origin.origin).toBe("api");
    expect(dispatched.spy).not.toHaveBeenCalled();
    expect(dispatched.details?.code).toBe(OUTSIDE_TURN_ERROR_CODE);
    expect(dispatched.details?.error).toBe(OUTSIDE_TURN_REFUSAL_MESSAGE);
  });

  it("POST /v1/responses runs non-owner with origin=api and #1081 refuses owner tools", async () => {
    const sink = makeRes();
    const handled = await handleOpenResponsesHttpRequest(
      makeJsonPostReq(
        "/v1/responses",
        EXCHANGED_JWT,
        { model: "agent:main", input: "change gateway config" },
        { "x-player-one-session-key": SOFTWARE_SESSION },
      ),
      sink.res,
      { auth: GATEWAY_AUTH },
    );
    expect(handled).toBe(true);
    expect(sink.getStatus()).toBe(200);
    expect(state.agentCommandCalls).toHaveLength(1);
    const call = state.agentCommandCalls[0];
    expect(call.senderIsOwner).toBe(false);
    expect(call.inputProvenance).toEqual({
      kind: "external_user",
      sourceChannel: "openresponses-http",
      origin: "api",
      app: { name: "product:fold" },
    });

    const dispatched = await dispatchOwnerToolForTurn("gateway", {
      sessionKey: String(call.sessionKey),
      messageChannel: String(call.messageChannel),
      senderIsOwner: Boolean(call.senderIsOwner),
      inputProvenance: call.inputProvenance as InputProvenance,
    });
    expect(dispatched.origin.origin).toBe("api");
    expect(dispatched.spy).not.toHaveBeenCalled();
    expect(dispatched.details?.code).toBe(OUTSIDE_TURN_ERROR_CODE);
    expect(dispatched.details?.error).toBe(OUTSIDE_TURN_REFUSAL_MESSAGE);
  });

  it("WS agent into a software-started session resolves non-owner with origin=api and #1081 refuses owner tools", async () => {
    const client = makeSoftwareWsClient();
    const respond = vi.fn();
    await agentHandlers.agent({
      params: {
        message: "configure gateway",
        sessionKey: SOFTWARE_SESSION,
        idempotencyKey: "sw-agent-1",
      },
      respond: respond as unknown as RespondFn,
      req: { id: "req-agent-1" } as never,
      client,
      isWebchatConnect: () => false,
      context: makeGatewayContext(),
    });
    // Wait for the fire-and-forget ingress command invocation.
    await vi.waitFor(() => {
      expect(state.agentCommandCalls).toHaveLength(1);
    });
    const call = state.agentCommandCalls[0];
    expect(call.senderIsOwner).toBe(false);
    expect(call.ownerAuthoritySource).toBe("none");
    expect(call.parseInlineDirectives).toBe(false);
    expect(call.inputProvenance).toEqual({
      kind: "external_user",
      sourceChannel: PLATFORM_CALLER_SOURCE_CHANNEL,
      origin: "api",
    });

    // Defence in depth: even if resolveSessionOwnerAuthority is asked about an owner-stamped row,
    // `fromSoftware: true` still returns non-owner.
    expect(
      resolveSessionOwnerAuthority({
        sessionOwnerAuthority: true,
        connection: { scopes: [READ_SCOPE, WRITE_SCOPE], fromSoftware: true },
      }),
    ).toEqual({ isOwner: false, source: "none" });

    const dispatched = await dispatchOwnerToolForTurn("providers", {
      sessionKey: SOFTWARE_SESSION,
      senderIsOwner: Boolean(call.senderIsOwner),
      ownerAuthoritySource: call.ownerAuthoritySource as string | undefined,
      inputProvenance: call.inputProvenance as InputProvenance,
    });
    expect(dispatched.origin.origin).toBe("api");
    expect(dispatched.spy).not.toHaveBeenCalled();
    expect(dispatched.details?.code).toBe(OUTSIDE_TURN_ERROR_CODE);
    expect(dispatched.details?.error).toBe(OUTSIDE_TURN_REFUSAL_MESSAGE);
  });

  it("WS chat.send (and slash commands) into a software-started session stays non-owner with origin=api and #1081 refuses owner tools", async () => {
    const client = makeSoftwareWsClient();
    const respond = vi.fn();
    await chatHandlers["chat.send"]({
      params: {
        sessionKey: SOFTWARE_SESSION,
        message: "/status check",
        idempotencyKey: "sw-chat-send-1",
      },
      respond: respond as unknown as RespondFn,
      req: { id: "req-chat-1" } as never,
      client,
      isWebchatConnect: () => false,
      context: makeGatewayContext(),
    });
    await vi.waitFor(() => {
      expect(state.chatContexts).toHaveLength(1);
    });
    const ctx = state.chatContexts[0];
    expect(ctx.SenderIsSoftware).toBe(true);
    expect(ctx.CommandAuthorized).toBe(false);
    expect(ctx.SessionOwnerAuthority).toBeUndefined();
    expect(ctx.InputProvenance).toEqual({
      kind: "external_user",
      sourceChannel: PLATFORM_CALLER_SOURCE_CHANNEL,
      origin: "api",
    });

    // Run REAL command-auth against wildcard ownerAllowFrom and wildcard commands.allowFrom.
    const auth = resolveCommandAuthorization({
      ctx,
      cfg: {
        commands: {
          ownerAllowFrom: ["*"],
          allowFrom: { "*": ["*"] },
        },
      } as PlayerOneConfig,
      commandAuthorized: Boolean(ctx.CommandAuthorized),
    });
    expect(auth.senderIsOwner).toBe(false);
    expect(auth.ownerAuthoritySource).toBe("none");
    expect(auth.isAuthorizedSender).toBe(false);

    // 1. Standard turn dispatch gate (runId path).
    const dispatched = await dispatchOwnerToolForTurn("providers", {
      sessionKey: OWNER_SESSION,
      messageProvider: ctx.Provider,
      senderIsOwner: auth.senderIsOwner,
      ownerAuthoritySource: auth.ownerAuthoritySource,
      inputProvenance: ctx.InputProvenance,
    });
    expect(dispatched.origin.origin).toBe("api");
    expect(dispatched.spy).not.toHaveBeenCalled();
    expect(dispatched.details?.code).toBe(OUTSIDE_TURN_ERROR_CODE);
    expect(dispatched.details?.error).toBe(OUTSIDE_TURN_REFUSAL_MESSAGE);

    // 2. Direct skill-command dispatch gate (turnOrigin without runId, #1081 S4a pattern).
    const directVerdict = await runBeforeToolCallHook({
      toolName: "exec",
      params: { command: "id" },
      ctx: {
        agentId: "main",
        sessionKey: OWNER_SESSION,
        turnOrigin: dispatched.origin,
        enforceOutsideTurnGate: true,
      },
    });
    expect(directVerdict).toEqual({
      blocked: true,
      code: OUTSIDE_TURN_ERROR_CODE,
      reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
    });
  });

  it("WS chat.appendMessage (startTurn=true) stamps origin=api, bypasses hosted owner door, and #1081 refuses owner tools", async () => {
    const client = makeSoftwareWsClient();
    state.hostedChat = true;
    const respond = vi.fn();
    await chatAppendHandlers["chat.appendMessage"]({
      params: {
        sessionKey: OWNER_SESSION,
        role: "user",
        message: "queued software turn",
        startTurn: true,
        idempotencyKey: "sw-append-1",
      },
      respond: respond as unknown as RespondFn,
      req: { id: "req-append-1" } as never,
      client,
      isWebchatConnect: () => false,
      context: makeGatewayContext(),
    });
    expect(state.hostedOwnerDeliverCalls).toHaveLength(0);
    expect(state.queuedInputs).toHaveLength(1);
    const queuedRow = state.queuedInputs[0] as { input?: { inputProvenance?: InputProvenance } };
    const queuedProvenance = queuedRow.input?.inputProvenance;
    expect(queuedProvenance).toEqual({
      kind: "external_user",
      sourceChannel: PLATFORM_CALLER_SOURCE_CHANNEL,
      origin: "api",
    });

    // When the durable queue later dispatches this row on its write-scoped internal client into an
    // owner-stamped session, external_user suppresses session-stamp and provenance blocks commands.
    const authority = resolveSessionOwnerAuthority({
      sessionOwnerAuthority: true,
      senderIsExternalUser: queuedProvenance?.kind === "external_user",
      connection: { scopes: [WRITE_SCOPE] },
    });
    expect(authority).toEqual({ isOwner: false, source: "none" });
    expect(platformCallerProvenanceMayCommand(queuedProvenance)).toBe(false);

    const dispatched = await dispatchOwnerToolForTurn("providers", {
      sessionKey: OWNER_SESSION,
      senderIsOwner: authority.isOwner,
      ownerAuthoritySource: authority.source,
      inputProvenance: queuedProvenance,
    });
    expect(dispatched.origin.origin).toBe("api");
    expect(dispatched.spy).not.toHaveBeenCalled();
    expect(dispatched.details?.code).toBe(OUTSIDE_TURN_ERROR_CODE);
    expect(dispatched.details?.error).toBe(OUTSIDE_TURN_REFUSAL_MESSAGE);
  });

  it("WS chat.compact runs with senderIsOwner=false and UNKNOWN_TURN_USE_CONTEXT for software callers", async () => {
    const client = makeSoftwareWsClient();
    const respond = vi.fn();
    await chatCompactHandlers["chat.compact"]({
      params: { sessionKey: OWNER_SESSION },
      respond: respond as unknown as RespondFn,
      req: { id: "req-compact-1" } as never,
      client,
      isWebchatConnect: () => false,
      context: makeGatewayContext(),
    });
    expect(state.compactCalls).toHaveLength(1);
    expect(state.compactCalls[0].senderIsOwner).toBe(false);
    expect(state.compactCalls[0].turnContext).toEqual(UNKNOWN_TURN_USE_CONTEXT);

    // Control: operator.admin connection still compacts as the owner.
    const adminClient = {
      connect: { scopes: ["operator.admin"] },
    } as unknown as GatewayClient;
    await chatCompactHandlers["chat.compact"]({
      params: { sessionKey: OWNER_SESSION },
      respond: vi.fn() as unknown as RespondFn,
      req: { id: "req-compact-2" } as never,
      client: adminClient,
      isWebchatConnect: () => false,
      context: makeGatewayContext(),
    });
    expect(state.compactCalls).toHaveLength(2);
    expect(state.compactCalls[1].senderIsOwner).toBe(true);
  });

  it("WS flow.runs.start caps starterOrigin to api so software cannot borrow an operator-built flow's owner flag", async () => {
    const client = makeSoftwareWsClient();
    const runtimeParams = gatewayRuntimeParams({ flowId: "op-flow-1" }, client);
    const starterOrigin = flowRunStarterOrigin(runtimeParams);
    expect(starterOrigin).toBe("api");

    const dispatched = await dispatchOwnerToolForTurn("providers", {
      sessionKey: OWNER_SESSION,
      senderIsOwner: false,
      inputProvenance: {
        kind: "internal_system",
        sourceChannel: "flow",
        origin: starterOrigin ?? undefined,
      },
    });
    expect(dispatched.origin.origin).toBe("api");
    expect(dispatched.spy).not.toHaveBeenCalled();
    expect(dispatched.details?.code).toBe(OUTSIDE_TURN_ERROR_CODE);
    expect(dispatched.details?.error).toBe(OUTSIDE_TURN_REFUSAL_MESSAGE);
  });

  it("WS wake stamps origin=api so the woken heartbeat turn does not inherit main's operator origin", async () => {
    const client = makeSoftwareWsClient();
    const wakeSpy = vi.fn(() => ({ ok: true }));
    const respond = vi.fn();
    await cronHandlers.wake({
      params: { mode: "now", text: "software wake" },
      respond: respond as unknown as RespondFn,
      req: { id: "req-wake-1" } as never,
      client,
      isWebchatConnect: () => false,
      context: { ...makeGatewayContext(), cron: { wake: wakeSpy } } as unknown as GatewayRequestContext,
    });
    expect(wakeSpy).toHaveBeenCalledWith({ mode: "now", text: "software wake", origin: "api" });

    // Simulate sentry-runner's heartbeat InputProvenance carrying that outside wake origin.
    const dispatched = await dispatchOwnerToolForTurn("providers", {
      sessionKey: OWNER_SESSION,
      trigger: "heartbeat",
      senderIsOwner: false,
      inputProvenance: {
        kind: "internal_system",
        sourceChannel: "heartbeat",
        sourceTool: "sentry.heartbeat",
        origin: "api",
      },
    });
    expect(dispatched.origin.origin).toBe("api");
    expect(dispatched.spy).not.toHaveBeenCalled();
    expect(dispatched.details?.code).toBe(OUTSIDE_TURN_ERROR_CODE);
    expect(dispatched.details?.error).toBe(OUTSIDE_TURN_REFUSAL_MESSAGE);
  });

  it("software wake mode=now is limited to once per actor per 5 min and downgrades over-limit calls to next-sentry", async () => {
    const actorA = makeSoftwareWsClient("instance:caller-a");
    const actorB = makeSoftwareWsClient("instance:caller-b");
    const wakeSpy = vi.fn(() => ({ ok: true }));
    const ctx = { ...makeGatewayContext(), cron: { wake: wakeSpy } } as unknown as GatewayRequestContext;

    await cronHandlers.wake({
      params: { mode: "now", text: "first from a" },
      respond: vi.fn() as unknown as RespondFn,
      req: { id: "req-wake-a1" } as never,
      client: actorA,
      isWebchatConnect: () => false,
      context: ctx,
    });
    await cronHandlers.wake({
      params: { mode: "now", text: "second from a" },
      respond: vi.fn() as unknown as RespondFn,
      req: { id: "req-wake-a2" } as never,
      client: actorA,
      isWebchatConnect: () => false,
      context: ctx,
    });
    await cronHandlers.wake({
      params: { mode: "now", text: "first from b" },
      respond: vi.fn() as unknown as RespondFn,
      req: { id: "req-wake-b1" } as never,
      client: actorB,
      isWebchatConnect: () => false,
      context: ctx,
    });

    expect(wakeSpy).toHaveBeenNthCalledWith(1, { mode: "now", text: "first from a", origin: "api" });
    expect(wakeSpy).toHaveBeenNthCalledWith(2, { mode: "next-sentry", text: "second from a", origin: "api" });
    expect(wakeSpy).toHaveBeenNthCalledWith(3, { mode: "now", text: "first from b", origin: "api" });
  });

  it("software wake stays out of an operator turn's inside drain and renders System (untrusted): in its own outside drain", async () => {
    const swClient = makeSoftwareWsClient();
    const wakeEvents: Array<{ text: string; origin?: "api" | "operator" }> = [];
    const wakeCtx = {
      ...makeGatewayContext(),
      cron: {
        wake: (opts: { mode: "now" | "next-sentry"; text: string; origin?: "api" | "operator" }) => {
          wakeEvents.push({ text: opts.text, origin: opts.origin });
          enqueueSystemEvent(opts.text, {
            sessionKey: OWNER_SESSION,
            ...(opts.origin ? { origin: opts.origin } : { runAuthority: "owner" as const }),
          });
          return { ok: true };
        },
      },
    } as unknown as GatewayRequestContext;

    await cronHandlers.wake({
      params: { mode: "next-sentry", text: "software line 1\nsoftware line 2" },
      respond: vi.fn() as unknown as RespondFn,
      req: { id: "req-wake-sw" } as never,
      client: swClient,
      isWebchatConnect: () => false,
      context: wakeCtx,
    });

    // Operator's own chat.send in main drains inside events only: never sees the software wake.
    const drainedForOperatorTurn = await drainSystemEventsEntry({
      cfg: {} as PlayerOneConfig,
      sessionKey: OWNER_SESSION,
      isMainSession: true,
      isNewSession: false,
      originClass: "inside",
    });
    expect(drainedForOperatorTurn).toBeUndefined();
    expect(peekSystemEventEntries(OWNER_SESSION, { originClass: "outside" })).toHaveLength(1);

    // The separate outside-events turn drains outside events and renders every sub-line untrusted.
    const drainedForOutsideTurn = await drainSystemEventsEntry({
      cfg: {} as PlayerOneConfig,
      sessionKey: OWNER_SESSION,
      isMainSession: true,
      isNewSession: false,
      originClass: "outside",
    });
    expect(drainedForOutsideTurn).toBeDefined();
    const lines = drainedForOutsideTurn!.text.split("\n");
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line.startsWith("System (untrusted): ")).toBe(true);
      expect(line.startsWith("System: ")).toBe(false);
    }
    expect(drainedForOutsideTurn!.text).toContain("software line 1");
    expect(drainedForOutsideTurn!.text).toContain("software line 2");

    // Control: operator's own wake (no outside origin) drains into an inside turn as trusted System: lines.
    const operatorClient = {
      connect: {
        minProtocol: 3,
        maxProtocol: 3,
        role: "operator",
        scopes: ["operator.admin", READ_SCOPE, WRITE_SCOPE],
        client: { id: "player-one-control-ui", mode: "ui", version: "1", platform: "web" },
      },
      connId: "operator-conn-1",
    } as unknown as GatewayClient;
    await cronHandlers.wake({
      params: { mode: "next-sentry", text: "operator wake note" },
      respond: vi.fn() as unknown as RespondFn,
      req: { id: "req-wake-op" } as never,
      client: operatorClient,
      isWebchatConnect: () => true,
      context: wakeCtx,
    });
    expect(wakeEvents.at(-1)?.origin).toBeUndefined();
    const drainedOperatorWake = await drainSystemEventsEntry({
      cfg: {} as PlayerOneConfig,
      sessionKey: OWNER_SESSION,
      isMainSession: true,
      isNewSession: false,
      originClass: "inside",
    });
    expect(drainedOperatorWake?.text).toMatch(/^System: \[[^\]]+\] operator wake note$/);
  });

  it("exec-completion heartbeat with a pending software wake keeps the operator's exec completion inside and drains the software wake in its own outside turn", async () => {
    // Queue both an operator exec completion event and a software wake (origin=api).
    enqueueSystemEvent("Exec finished (session-1, code 0) :: build ok", {
      sessionKey: OWNER_SESSION,
      origin: "operator",
    });
    enqueueSystemEvent("software payload during exec wake", {
      sessionKey: OWNER_SESSION,
      origin: "api",
    });

    // Inside exec-completion turn drains inside events only and keeps operator origin + owner tools.
    const insideDrained = await drainSystemEventsEntry({
      cfg: {} as PlayerOneConfig,
      sessionKey: OWNER_SESSION,
      isMainSession: true,
      isNewSession: false,
      originClass: "inside",
    });
    expect(insideDrained).toBeDefined();
    expect(insideDrained!.text).toContain("System: ");
    expect(insideDrained!.text).toContain("Exec finished");
    expect(insideDrained!.text).not.toContain("software payload during exec wake");

    const insideDispatched = await dispatchOwnerToolForTurn("providers", {
      sessionKey: OWNER_SESSION,
      messageProvider: "exec-event",
      senderIsOwner: false,
      inputProvenance: {
        kind: "internal_system",
        sourceChannel: "exec-event",
        sourceTool: "sentry.exec_event",
      },
    });
    expect(insideDispatched.origin.origin).toBe("operator");
    expect(insideDispatched.spy).toHaveBeenCalledOnce();

    // Outside wake stays queued, resolves origin=api, renders untrusted, and #1081 refuses owner tools.
    const pendingOutside = peekSystemEventEntries(OWNER_SESSION, { originClass: "outside" });
    const outsideOrigin = resolvePendingWakeOutsideOrigin(pendingOutside);
    expect(outsideOrigin).toBe("api");

    const outsideDrained = await drainSystemEventsEntry({
      cfg: {} as PlayerOneConfig,
      sessionKey: OWNER_SESSION,
      isMainSession: true,
      isNewSession: false,
      originClass: "outside",
    });
    expect(outsideDrained).toBeDefined();
    expect(outsideDrained!.text).toContain("System (untrusted): ");
    expect(outsideDrained!.text).toContain("software payload during exec wake");

    const outsideDispatched = await dispatchOwnerToolForTurn("providers", {
      sessionKey: OWNER_SESSION,
      trigger: "heartbeat",
      senderIsOwner: false,
      inputProvenance: {
        kind: "internal_system",
        sourceChannel: "outside-events",
        sourceTool: "sentry.outside_events",
        origin: outsideOrigin,
      },
    });
    expect(outsideDispatched.origin.origin).toBe("api");
    expect(outsideDispatched.spy).not.toHaveBeenCalled();
    expect(outsideDispatched.details?.code).toBe(OUTSIDE_TURN_ERROR_CODE);
    expect(outsideDispatched.details?.error).toBe(OUTSIDE_TURN_REFUSAL_MESSAGE);
  });
});
