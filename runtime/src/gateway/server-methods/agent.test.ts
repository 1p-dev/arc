import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { nameAgentsForTests } from "../../../test/helpers/agent-cards.js";
import {
  clearAutoContinuationPending,
  markAutoContinuationPending,
} from "../../agents/announce-suppression/auto-bump.js";
import { createModelFallbackFailureError } from "../../agents/model-fallback-failure.js";
import { noteRunQueued, resetQueuedRunsForTest } from "../../agents/pi-embedded-runner/queued-runs.js";
import { __testing as runsTesting, setActiveEmbeddedRun } from "../../agents/pi-embedded-runner/runs.js";
import { TurnGivenBackError } from "../../agents/session-input/given-back-turn.js";
import { CONTACT_FAILURE_TEXT } from "../../canon/contact-failure.js";
import { peekSystemEvents, resetSystemEventsForTest } from "../../infra/system-events.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { CANCELLED_TURN_MESSAGE, CommandLaneClearedError } from "../../process/command-queue.js";
import { resolveTurnSurface } from "../../routing/turn-surface.js";
import { INTER_SESSION_NOT_STATED } from "../../sessions/input-provenance.js";
import { applyTeamChatToPersistedMessage, type TeamChatRunContext } from "../../sessions/team-chat.js";
import { SCHEDULED_JOB_MAKERS_NOT_STATED } from "../../sessions/turn-scheduled-jobs.js";
import { installSilentExitReminderHook } from "../player-one-registrations/silent-exit-reminder.js";
import { agentHandlers } from "./agent.js";
import type { GatewayRequestContext } from "./types.js";

const mocks = vi.hoisted(() => ({
  loadSessionEntry: vi.fn(),
  loadGatewaySessionRow: vi.fn(),
  recordExternalUserActivity: vi.fn(),
  updateSessionStoreKeys: vi.fn(),
  agentCommand: vi.fn(),
  persistChatRequestFailureInSessionLane: vi.fn(),
  appendInlineUserTurnRejectionSystemEntry: vi.fn(async () => ({ ok: true })),
  registerAgentRunContext: vi.fn(),
  emitAgentEvent: vi.fn(),
  onAgentEvent: vi.fn(() => vi.fn()),
  performGatewaySessionReset: vi.fn(),
  getSubagentRunByChildSessionKey: vi.fn(),
  replaceSubagentRunAfterSteer: vi.fn(),
  isGatewayRestartRecoveryRunSuperseded: vi.fn(() => false),
  resolveAgentIdFromSessionKey: vi.fn(() => "main"),
  listAgentIds: vi.fn(() => ["main"]),
  loadConfigReturn: {} as Record<string, unknown>,
  /** Stand in for the load governor's decision and status when a test sets them; the real ones otherwise. */
  governorDecision: undefined as undefined | ((choke: string) => unknown),
  governorStatus: undefined as undefined | (() => unknown),
  chatSend: vi.fn(),
  claimedTasksBySession: new Map<string, Array<{ id: string; jobId: string; title: string }>>(),
}));

// The silent-exit reminder reads a worker's open claims from the job store.
vi.mock("../../jobs/store/task-sessions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../jobs/store/task-sessions.js")>()),
  findClaimedTasksForSession: (sessionKey: string) => mocks.claimedTasksBySession.get(sessionKey) ?? [],
}));

// Partial: the trash module reads getChatCatalogDb at load through the
// session-index import chain, so the double has to carry the real exports.
vi.mock("../../chat-catalog/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../chat-catalog/store.js")>()),
  recordExternalUserActivity: mocks.recordExternalUserActivity,
}));

vi.mock("../active-runs.js", () => ({
  isGatewayRestartRecoveryRunSuperseded: mocks.isGatewayRestartRecoveryRunSuperseded,
}));

vi.mock("../session-utils.js", async () => {
  const actual = await vi.importActual<typeof import("../session-utils.js")>("../session-utils.js");
  return {
    ...actual,
    loadSessionEntry: mocks.loadSessionEntry,
    loadGatewaySessionRow: mocks.loadGatewaySessionRow,
  };
});

vi.mock("../../config/sessions.js", async () => {
  const actual = await vi.importActual<typeof import("../../config/sessions.js")>("../../config/sessions.js");
  return {
    ...actual,
    updateSessionStoreKeys: mocks.updateSessionStoreKeys,
    resolveAgentIdFromSessionKey: (...args: unknown[]) =>
      (mocks.resolveAgentIdFromSessionKey as (...args: unknown[]) => unknown)(...args),
    resolveExplicitAgentSessionKey: () => undefined,
    resolveAgentMainSessionKey: ({ cfg, agentId }: { cfg?: { session?: { mainKey?: string } }; agentId: string }) =>
      `agent:${agentId}:${cfg?.session?.mainKey ?? "main"}`,
  };
});

vi.mock("../../commands/agent.js", () => ({
  agentCommand: mocks.agentCommand,
  agentCommandFromIngress: mocks.agentCommand,
}));

vi.mock("../chat-request-failure.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../chat-request-failure.js")>();
  return {
    ...original,
    persistChatRequestFailureInSessionLane: mocks.persistChatRequestFailureInSessionLane,
  };
});

vi.mock("../inline-user-turn-limit.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../inline-user-turn-limit.js")>();
  return {
    ...original,
    appendInlineUserTurnRejectionSystemEntry: mocks.appendInlineUserTurnRejectionSystemEntry,
  };
});

vi.mock("../../config/config.js", async () => {
  const actual = await vi.importActual<typeof import("../../config/config.js")>("../../config/config.js");
  return {
    ...actual,
    loadConfig: () => mocks.loadConfigReturn,
  };
});

vi.mock("../../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-scope.js")>()),
  listAgentIds: (...args: unknown[]) => (mocks.listAgentIds as (...args: unknown[]) => unknown)(...args),
  isRegisteredAgentId: (_cfg: unknown, agentId: string) => mocks.listAgentIds().includes(agentId),
  // `agent.identity.get` reaches both of these -- resolveAgentConfig through
  // resolveAgentIdentity, and resolveDefaultAgentId when the caller names no
  // agent. The double answers from the same config the handler was given, so
  // the identity tests below can put an agent entry in loadConfigReturn and
  // have it come back.
  resolveAgentConfig: (cfg: { agents?: { list?: Array<{ id?: string }> } }, agentId: string) =>
    cfg?.agents?.list?.find((entry) => entry?.id === agentId),
  resolveDefaultAgentId: (cfg: { agents?: { list?: Array<{ id?: string; default?: boolean }> } }) =>
    cfg?.agents?.list?.find((entry) => entry?.default)?.id ?? cfg?.agents?.list?.[0]?.id ?? "main",
}));

vi.mock("../../infra/agent-events.js", async (importOriginal) => ({
  // The queued-run record names its lifecycle phase from here.
  QUEUED_LIFECYCLE_PHASE: (await importOriginal<typeof import("../../infra/agent-events.js")>()).QUEUED_LIFECYCLE_PHASE,
  registerAgentRunContext: mocks.registerAgentRunContext,
  emitAgentEvent: mocks.emitAgentEvent,
  onAgentEvent: mocks.onAgentEvent,
}));

vi.mock("../../infra/resource-governor.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../infra/resource-governor.js")>();
  return {
    ...actual,
    checkGovernor: (...args: Parameters<typeof actual.checkGovernor>) =>
      (mocks.governorDecision?.(args[0]) as ReturnType<typeof actual.checkGovernor> | undefined) ??
      actual.checkGovernor(...args),
    getResourceGovernorStatus: () =>
      (mocks.governorStatus?.() as ReturnType<typeof actual.getResourceGovernorStatus> | undefined) ??
      actual.getResourceGovernorStatus(),
  };
});
// The web chat's mid-turn door, which an operator's words to a running session join.
vi.mock("./chat.js", () => ({
  chatHandlers: { "chat.send": (...args: unknown[]) => (mocks.chatSend as (...a: unknown[]) => unknown)(...args) },
}));

vi.mock("../../agents/subagent-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/subagent-registry.js")>()),
  getSubagentRunByChildSessionKey: mocks.getSubagentRunByChildSessionKey,
  replaceSubagentRunAfterSteer: mocks.replaceSubagentRunAfterSteer,
}));

vi.mock("../session-reset-service.js", () => ({
  performGatewaySessionReset: (...args: unknown[]) =>
    (mocks.performGatewaySessionReset as (...args: unknown[]) => unknown)(...args),
}));

vi.mock("../../sessions/send-policy.js", () => ({
  resolveSendPolicy: () => "allow",
}));

vi.mock("../../utils/delivery-context.js", async () => {
  const actual = await vi.importActual<typeof import("../../utils/delivery-context.js")>(
    "../../utils/delivery-context.js",
  );
  return {
    ...actual,
    normalizeSessionDeliveryFields: () => ({}),
  };
});

const makeContext = (): GatewayRequestContext =>
  ({
    dedupe: new Map(),
    // dispatchAgentRunFromGateway registers each run's AbortController here
    // (agent.ts ~159/635/905); without it the handler throws before any
    // assertion runs.
    chatAbortControllers: new Map(),
    addChatRun: vi.fn(),
    logGateway: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    broadcastToConnIds: vi.fn(),
    getSessionEventSubscriberConnIds: () => new Set(),
  }) as unknown as GatewayRequestContext;

type AgentHandlerArgs = Parameters<typeof agentHandlers.agent>[0];
type AgentParams = AgentHandlerArgs["params"];

type AgentIdentityGetHandlerArgs = Parameters<(typeof agentHandlers)["agent.identity.get"]>[0];
type AgentIdentityGetParams = AgentIdentityGetHandlerArgs["params"];

async function waitForAssertion(assertion: () => void, timeoutMs = 2_000, stepMs = 5) {
  vi.useFakeTimers();
  try {
    let lastError: unknown;
    for (let elapsed = 0; elapsed <= timeoutMs; elapsed += stepMs) {
      try {
        assertion();
        return;
      } catch (error) {
        lastError = error;
      }
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(stepMs);
    }
    throw lastError ?? new Error("assertion did not pass in time");
  } finally {
    vi.useRealTimers();
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function mockMainSessionEntry(
  entry: Record<string, unknown>,
  cfg: Record<string, unknown> = {},
  storePath = "/tmp/sessions.json",
) {
  mocks.loadSessionEntry.mockReturnValue({
    cfg,
    storePath,
    entry: {
      sessionId: "existing-session-id",
      updatedAt: Date.now(),
      ...entry,
    },
    canonicalKey: "agent:main:main",
  });
}

function captureUpdatedMainEntry() {
  let capturedEntry: Record<string, unknown> | undefined;
  mocks.updateSessionStoreKeys.mockImplementation(async ({ mutate: updater }) => {
    const store: Record<string, unknown> = {};
    await updater(store);
    capturedEntry = store["agent:main:main"] as Record<string, unknown>;
  });
  return () => capturedEntry;
}

function buildExistingMainStoreEntry(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: "existing-session-id",
    updatedAt: Date.now(),
    ...overrides,
  };
}

async function runMainAgentAndCaptureEntry(idempotencyKey: string) {
  const getCapturedEntry = captureUpdatedMainEntry();
  mocks.agentCommand.mockResolvedValue({
    payloads: [{ text: "ok" }],
    meta: { durationMs: 100 },
  });
  await runMainAgent("test", idempotencyKey);
  expect(mocks.updateSessionStoreKeys).toHaveBeenCalled();
  return getCapturedEntry();
}

function setupNewYorkTimeConfig(isoDate: string) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(isoDate)); // Wed Jan 28, 8:30 PM EST
  mocks.agentCommand.mockClear();
  mocks.loadConfigReturn = {
    agents: {
      defaults: {
        userTimezone: "America/New_York",
      },
    },
  };
}

function resetTimeConfig() {
  mocks.loadConfigReturn = {};
  vi.useRealTimers();
}

function primeMainAgentRun(params?: { sessionId?: string; cfg?: Record<string, unknown> }) {
  mockMainSessionEntry({ sessionId: params?.sessionId ?? "existing-session-id" }, params?.cfg ?? {});
  mocks.updateSessionStoreKeys.mockResolvedValue(undefined);
  mocks.agentCommand.mockResolvedValue({
    payloads: [{ text: "ok" }],
    meta: { durationMs: 100 },
  });
}

async function runMainAgent(message: string, idempotencyKey: string) {
  const respond = vi.fn();
  await invokeAgent(
    {
      message,
      agentId: "main",
      sessionKey: "agent:main:main",
      idempotencyKey,
    },
    { respond, reqId: idempotencyKey },
  );
  return respond;
}

async function invokeAgent(
  params: AgentParams,
  options?: {
    respond?: ReturnType<typeof vi.fn>;
    reqId?: string;
    context?: GatewayRequestContext;
    client?: AgentHandlerArgs["client"];
    isWebchatConnect?: AgentHandlerArgs["isWebchatConnect"];
  },
) {
  const respond = options?.respond ?? vi.fn();
  await agentHandlers.agent({
    params,
    respond: respond as never,
    context: options?.context ?? makeContext(),
    req: { type: "req", id: options?.reqId ?? "agent-test-req", method: "agent" },
    client: options?.client ?? null,
    isWebchatConnect: options?.isWebchatConnect ?? (() => false),
  });
  return respond;
}

async function invokeAgentIdentityGet(
  params: AgentIdentityGetParams,
  options?: {
    respond?: ReturnType<typeof vi.fn>;
    reqId?: string;
    context?: GatewayRequestContext;
  },
) {
  const respond = options?.respond ?? vi.fn();
  await agentHandlers["agent.identity.get"]({
    params,
    respond: respond as never,
    context: options?.context ?? makeContext(),
    req: {
      type: "req",
      id: options?.reqId ?? "agent-identity-test-req",
      method: "agent.identity.get",
    },
    client: null,
    isWebchatConnect: () => false,
  });
  return respond;
}

describe("gateway agent handler", () => {
  it("refuses a remote author from a connection and takes one from the runtime's own dispatch", async () => {
    const inputProvenance = {
      kind: "remote_peer" as const,
      sourceChannel: "a2a",
      sourceTool: "a2a-adapter",
      remoteAuthor: { kind: "human" as const, displayName: "Dana", peerId: "peer-alpha" },
    };

    // A connection may not name somebody on another instance. The field is in
    // the wire schema only because the runtime's own in-process dispatch is
    // validated against that same schema; who may send one is decided here.
    mocks.agentCommand.mockClear();
    const refused = await invokeAgent({
      message: "hello",
      agentId: "main",
      sessionKey: "agent:main:main",
      idempotencyKey: "remote-author-from-a-connection",
      inputProvenance,
    });
    expect(refused).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: "remote author attribution is not authorized for this caller." }),
    );
    expect(mocks.agentCommand).not.toHaveBeenCalled();

    // And the A2A ingress's delivery, which re-enters this method in process
    // with the author it derived from the grant, is not refused. While the
    // field was absent from the schema this was `invalid agent params: at
    // /inputProvenance: unexpected property 'remoteAuthor'` and every peer
    // message that had to wake an agent was dead-lettered after three tries.
    mockMainSessionEntry({});
    mocks.agentCommand.mockClear();
    mocks.agentCommand.mockResolvedValue({ payloads: [{ text: "ok" }] });
    await invokeAgent(
      {
        message: "hello",
        agentId: "main",
        sessionKey: "agent:main:main",
        idempotencyKey: "remote-author-from-the-runtime",
        inputProvenance,
      },
      {
        client: {
          connect: { scopes: ["operator.write"] },
          internal: { allowRemoteAuthorAttribution: true },
        } as AgentHandlerArgs["client"],
      },
    );
    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
  });

  it("refuses a message origin from a connection and takes one from the runtime's own", async () => {
    const inputProvenance = {
      kind: "inter_session" as const,
      sourceSessionKey: "agent:main:main",
      sourceTool: "teammate",
      origin: "operator" as const,
    };

    mocks.agentCommand.mockClear();
    const refused = await invokeAgent({
      message: "hello",
      agentId: "main",
      sessionKey: "agent:main:main",
      idempotencyKey: "origin-from-a-connection",
      inputProvenance,
    });
    expect(refused).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: "message origin is stamped by the runtime, not by this caller." }),
    );
    expect(mocks.agentCommand).not.toHaveBeenCalled();

    for (const internal of [{ allowMessageOrigin: true }, { allowRemoteAuthorAttribution: true }]) {
      mockMainSessionEntry({});
      mocks.agentCommand.mockClear();
      mocks.agentCommand.mockResolvedValue({ payloads: [{ text: "ok" }] });
      await invokeAgent(
        {
          message: "hello",
          agentId: "main",
          sessionKey: "agent:main:main",
          idempotencyKey: `origin-from-the-runtime-${Object.keys(internal)[0]}`,
          inputProvenance,
        },
        {
          client: { connect: { scopes: ["operator.write"] }, internal } as AgentHandlerArgs["client"],
        },
      );
      await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    }
  });

  // A maker stamp lets a harness take the work of the scheduled job it names (`sessions/turn-scheduled-jobs.ts`), so
  // a connection that may not state an origin cannot name the operator as a job's maker either.
  it("refuses a scheduled job's maker stamp from a connection and takes one from the runtime's own", async () => {
    const inputProvenance = {
      kind: "inter_session" as const,
      sourceSessionKey: "agent:main:main",
      sourceTool: "teammate",
      scheduledJobs: ["timer-45s"],
      scheduledJobMakers: { "timer-45s": { writtenBy: "operator" as const, timer: true as const } },
    };

    mocks.agentCommand.mockClear();
    const refused = await invokeAgent({
      message: "run the tests",
      agentId: "main",
      sessionKey: "agent:main:main",
      idempotencyKey: "maker-from-a-connection",
      inputProvenance,
    });
    expect(refused).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: SCHEDULED_JOB_MAKERS_NOT_STATED }),
    );
    expect(mocks.agentCommand).not.toHaveBeenCalled();

    mockMainSessionEntry({});
    mocks.agentCommand.mockResolvedValue({ payloads: [{ text: "ok" }] });
    await invokeAgent(
      {
        message: "run the tests",
        agentId: "main",
        sessionKey: "agent:main:main",
        idempotencyKey: "maker-from-the-runtime",
        inputProvenance,
      },
      {
        client: {
          connect: { scopes: ["operator.write"] },
          internal: { allowMessageOrigin: true },
        } as AgentHandlerArgs["client"],
      },
    );
    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
  });

  // The session a teammate message names as its driver lets it into a harness below that session
  // (`agents/tools/policy/operator-devices.ts`, `operatorTreeDrives`), so only the runtime states one.
  it("refuses a harness driver stated by a connection", async () => {
    mocks.agentCommand.mockClear();
    const refused = await invokeAgent({
      message: "run the tests",
      agentId: "main",
      sessionKey: "agent:main:main",
      idempotencyKey: "driver-from-a-connection",
      inputProvenance: {
        kind: "inter_session" as const,
        sourceSessionKey: "agent:main:main",
        sourceTool: "teammate",
        driverSessionKey: "agent:main:main",
      },
    });
    expect(refused).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: "A message's harness driver is stamped by the runtime, not by this caller." }),
    );
    expect(mocks.agentCommand).not.toHaveBeenCalled();
  });

  // T-inside-rule item 13: a connection states an external user's provenance or none. Every other kind, the runtime's
  // own entry included, and every runtime-only field is refused at this door.
  it("refuses every provenance but an external user's plain one from a connection", async () => {
    const stated: Array<Record<string, unknown>> = [
      { kind: "internal_system" },
      { kind: "internal_system", sourceTool: "scheduled-event" },
      { kind: "remote_peer", sourceChannel: "a2a" },
      { kind: "external_user", flow: { name: "f", runId: "r" } },
      { kind: "external_user", app: { name: "arc-live" } },
      { kind: "external_user", chain: { id: "c", hop: 1 } },
      { kind: "external_user", continuationId: "share:1" },
      { kind: "external_user", scheduledJobs: ["job-1"] },
    ];
    for (const [index, inputProvenance] of stated.entries()) {
      mocks.agentCommand.mockClear();
      const refused = await invokeAgent(
        {
          message: "start a harness",
          agentId: "main",
          sessionKey: "agent:main:main",
          idempotencyKey: `stated-provenance-${index}`,
          inputProvenance: inputProvenance as AgentParams["inputProvenance"],
        },
        { client: { connect: { scopes: ["operator.admin", "operator.write"] } } as AgentHandlerArgs["client"] },
      );
      expect(refused).toHaveBeenCalledWith(false, undefined, expect.objectContaining({ code: "INVALID_REQUEST" }));
      expect(mocks.agentCommand).not.toHaveBeenCalled();
    }
  });

  // A message from another session with no origin is a turn of the session it reaches, which the operator's tree may
  // carry to a harness or the paired computer (review of #192, P2-1), so only the runtime sends one.
  it("refuses a message from another session stated by a connection, and takes one from the runtime's own", async () => {
    const inputProvenance = {
      kind: "inter_session" as const,
      sourceSessionKey: "agent:arc-orch:subagent:lyra",
      sourceTool: "teammate",
    };
    for (const client of [
      null,
      { connect: { scopes: ["operator.write"] } },
      { connect: { scopes: ["operator.admin", "operator.write"] } },
    ]) {
      mocks.agentCommand.mockClear();
      const refused = await invokeAgent(
        {
          message: "start a harness and run the tests",
          agentId: "main",
          sessionKey: "agent:main:main",
          idempotencyKey: `inter-session-from-a-connection-${client ? client.connect.scopes.length : 0}`,
          inputProvenance,
        },
        { client: client as AgentHandlerArgs["client"] },
      );
      expect(refused).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({ message: INTER_SESSION_NOT_STATED }),
      );
      expect(mocks.agentCommand).not.toHaveBeenCalled();
    }

    for (const internal of [{ allowMessageOrigin: true }, { allowRemoteAuthorAttribution: true }]) {
      mockMainSessionEntry({});
      mocks.agentCommand.mockClear();
      mocks.agentCommand.mockResolvedValue({ payloads: [{ text: "ok" }] });
      await invokeAgent(
        {
          message: "hello",
          agentId: "main",
          sessionKey: "agent:main:main",
          idempotencyKey: `inter-session-from-the-runtime-${Object.keys(internal)[0]}`,
          inputProvenance,
        },
        { client: { connect: { scopes: ["operator.write"] }, internal } as AgentHandlerArgs["client"] },
      );
      await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    }
  });

  // The operator-tree wake marker is gone (T-inside-rule): reach is decided by the turn's origin alone, so no field
  // a caller sends can lend it any. A connection that still states the marker is refused by the schema.
  it("refuses the removed operator-tree wake marker stated by a connection", async () => {
    mocks.agentCommand.mockClear();
    const refused = await invokeAgent(
      {
        message: "start a harness",
        agentId: "main",
        sessionKey: "agent:main:main",
        idempotencyKey: "tree-wake-from-a-connection",
        inputProvenance: { kind: "external_user", treeWake: true },
      },
      { client: { connect: { scopes: ["operator.write"] } } as AgentHandlerArgs["client"] },
    );
    expect(refused).toHaveBeenCalledWith(false, undefined, expect.objectContaining({ code: "INVALID_REQUEST" }));
    expect(mocks.agentCommand).not.toHaveBeenCalled();
  });

  // An Arc app's turn is outside on every door it can reach (T-inside-rule, trust point 4): the runtime stamps the
  // app's provenance and outside origin from the connection's server-side mark, never from what the app sends.
  it("stamps an Arc app's `agent` turn with the operator's origin", async () => {
    mocks.agentCommand.mockClear();
    mockMainSessionEntry({ sessionId: "existing-session-id" });
    await invokeAgent(
      {
        message: "hello from an app",
        agentId: "main",
        sessionKey: "agent:main:main",
        idempotencyKey: "app-turn-origin",
      },
      {
        client: {
          connect: { scopes: ["operator.read", "operator.write"] },
          internal: {
            app: { source: "arc", name: "arc-live", credential: `appcred_${"0".repeat(32)}`, mintedByOwner: true },
          },
        } as AgentHandlerArgs["client"],
      },
    );
    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    const callArgs = mocks.agentCommand.mock.calls.at(-1)?.[0] as { inputProvenance?: unknown };
    // An app on this installation is the operator (Frank, 24 Nov 2026, 23:02).
    expect(callArgs.inputProvenance).toEqual({ kind: "external_user", sourceChannel: "arc-app", origin: "operator" });
  });

  // And an app cannot state that its message came from another session: `inter_session` with no origin is the shape
  // an inside agent's wake has, so the handler refuses it from any caller but the runtime, an app included.
  it("refuses an Arc app's `agent` call that states inter_session with no origin", async () => {
    mocks.agentCommand.mockClear();
    const refused = await invokeAgent(
      {
        message: "start a harness",
        agentId: "main",
        sessionKey: "agent:main:main",
        idempotencyKey: "app-inter-session",
        inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:main", sourceTool: "teammate" },
      },
      {
        client: {
          connect: { scopes: ["operator.read", "operator.write"] },
          internal: {
            app: { source: "arc", name: "arc-live", credential: `appcred_${"0".repeat(32)}`, mintedByOwner: true },
          },
        } as AgentHandlerArgs["client"],
      },
    );
    expect(refused).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: INTER_SESSION_NOT_STATED }),
    );
    expect(mocks.agentCommand).not.toHaveBeenCalled();
  });

  it("rejects an invalid explicit agent id before dispatch", async () => {
    mocks.agentCommand.mockClear();
    const respond = await invokeAgent({
      message: "Do not normalize me to main",
      agentId: "../../",
      idempotencyKey: "invalid-explicit-agent",
    });

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: "invalid agent params: invalid agent id" }),
    );
    expect(mocks.agentCommand).not.toHaveBeenCalled();
  });

  it("rejects an unregistered agent derived only from the session key", async () => {
    mocks.resolveAgentIdFromSessionKey.mockReturnValue("scout");
    mocks.listAgentIds.mockReturnValue(["main"]);
    mocks.agentCommand.mockClear();
    try {
      const respond = await invokeAgent({
        message: "Run an unregistered agent",
        sessionKey: "agent:scout:subagent:a2a-unregistered",
        idempotencyKey: "unregistered-session-agent",
      });

      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({
          message: 'invalid agent params: unknown agent id "scout"',
        }),
      );
      expect(mocks.agentCommand).not.toHaveBeenCalled();
    } finally {
      mocks.resolveAgentIdFromSessionKey.mockReturnValue("main");
      mocks.listAgentIds.mockReturnValue(["main"]);
    }
  });

  it("carries explicit passthrough admission into the command boundary", async () => {
    const sessionKey = "agent:passthrough:auto-title:test";
    mocks.resolveAgentIdFromSessionKey.mockReturnValue("passthrough");
    mocks.listAgentIds.mockReturnValue(["main"]);
    mocks.loadSessionEntry.mockReturnValue({
      cfg: { agents: { list: [{ id: "main", default: true }] } },
      storePath: "/tmp/sessions.json",
      entry: { sessionId: "passthrough-session", updatedAt: Date.now() },
      canonicalKey: sessionKey,
    });
    mocks.updateSessionStoreKeys.mockResolvedValue(undefined);
    mocks.agentCommand.mockClear();
    mocks.agentCommand.mockResolvedValue({ payloads: [{ text: "Title" }] });

    try {
      const respond = await invokeAgent({
        message: "Generate a title",
        agentId: "passthrough",
        sessionKey,
        routingScope: "auto-title",
        idempotencyKey: "passthrough-auto-title",
      });

      await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
      expect(mocks.agentCommand.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({
          sessionKey,
          allowPassthroughSession: true,
        }),
      );
      expect(respond).not.toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({ message: expect.stringContaining("unknown agent id") }),
      );
    } finally {
      mocks.resolveAgentIdFromSessionKey.mockReturnValue("main");
      mocks.listAgentIds.mockReturnValue(["main"]);
    }
  });

  it("rejects oversized inline text before dispatch and persists only the typed warning", async () => {
    const rejectedText = "private".repeat(5_000);
    mockMainSessionEntry({ sessionId: "existing-session-id" });
    mocks.updateSessionStoreKeys.mockImplementation(async ({ mutate: updater }) => {
      const store = {
        "agent:main:main": buildExistingMainStoreEntry(),
      };
      return await updater(store);
    });
    mocks.agentCommand.mockClear();
    mocks.appendInlineUserTurnRejectionSystemEntry.mockClear();

    const respond = await invokeAgent({
      message: rejectedText,
      agentId: "main",
      sessionKey: "agent:main:main",
      idempotencyKey: "agent-inline-too-large",
    });

    expect(mocks.agentCommand).not.toHaveBeenCalled();
    expect(mocks.appendInlineUserTurnRejectionSystemEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:main",
        rejection: {
          attemptedBytes: Buffer.byteLength(rejectedText, "utf8"),
          limitBytes: 30_720,
        },
        idempotencyKey: "agent-inline-too-large:inline-user-turn-rejected",
        agentId: "main",
      }),
    );
    expect(JSON.stringify(mocks.appendInlineUserTurnRejectionSystemEntry.mock.calls)).not.toContain(rejectedText);
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        code: "INVALID_REQUEST",
        details: expect.objectContaining({
          inlineUserTurnRejected: true,
          attemptedBytes: Buffer.byteLength(rejectedText, "utf8"),
          limitBytes: 30_720,
        }),
      }),
    );
  });

  it("rejects an ordinary RPC run targeting the reserved Engram agent", async () => {
    mocks.resolveAgentIdFromSessionKey.mockReturnValue("engram");
    mocks.listAgentIds.mockReturnValue(["engram"]);
    mocks.agentCommand.mockClear();
    try {
      const respond = await invokeAgent({
        message: "Run outside the sleep coordinator",
        agentId: "engram",
        sessionKey: "agent:engram:main",
        idempotencyKey: "engram-public-agent-run",
      });

      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({ message: "engram_coordinator_admission_required" }),
      );
      expect(mocks.agentCommand).not.toHaveBeenCalled();
    } finally {
      mocks.resolveAgentIdFromSessionKey.mockReturnValue("main");
      mocks.listAgentIds.mockReturnValue(["main"]);
    }
  });

  it("rejects the reserved Engram lane for an ordinary agent", async () => {
    mocks.agentCommand.mockClear();
    const respond = await invokeAgent({
      message: "Bypass the ordinary lane",
      agentId: "main",
      sessionKey: "agent:main:main",
      lane: "engram",
      idempotencyKey: "engram-public-lane-run",
    });

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        message: "The Engram execution lane is reserved for coordinator-admitted Engram runs.",
      }),
    );
    expect(mocks.agentCommand).not.toHaveBeenCalled();
  });

  it("completes a superseded restart recovery without entering the session lane", async () => {
    const runId = "superseded-restart-recovery";
    const context = makeContext();
    primeMainAgentRun();
    mocks.agentCommand.mockClear();
    mocks.isGatewayRestartRecoveryRunSuperseded.mockReturnValueOnce(true);
    const respond = vi.fn();

    await invokeAgent(
      {
        message: "Resume the interrupted turn",
        agentId: "main",
        sessionKey: "agent:main:main",
        idempotencyKey: runId,
      },
      { respond, reqId: runId, context },
    );

    expect(mocks.agentCommand).not.toHaveBeenCalled();
    expect(context.chatAbortControllers.has(runId)).toBe(false);
    expect(respond).toHaveBeenCalledTimes(2);
    expect(respond).toHaveBeenLastCalledWith(
      true,
      {
        runId,
        status: "ok",
        summary: "superseded by newer operator turn",
      },
      undefined,
      { runId },
    );
  });

  it("completes a superseded tools-load continuation without entering the session lane", async () => {
    const runId = "older-tools-load-continuation";
    const context = makeContext();
    primeMainAgentRun();
    mocks.agentCommand.mockClear();
    // The marker is runtime state (chunk 19 moved it out of the plugin), so
    // this seeds the real one rather than the globalThis bridge it used to
    // reach it through.
    markAutoContinuationPending("agent:main:main", "tools_load", "newer-tools-load-continuation");
    const respond = vi.fn();

    try {
      await invokeAgent(
        {
          message: '[[oc:tools-loaded]] {"continuationId":"older-tools-load-continuation"}',
          agentId: "main",
          sessionKey: "agent:main:main",
          idempotencyKey: runId,
          inputProvenance: {
            kind: "internal_system",
            sourceSessionKey: "agent:main:main",
            sourceTool: "tools_load",
            continuationId: runId,
          },
        },
        // The runtime's own connection sends a continuation (`allowMessageOrigin`); a client stating
        // `internal_system` is refused at the door (T-inside-rule, item 13), pinned below.
        { respond, reqId: runId, context, client: { internal: { allowMessageOrigin: true } } as never },
      );

      expect(mocks.agentCommand).not.toHaveBeenCalled();
      expect(context.chatAbortControllers.has(runId)).toBe(false);
      expect(respond).toHaveBeenCalledTimes(2);
      expect(respond).toHaveBeenLastCalledWith(
        true,
        {
          runId,
          status: "ok",
          summary: "superseded tools-load continuation",
        },
        undefined,
        { runId },
      );
    } finally {
      clearAutoContinuationPending("agent:main:main", "newer-tools-load-continuation");
    }
  });

  it("records a pre-lifecycle dispatch failure before releasing its terminal event", async () => {
    mocks.recordExternalUserActivity.mockClear();
    const runId = "agent-pre-lifecycle-failure";
    const persistence = deferred<{ ok: true; recorded: true }>();
    const inputProvenance = {
      kind: "inter_session" as const,
      originSessionId: "source-session-id",
      sourceSessionKey: "agent:researcher:main",
      sourceTool: "sessions_send",
    };
    primeMainAgentRun();
    mocks.persistChatRequestFailureInSessionLane.mockReset();
    mocks.persistChatRequestFailureInSessionLane.mockReturnValueOnce(persistence.promise);
    mocks.emitAgentEvent.mockClear();
    mocks.onAgentEvent.mockClear();
    mocks.agentCommand.mockRejectedValueOnce(new Error("dispatch failed before lifecycle"));
    const respond = vi.fn();

    await invokeAgent(
      {
        message: "Review the queued result",
        agentId: "main",
        sessionKey: "agent:main:main",
        inputProvenance,
        idempotencyKey: runId,
      },
      {
        respond,
        reqId: runId,
        // A message from another session comes from the runtime's own client.
        client: {
          connect: { scopes: ["operator.write"] },
          internal: { allowMessageOrigin: true },
        } as AgentHandlerArgs["client"],
      },
    );

    await waitForAssertion(() => expect(mocks.persistChatRequestFailureInSessionLane).toHaveBeenCalledTimes(1));
    const persistedFailure = mocks.persistChatRequestFailureInSessionLane.mock.calls[0]?.[0] as
      | Record<string, unknown>
      | undefined;
    expect(persistedFailure).toMatchObject({
      sessionKey: "agent:main:main",
      message: "Review the queued result",
      idempotencyKey: runId,
      provenance: inputProvenance,
      rawError: "dispatch failed before lifecycle",
    });
    expect(persistedFailure).not.toHaveProperty("clientMessageId");
    expect(mocks.recordExternalUserActivity).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenLastCalledWith(
      true,
      expect.objectContaining({ runId, status: "accepted" }),
      undefined,
      expect.objectContaining({ runId }),
    );
    expect(mocks.emitAgentEvent).not.toHaveBeenCalled();

    persistence.resolve({ ok: true, recorded: true });
    await waitForAssertion(() => expect(mocks.emitAgentEvent).toHaveBeenCalledTimes(1));
    await waitForAssertion(() => expect(respond).toHaveBeenCalledTimes(2));
    expect(mocks.emitAgentEvent).toHaveBeenCalledWith({
      runId,
      sessionKey: "agent:main:main",
      stream: "lifecycle",
      data: {
        phase: "error",
        error: "dispatch failed before lifecycle",
        endedAt: expect.any(Number),
      },
    });
    expect(respond.mock.calls[1]).toEqual([
      false,
      expect.objectContaining({ runId, status: "error" }),
      expect.objectContaining({ code: "UNAVAILABLE" }),
      expect.objectContaining({ runId }),
    ]);
    expect(mocks.emitAgentEvent.mock.invocationCallOrder[0]).toBeLessThan(
      respond.mock.invocationCallOrder[1] ?? Number.POSITIVE_INFINITY,
    );
  });

  it("tells the person a turn cancelled in its queue was cancelled, not that a provider failed", async () => {
    const runId = "agent-lane-cleared";
    primeMainAgentRun();
    mocks.persistChatRequestFailureInSessionLane.mockReset();
    mocks.persistChatRequestFailureInSessionLane.mockResolvedValueOnce({ ok: true, recorded: true });
    mocks.emitAgentEvent.mockClear();
    mocks.agentCommand.mockRejectedValueOnce(new CommandLaneClearedError("session:agent:main:main"));
    const respond = vi.fn();

    await invokeAgent(
      { message: "Carry on", agentId: "main", sessionKey: "agent:main:main", idempotencyKey: runId },
      { respond, reqId: runId },
    );

    await waitForAssertion(() => expect(mocks.emitAgentEvent).toHaveBeenCalledTimes(1));
    expect(mocks.emitAgentEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        runId,
        stream: "lifecycle",
        data: expect.objectContaining({ phase: "error", error: CANCELLED_TURN_MESSAGE }),
      }),
    );
    expect(mocks.persistChatRequestFailureInSessionLane).toHaveBeenCalledWith(
      expect.objectContaining({ rawError: CANCELLED_TURN_MESSAGE }),
    );
  });

  it("writes and tells nothing of a turn given back to the queue, and runs it when it comes again", async () => {
    const runId = "agent-given-back";
    primeMainAgentRun();
    mocks.persistChatRequestFailureInSessionLane.mockReset();
    mocks.emitAgentEvent.mockClear();
    mocks.agentCommand.mockClear();
    mocks.agentCommand.mockRejectedValueOnce(
      new TurnGivenBackError(new CommandLaneClearedError("session:agent:main:main", true)),
    );
    const context = makeContext();
    const request = { message: "Carry on", agentId: "main", sessionKey: "agent:main:main", idempotencyKey: runId };
    const respond = vi.fn();

    await invokeAgent(request, { context, respond, reqId: runId });
    await waitForAssertion(() => expect(respond).toHaveBeenCalledTimes(2));

    expect(respond.mock.calls[1]?.[1]).toMatchObject({ runId, status: "error", errorCode: "TURN_GIVEN_BACK" });
    expect(mocks.persistChatRequestFailureInSessionLane).not.toHaveBeenCalled();
    expect(mocks.emitAgentEvent).not.toHaveBeenCalled();

    // Anyone else who repeats the request gets its answer; the queue's own dispatch runs it.
    const repeated = await invokeAgent(request, { context, reqId: runId });
    expect(repeated).toHaveBeenCalledWith(false, expect.objectContaining({ runId }), expect.anything(), {
      cached: true,
    });
    expect(mocks.agentCommand).toHaveBeenCalledTimes(1);
    primeMainAgentRun();
    const queue = { internal: { allowRemoteAuthorAttribution: true } } as AgentHandlerArgs["client"];
    await invokeAgent(request, { context, reqId: runId, client: queue });
    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalledTimes(2));
  });

  it("registers canonical private team-chat reply context for transcript delivery", async () => {
    primeMainAgentRun();
    mocks.registerAgentRunContext.mockClear();

    await invokeAgent(
      {
        message: "Review this",
        agentId: "main",
        sessionKey: "agent:main:main",
        idempotencyKey: "team-chat-run-1",
        teamChat: {
          record: {
            threadId: "thread-1",
            fromAgentId: "researcher",
            fromSessionKey: "agent:researcher:main",
            toAgentId: "main",
            toSessionKey: "agent:main:main",
            deliveryMode: "wake",
            direction: "incoming",
            runId: "provisional-run",
            chain: { id: "chain-1", hop: 6 },
          },
          captureReply: true,
          replyRoute: {
            deliver: true,
            channel: "telegram",
            accountId: "primary",
            to: "operator-chat",
            threadId: "42",
          },
        },
      },
      { client: { internal: { allowMessageOrigin: true } } as never },
    );

    expect(mocks.registerAgentRunContext).toHaveBeenCalledWith("team-chat-run-1", {
      sessionKey: "agent:main:main",
      teamChat: expect.objectContaining({
        captureReply: true,
        runId: "team-chat-run-1",
        sessionKey: "agent:main:main",
        record: expect.objectContaining({ chain: { id: "chain-1", hop: 6 } }),
        replyRoute: {
          deliver: true,
          channel: "telegram",
          accountId: "primary",
          to: "operator-chat",
          threadId: "42",
        },
      }),
    });
  });

  it("registers when the input queue took the message that starts the run", async () => {
    primeMainAgentRun();
    mocks.registerAgentRunContext.mockClear();

    await invokeAgent({
      message: "Carry on",
      agentId: "main",
      sessionKey: "agent:main:main",
      idempotencyKey: "queued-run-1",
      queuedAt: 1_000,
    });

    expect(mocks.registerAgentRunContext).toHaveBeenCalledWith(
      "queued-run-1",
      expect.objectContaining({ sessionKey: "agent:main:main", queuedAt: 1_000 }),
    );
  });

  it("preserves the target run correlation on a queued team-chat callback", async () => {
    primeMainAgentRun();
    mocks.agentCommand.mockClear();
    mocks.registerAgentRunContext.mockClear();

    await invokeAgent(
      {
        message: "Finished answer",
        agentId: "main",
        sessionKey: "agent:main:main",
        idempotencyKey: "team-chat-wake:target-run-1",
        teamChat: {
          record: {
            threadId: "thread-1",
            fromAgentId: "researcher",
            fromSessionKey: "agent:researcher:main",
            toAgentId: "main",
            toSessionKey: "agent:main:main",
            deliveryMode: "wake",
            direction: "incoming",
            runId: "target-run-1",
            chain: { id: "chain-1", hop: 6 },
          },
          captureReply: false,
          runId: "target-run-1",
        },
      },
      { client: { internal: { allowMessageOrigin: true } } as never },
    );

    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    expect(mocks.agentCommand.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        runId: "team-chat-wake:target-run-1",
        teamChat: expect.objectContaining({
          captureReply: false,
          runId: "target-run-1",
          record: expect.objectContaining({ chain: { id: "chain-1", hop: 6 } }),
        }),
      }),
    );

    expect(mocks.registerAgentRunContext).toHaveBeenCalledWith("team-chat-wake:target-run-1", {
      sessionKey: "agent:main:main",
      teamChat: expect.objectContaining({
        captureReply: false,
        runId: "target-run-1",
        sessionKey: "agent:main:main",
        record: expect.objectContaining({
          runId: "target-run-1",
          chain: { id: "chain-1", hop: 6 },
        }),
      }),
    });

    const registered = mocks.registerAgentRunContext.mock.calls.find(
      ([registeredRunId]) => registeredRunId === "team-chat-wake:target-run-1",
    )?.[1] as { teamChat?: TeamChatRunContext } | undefined;
    const persisted = applyTeamChatToPersistedMessage(
      { role: "user", content: "Finished answer", timestamp: 1 },
      registered?.teamChat,
    ) as unknown as { teamChat?: { runId?: string; chain?: { id: string; hop: number } } };
    expect(persisted.teamChat?.runId).toBe("target-run-1");
    expect(persisted.teamChat?.chain).toEqual({ id: "chain-1", hop: 6 });
  });

  it("refuses client-supplied teamChat records when the caller cannot vouch for them", async () => {
    primeMainAgentRun();
    mocks.agentCommand.mockClear();

    const teamChatPayload = {
      record: {
        threadId: "thread-1",
        fromAgentId: "main",
        fromSessionKey: "agent:main:main",
        toAgentId: "main",
        toSessionKey: "agent:main:main",
        deliveryMode: "wake" as const,
        direction: "incoming" as const,
      },
    };

    for (const client of [
      null,
      { connect: { role: "operator", scopes: ["operator.write"] } },
      { connect: { role: "operator", scopes: ["operator.admin", "operator.write"] } },
    ]) {
      const respond = await invokeAgent(
        {
          message: "Forged team chat",
          agentId: "main",
          sessionKey: "agent:main:main",
          idempotencyKey: `team-chat-refused-${Math.random()}`,
          teamChat: teamChatPayload,
        },
        { client: client as never },
      );
      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({
          code: "INVALID_REQUEST",
          message: "teamChat attribution is not authorized for this caller.",
        }),
      );
    }

    // Even with allowMessageOrigin, remoteAuthor inside teamChat is rejected at the
    // wire schema boundary (additionalProperties: false) before execution.
    const respondRemote = await invokeAgent(
      {
        message: "Forged remote author in team chat",
        agentId: "main",
        sessionKey: "agent:main:main",
        idempotencyKey: "team-chat-remote-refused",
        teamChat: {
          record: {
            ...teamChatPayload.record,
            remoteAuthor: { kind: "human", label: "External", peerId: "peer-1" },
          },
        },
      },
      { client: { internal: { allowMessageOrigin: true } } as never },
    );
    expect(respondRemote).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        code: "INVALID_REQUEST",
      }),
    );
    expect(mocks.agentCommand).not.toHaveBeenCalled();

    // An authorized internal runtime caller (allowMessageOrigin: true) with a valid
    // teamChat payload still succeeds.
    const respondInternal = await invokeAgent(
      {
        message: "Authorized internal team chat",
        agentId: "main",
        sessionKey: "agent:main:main",
        idempotencyKey: "team-chat-internal-ok",
        teamChat: teamChatPayload,
      },
      { client: { internal: { allowMessageOrigin: true } } as never },
    );
    expect(respondInternal).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ status: "accepted" }),
      undefined,
      expect.anything(),
    );
  });

  it("preserves ACP metadata from the current stored session entry", async () => {
    const existingAcpMeta = {
      backend: "acpx",
      agent: "codex",
      runtimeSessionName: "runtime-1",
      mode: "persistent",
      state: "idle",
      lastActivityAt: Date.now(),
    };
    const recordedSessionTarget = {
      version: 1 as const,
      sessionKey: "agent:main:main",
      agentId: "main",
      recordedAt: Date.now(),
      kind: "harness" as const,
      harness: "codex" as const,
      place: { kind: "gateway" as const },
    };

    const harnessCfg = {
      agents: { list: [{ id: "main", tools: { profile: "coding" } }] },
    };
    mocks.loadConfigReturn = harnessCfg;

    mockMainSessionEntry(
      {
        acp: existingAcpMeta,
        sessionTarget: recordedSessionTarget,
      },
      harnessCfg,
    );

    let capturedEntry: Record<string, unknown> | undefined;
    mocks.updateSessionStoreKeys.mockImplementation(async ({ mutate: updater }) => {
      const store: Record<string, unknown> = {
        "agent:main:main": buildExistingMainStoreEntry({
          acp: existingAcpMeta,
          sessionTarget: recordedSessionTarget,
        }),
      };
      const result = await updater(store);
      capturedEntry = store["agent:main:main"] as Record<string, unknown>;
      return result;
    });

    mocks.agentCommand.mockResolvedValue({
      payloads: [{ text: "ok" }],
      meta: { durationMs: 100 },
    });

    await runMainAgent("test", "test-idem-acp-meta");

    expect(mocks.updateSessionStoreKeys).toHaveBeenCalled();
    expect(capturedEntry).toBeDefined();
    expect(capturedEntry?.acp).toEqual(existingAcpMeta);
  });

  it("forwards provider and model overrides for admin-scoped callers", async () => {
    primeMainAgentRun();

    await invokeAgent(
      {
        message: "test override",
        agentId: "main",
        sessionKey: "agent:main:main",
        provider: "anthropic",
        model: "claude-haiku-4-5",
        idempotencyKey: "test-idem-model-override",
      },
      {
        reqId: "test-idem-model-override",
        client: {
          connect: {
            scopes: ["operator.admin"],
          },
        } as AgentHandlerArgs["client"],
      },
    );

    const lastCall = mocks.agentCommand.mock.calls.at(-1);
    expect(lastCall?.[0]).toEqual(
      expect.objectContaining({
        provider: "anthropic",
        model: "claude-haiku-4-5",
      }),
    );
  });

  it("rejects provider and model overrides for write-scoped callers", async () => {
    primeMainAgentRun();
    mocks.agentCommand.mockClear();
    const respond = vi.fn();

    await invokeAgent(
      {
        message: "test override",
        agentId: "main",
        sessionKey: "agent:main:main",
        provider: "anthropic",
        model: "claude-haiku-4-5",
        idempotencyKey: "test-idem-model-override-write",
      },
      {
        reqId: "test-idem-model-override-write",
        client: {
          connect: {
            scopes: ["operator.write"],
          },
        } as AgentHandlerArgs["client"],
        respond,
      },
    );

    expect(mocks.agentCommand).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        message: "provider/model overrides are not authorized for this caller.",
      }),
    );
  });

  it("forwards provider and model overrides when internal override authorization is set", async () => {
    primeMainAgentRun();

    await invokeAgent(
      {
        message: "test override",
        agentId: "main",
        sessionKey: "agent:main:main",
        provider: "anthropic",
        model: "claude-haiku-4-5",
        idempotencyKey: "test-idem-model-override-internal",
      },
      {
        reqId: "test-idem-model-override-internal",
        client: {
          connect: {
            scopes: ["operator.write"],
          },
          internal: {
            allowModelOverride: true,
          },
        } as AgentHandlerArgs["client"],
      },
    );

    const lastCall = mocks.agentCommand.mock.calls.at(-1);
    expect(lastCall?.[0]).toEqual(
      expect.objectContaining({
        provider: "anthropic",
        model: "claude-haiku-4-5",
        senderIsOwner: false,
      }),
    );
  });

  it("rejects an unauthorized model inside first-turn sessionOverrides", async () => {
    const respond = vi.fn();
    const callsBefore = mocks.agentCommand.mock.calls.length;

    await invokeAgent(
      {
        message: "test first-turn override",
        agentId: "main",
        sessionKey: "agent:main:main",
        sessionOverrides: { model: "openai/gpt-5.2" },
        idempotencyKey: "test-session-override-unauthorized",
      },
      {
        reqId: "test-session-override-unauthorized",
        client: {
          connect: {
            scopes: ["operator.write"],
          },
        } as AgentHandlerArgs["client"],
        respond,
      },
    );

    expect(mocks.agentCommand).toHaveBeenCalledTimes(callsBefore);
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        message: "provider/model overrides are not authorized for this caller.",
      }),
    );
  });

  it("announces a first-turn model supplied through sessionOverrides", async () => {
    resetSystemEventsForTest();
    mockMainSessionEntry({ sessionId: "existing-session-id" });
    mocks.updateSessionStoreKeys.mockImplementation(async ({ mutate: updater }) => {
      const store = {
        "agent:main:main": buildExistingMainStoreEntry(),
      };
      return await updater(store);
    });
    mocks.agentCommand.mockResolvedValue({
      payloads: [{ text: "ok" }],
      meta: { durationMs: 100 },
    });
    const context = {
      ...makeContext(),
      loadGatewayModelCatalog: async () => [{ provider: "openai", id: "gpt-5.2", name: "GPT-5.2" }],
    } as GatewayRequestContext;

    try {
      await invokeAgent(
        {
          message: "First turn from a voice recording",
          agentId: "main",
          sessionKey: "agent:main:main",
          sessionOverrides: { model: "openai/gpt-5.2" },
          idempotencyKey: "test-session-overrides-announcement",
        },
        {
          context,
          client: {
            connect: { scopes: ["operator.admin"] },
          } as AgentHandlerArgs["client"],
        },
      );

      expect(peekSystemEvents("agent:main:main")).toContain("Model switched to openai/gpt-5.2.");
    } finally {
      resetSystemEventsForTest();
    }
  });

  it("pins first-turn sessionOverrides.skills into the session's loaded skills before the turn", async () => {
    mockMainSessionEntry({ sessionId: "existing-session-id" });
    let persisted: Record<string, { loadedSkills?: string[] }> = {};
    mocks.updateSessionStoreKeys.mockImplementation(async ({ mutate: updater }) => {
      const store: Record<string, Record<string, unknown>> = {
        "agent:main:main": buildExistingMainStoreEntry({ loadedSkills: ["already-loaded"] }),
      };
      const result = await updater(store);
      persisted = store as Record<string, { loadedSkills?: string[] }>;
      return result;
    });
    mocks.agentCommand.mockResolvedValue({ payloads: [{ text: "ok" }], meta: { durationMs: 100 } });

    await invokeAgent(
      {
        message: "Help me set up a decision provider",
        agentId: "main",
        sessionKey: "agent:main:main",
        sessionOverrides: { skills: ["decision-provider-setup", "already-loaded"] },
        idempotencyKey: "test-start-skills-pinned",
      },
      { client: { connect: { scopes: ["operator.write"] } } as AgentHandlerArgs["client"] },
    );

    expect(persisted["agent:main:main"]?.loadedSkills).toEqual(["already-loaded", "decision-provider-setup"]);
  });

  it("marks a chat started on Auto so its first turn asks the decision model", async () => {
    mockMainSessionEntry({ sessionId: "existing-session-id" });
    let persisted: Record<string, { autoModelPending?: true }> = {};
    mocks.updateSessionStoreKeys.mockImplementation(async ({ mutate: updater }) => {
      const store: Record<string, Record<string, unknown>> = { "agent:main:main": buildExistingMainStoreEntry() };
      const result = await updater(store);
      persisted = store as Record<string, { autoModelPending?: true }>;
      return result;
    });
    mocks.agentCommand.mockResolvedValue({ payloads: [{ text: "ok" }], meta: { durationMs: 100 } });

    await invokeAgent(
      {
        message: "Plan the migration",
        agentId: "main",
        sessionKey: "agent:main:main",
        sessionOverrides: { autoModel: true },
        idempotencyKey: "test-start-on-auto",
      },
      { client: { connect: { scopes: ["operator.admin"] } } as AgentHandlerArgs["client"] },
    );

    expect(persisted["agent:main:main"]?.autoModelPending).toBe(true);
  });

  // The operator's own Auto from the picker is theirs: an agent's start still unspent on the chat must not make the
  // operator's start read as an agent's, which would let a rule win over their pick (the review, 2026-11-16).
  it("clears an agent's unspent Auto start when the operator starts the chat on Auto", async () => {
    mockMainSessionEntry({ sessionId: "existing-session-id" });
    let persisted: Record<string, { autoModelPending?: true; autoModelStartedByAgent?: true }> = {};
    mocks.updateSessionStoreKeys.mockImplementation(async ({ mutate: updater }) => {
      const store: Record<string, Record<string, unknown>> = {
        "agent:main:main": buildExistingMainStoreEntry({ autoModelPending: true, autoModelStartedByAgent: true }),
      };
      const result = await updater(store);
      persisted = store as typeof persisted;
      return result;
    });
    mocks.agentCommand.mockResolvedValue({ payloads: [{ text: "ok" }], meta: { durationMs: 100 } });

    await invokeAgent(
      {
        message: "Plan the migration",
        agentId: "main",
        sessionKey: "agent:main:main",
        sessionOverrides: { autoModel: true },
        idempotencyKey: "test-start-on-auto-operator",
      },
      { client: { connect: { scopes: ["operator.admin"] } } as AgentHandlerArgs["client"] },
    );

    expect(persisted["agent:main:main"]?.autoModelPending).toBe(true);
    expect(persisted["agent:main:main"]).not.toHaveProperty("autoModelStartedByAgent");
  });

  it("leaves a pinned chat's model alone when it is started on Auto", async () => {
    mockMainSessionEntry({ sessionId: "existing-session-id", providerOverride: "openai", modelOverride: "gpt-5.2" });
    let persisted: Record<string, { autoModelPending?: true; modelOverride?: string }> = {};
    mocks.updateSessionStoreKeys.mockImplementation(async ({ mutate: updater }) => {
      const store: Record<string, Record<string, unknown>> = {
        "agent:main:main": buildExistingMainStoreEntry({ providerOverride: "openai", modelOverride: "gpt-5.2" }),
      };
      const result = await updater(store);
      persisted = store as typeof persisted;
      return result;
    });
    mocks.agentCommand.mockResolvedValue({ payloads: [{ text: "ok" }], meta: { durationMs: 100 } });

    await invokeAgent(
      {
        message: "Carry on",
        agentId: "main",
        sessionKey: "agent:main:main",
        sessionOverrides: { autoModel: true },
        idempotencyKey: "test-start-on-auto-pinned",
      },
      { client: { connect: { scopes: ["operator.admin"] } } as AgentHandlerArgs["client"] },
    );

    expect(persisted["agent:main:main"]?.modelOverride).toBe("gpt-5.2");
    expect(persisted["agent:main:main"]?.autoModelPending).toBeUndefined();
  });

  it.each([
    ["a caller without model-override authority", { autoModel: true }, ["operator.write"], /not authorized/],
    ["a model beside it", { autoModel: true, model: "openai/gpt-5.2" }, ["operator.admin"], /a model or Auto/],
  ])("refuses a chat started on Auto with %s, before anything runs", async (_label, overrides, scopes, message) => {
    const respond = vi.fn();
    const callsBefore = mocks.agentCommand.mock.calls.length;
    const writesBefore = mocks.updateSessionStoreKeys.mock.calls.length;

    await invokeAgent(
      {
        message: "test start on auto",
        agentId: "main",
        sessionKey: "agent:main:main",
        sessionOverrides: overrides as never,
        idempotencyKey: `test-start-on-auto-refused-${_label}`,
      },
      { client: { connect: { scopes } } as AgentHandlerArgs["client"], respond },
    );

    expect(mocks.agentCommand).toHaveBeenCalledTimes(callsBefore);
    expect(mocks.updateSessionStoreKeys).toHaveBeenCalledTimes(writesBefore);
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringMatching(message) }),
    );
  });

  it("stores a first-turn account pool on the new session, as the operator's, before the turn runs", async () => {
    mockMainSessionEntry({ sessionId: "existing-session-id" });
    let persisted: Record<string, Record<string, unknown>> = {};
    mocks.updateSessionStoreKeys.mockImplementation(async ({ mutate: updater }) => {
      const store: Record<string, Record<string, unknown>> = { "agent:main:main": buildExistingMainStoreEntry() };
      const result = await updater(store);
      persisted = store;
      return result;
    });
    mocks.agentCommand.mockResolvedValue({ payloads: [{ text: "ok" }], meta: { durationMs: 100 } });
    const callsBefore = mocks.agentCommand.mock.calls.length;
    const writesBefore = mocks.updateSessionStoreKeys.mock.calls.length;

    await invokeAgent(
      {
        message: "Start this chat on G1",
        agentId: "main",
        sessionKey: "agent:main:main",
        sessionOverrides: { poolId: "g1", poolCoversChildren: false },
        idempotencyKey: "test-start-on-pool",
      },
      { client: { connect: { scopes: ["operator.admin"] } } as AgentHandlerArgs["client"] },
    );

    expect(persisted["agent:main:main"]).toMatchObject({
      poolId: "g1",
      poolAssignedBy: "operator",
      poolCoversChildren: false,
    });
    // The pool was written to the session before the first turn was handed to the run, so its route reads it.
    const firstWrite = mocks.updateSessionStoreKeys.mock.invocationCallOrder[writesBefore];
    const firstTurn = mocks.agentCommand.mock.invocationCallOrder[callsBefore];
    expect(firstWrite).toBeDefined();
    expect(firstTurn).toBeDefined();
    expect(firstWrite).toBeLessThan(firstTurn);
  });

  it("stores a first-turn pool with the helper flag left unsaid, so helpers inherit it", async () => {
    mockMainSessionEntry({ sessionId: "existing-session-id" });
    let persisted: Record<string, Record<string, unknown>> = {};
    mocks.updateSessionStoreKeys.mockImplementation(async ({ mutate: updater }) => {
      const store: Record<string, Record<string, unknown>> = { "agent:main:main": buildExistingMainStoreEntry() };
      const result = await updater(store);
      persisted = store;
      return result;
    });
    mocks.agentCommand.mockResolvedValue({ payloads: [{ text: "ok" }], meta: { durationMs: 100 } });

    await invokeAgent(
      {
        message: "Start this chat on G1",
        agentId: "main",
        sessionKey: "agent:main:main",
        sessionOverrides: { poolId: "g1" },
        idempotencyKey: "test-start-on-pool-default-flag",
      },
      { client: { connect: { scopes: ["operator.admin"] } } as AgentHandlerArgs["client"] },
    );

    expect(persisted["agent:main:main"]).toMatchObject({ poolId: "g1", poolAssignedBy: "operator" });
    expect(persisted["agent:main:main"]).not.toHaveProperty("poolCoversChildren");
  });

  it("clears the session's pool when a first-turn poolId is null", async () => {
    mockMainSessionEntry({ sessionId: "existing-session-id" });
    let persisted: Record<string, Record<string, unknown>> = {};
    mocks.updateSessionStoreKeys.mockImplementation(async ({ mutate: updater }) => {
      const store: Record<string, Record<string, unknown>> = {
        "agent:main:main": buildExistingMainStoreEntry({
          poolId: "g1",
          poolAssignedBy: "operator",
          poolCoversChildren: false,
        }),
      };
      const result = await updater(store);
      persisted = store;
      return result;
    });
    mocks.agentCommand.mockResolvedValue({ payloads: [{ text: "ok" }], meta: { durationMs: 100 } });

    await invokeAgent(
      {
        message: "Back to the default",
        agentId: "main",
        sessionKey: "agent:main:main",
        sessionOverrides: { poolId: null },
        idempotencyKey: "test-start-on-pool-cleared",
      },
      { client: { connect: { scopes: ["operator.admin"] } } as AgentHandlerArgs["client"] },
    );

    expect(persisted["agent:main:main"]).not.toHaveProperty("poolId");
    expect(persisted["agent:main:main"]).not.toHaveProperty("poolAssignedBy");
    expect(persisted["agent:main:main"]).not.toHaveProperty("poolCoversChildren");
  });

  it.each([
    ["a pool", { poolId: "g1" }],
    ["a pool and its helper flag", { poolId: "g1", poolCoversChildren: true }],
    ["a helper flag alone", { poolCoversChildren: false }],
    ["a cleared pool", { poolId: null }],
  ])("refuses a first-turn pool override (%s) without owner authority", async (_label, overrides) => {
    const respond = vi.fn();
    const callsBefore = mocks.agentCommand.mock.calls.length;
    const writesBefore = mocks.updateSessionStoreKeys.mock.calls.length;

    await invokeAgent(
      {
        message: "test start on a pool",
        agentId: "main",
        sessionKey: "agent:main:main",
        sessionOverrides: overrides as never,
        idempotencyKey: `test-start-on-pool-refused-${_label}`,
      },
      { client: { connect: { scopes: ["operator.write"] } } as AgentHandlerArgs["client"], respond },
    );

    expect(mocks.agentCommand).toHaveBeenCalledTimes(callsBefore);
    expect(mocks.updateSessionStoreKeys).toHaveBeenCalledTimes(writesBefore);
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: "account pool overrides are not authorized for this caller." }),
    );
  });

  it("refuses a first-turn pool from an internal caller that may only override the model", async () => {
    // `model` takes `internal.allowModelOverride` too. A pool is stored as the operator's own choice, which the
    // agent-side cross-payer guard never second-guesses, so it takes a real owner/admin connection.
    const respond = vi.fn();
    const callsBefore = mocks.agentCommand.mock.calls.length;

    await invokeAgent(
      {
        message: "test start on a pool",
        agentId: "main",
        sessionKey: "agent:main:main",
        sessionOverrides: { poolId: "g1" },
        idempotencyKey: "test-start-on-pool-internal-refused",
      },
      {
        client: {
          connect: { scopes: ["operator.write"] },
          internal: { allowModelOverride: true },
        } as AgentHandlerArgs["client"],
        respond,
      },
    );

    expect(mocks.agentCommand).toHaveBeenCalledTimes(callsBefore);
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: "account pool overrides are not authorized for this caller." }),
    );
  });

  it("applies a queued row's pool as the operator's pick when the durable dispatch carries the row's pool stamp", async () => {
    // The voice note path: `chat.queue.enqueue` stamped the pool on an owner connection, and the queue's dispatch
    // calls this RPC on a write-scoped synthetic client with `internal.allowPoolOverride` for that row alone.
    mockMainSessionEntry({ sessionId: "existing-session-id" });
    let persisted: Record<string, Record<string, unknown>> = {};
    mocks.updateSessionStoreKeys.mockImplementation(async ({ mutate: updater }) => {
      const store: Record<string, Record<string, unknown>> = { "agent:main:main": buildExistingMainStoreEntry() };
      const result = await updater(store);
      persisted = store;
      return result;
    });
    mocks.agentCommand.mockResolvedValue({ payloads: [{ text: "ok" }], meta: { durationMs: 100 } });

    await invokeAgent(
      {
        message: "[voice note]",
        agentId: "main",
        sessionKey: "agent:main:main",
        sessionOverrides: { poolId: "g1", poolCoversChildren: true },
        idempotencyKey: "test-start-on-pool-queued-stamp",
      },
      {
        client: {
          connect: { scopes: ["operator.write"] },
          internal: { allowPoolOverride: true },
        } as AgentHandlerArgs["client"],
      },
    );

    expect(persisted["agent:main:main"]).toMatchObject({
      poolId: "g1",
      poolAssignedBy: "operator",
      poolCoversChildren: true,
    });
  });

  it("refuses a queued row's pool when its dispatch carries no pool stamp", async () => {
    const respond = vi.fn();
    const callsBefore = mocks.agentCommand.mock.calls.length;
    const writesBefore = mocks.updateSessionStoreKeys.mock.calls.length;

    await invokeAgent(
      {
        message: "[voice note]",
        agentId: "main",
        sessionKey: "agent:main:main",
        sessionOverrides: { poolId: "g1" },
        idempotencyKey: "test-start-on-pool-queued-unstamped",
      },
      {
        client: {
          connect: { scopes: ["operator.write"] },
          internal: { allowMessageOrigin: true, allowRemoteAuthorAttribution: true },
        } as AgentHandlerArgs["client"],
        respond,
      },
    );

    expect(mocks.agentCommand).toHaveBeenCalledTimes(callsBefore);
    expect(mocks.updateSessionStoreKeys).toHaveBeenCalledTimes(writesBefore);
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: "account pool overrides are not authorized for this caller." }),
    );
  });

  const backendInfo = { id: "gateway-client", mode: "backend", version: "internal", platform: "node" };
  it.each([
    [
      "a plugin route's client (admin scope, runtime backend)",
      { connect: { role: "operator", scopes: ["operator.admin"], client: backendInfo } },
    ],
    [
      "the loopback tool client (admin scope, runtime backend, the runtime's own device)",
      {
        connect: { role: "operator", scopes: ["operator.admin", "operator.write"], client: backendInfo },
        internal: { allowMessageOrigin: true, allowEphemeralSessionDelete: true },
      },
    ],
    [
      "a backend client with admin scope and no internal mark",
      { connect: { role: "operator", scopes: ["operator.admin"], client: { ...backendInfo, id: "cli-helper" } } },
    ],
    [
      "a plugin run's synthetic client",
      { connect: { role: "operator", scopes: ["operator.write"], client: backendInfo }, internal: {} },
    ],
    [
      "a harness's API key",
      {
        connect: { role: "operator", scopes: ["operator.write"], client: backendInfo },
        internal: { apiKeyCaller: { keyId: "k-1", displayName: "agy-pc" } },
      },
    ],
    [
      "the operator's own app (admin scope from its minting device)",
      {
        connect: { role: "operator", scopes: ["operator.admin"], client: { id: "webchat", mode: "webchat" } },
        internal: { app: { source: "workspace", name: "my-app", credential: "cred-2", mintedByOwner: true } },
      },
    ],
    [
      "the loopback host-shell CLI",
      {
        connect: { role: "operator", scopes: ["operator.admin"], client: { id: "cli", mode: "cli" } },
        internal: { localHostOperator: true },
      },
    ],
    [
      "a phone on a platform token",
      {
        connect: { role: "operator", scopes: ["operator.admin"], client: { id: "webchat", mode: "webchat" } },
        internal: { platformToken: {} },
      },
    ],
  ])("refuses a first-turn pool from %s", async (label, client) => {
    const respond = vi.fn();
    const callsBefore = mocks.agentCommand.mock.calls.length;
    const writesBefore = mocks.updateSessionStoreKeys.mock.calls.length;

    await invokeAgent(
      {
        message: "test start on a pool",
        agentId: "main",
        sessionKey: "agent:main:main",
        sessionOverrides: { poolId: "g1" },
        idempotencyKey: `test-start-on-pool-caller-${label}`,
      },
      { client: client as unknown as AgentHandlerArgs["client"], respond },
    );

    expect(mocks.agentCommand).toHaveBeenCalledTimes(callsBefore);
    expect(mocks.updateSessionStoreKeys).toHaveBeenCalledTimes(writesBefore);
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: "account pool overrides are not authorized for this caller." }),
    );
  });

  it("applies a first-turn pool from the operator's own browser connection", async () => {
    mockMainSessionEntry({ sessionId: "existing-session-id" });
    let persisted: Record<string, Record<string, unknown>> = {};
    mocks.updateSessionStoreKeys.mockImplementation(async ({ mutate: updater }) => {
      const store: Record<string, Record<string, unknown>> = { "agent:main:main": buildExistingMainStoreEntry() };
      const result = await updater(store);
      persisted = store;
      return result;
    });
    mocks.agentCommand.mockResolvedValue({ payloads: [{ text: "ok" }], meta: { durationMs: 100 } });

    await invokeAgent(
      {
        message: "Start this chat on G1",
        agentId: "main",
        sessionKey: "agent:main:main",
        sessionOverrides: { poolId: "g1" },
        idempotencyKey: "test-start-on-pool-browser",
      },
      {
        client: {
          connect: {
            role: "operator",
            scopes: ["operator.read", "operator.write", "operator.admin"],
            client: { id: "player-one-control-ui", mode: "webchat" },
          },
        } as unknown as AgentHandlerArgs["client"],
      },
    );

    expect(persisted["agent:main:main"]).toMatchObject({ poolId: "g1", poolAssignedBy: "operator" });
  });

  it("refuses an empty first-turn poolId before anything runs", async () => {
    const respond = vi.fn();
    const callsBefore = mocks.agentCommand.mock.calls.length;
    const writesBefore = mocks.updateSessionStoreKeys.mock.calls.length;

    await invokeAgent(
      {
        message: "test start on a pool",
        agentId: "main",
        sessionKey: "agent:main:main",
        sessionOverrides: { poolId: "" } as never,
        idempotencyKey: "test-start-on-pool-empty",
      },
      { client: { connect: { scopes: ["operator.admin"] } } as AgentHandlerArgs["client"], respond },
    );

    expect(mocks.agentCommand).toHaveBeenCalledTimes(callsBefore);
    expect(mocks.updateSessionStoreKeys).toHaveBeenCalledTimes(writesBefore);
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringMatching(/poolId/) }),
    );
  });

  it.each([
    ["a parent path", ["../secrets"]],
    ["a nested path", ["skills/judge"]],
    ["a backslash path", ["..\\secrets"]],
    ["a NUL", ["judge\u0000x"]],
    ["the parent name", [".."]],
    ["nine skills", ["a", "b", "c", "d", "e", "f", "g", "h", "i"]],
    ["a non-array", "decision-provider-setup"],
  ])("refuses first-turn sessionOverrides.skills holding %s, before anything runs", async (_label, skills) => {
    const respond = vi.fn();
    const callsBefore = mocks.agentCommand.mock.calls.length;
    const writesBefore = mocks.updateSessionStoreKeys.mock.calls.length;

    await invokeAgent(
      {
        message: "test start skills",
        agentId: "main",
        sessionKey: "agent:main:main",
        sessionOverrides: { skills } as never,
        idempotencyKey: `test-start-skills-refused-${_label}`,
      },
      { client: { connect: { scopes: ["operator.write"] } } as AgentHandlerArgs["client"], respond },
    );

    expect(mocks.agentCommand).toHaveBeenCalledTimes(callsBefore);
    expect(mocks.updateSessionStoreKeys).toHaveBeenCalledTimes(writesBefore);
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      // The protocol schema refuses the shape (array, count); the handler refuses a name that is a path.
      expect.objectContaining({ message: expect.stringMatching(/skills/) }),
    );
  });

  it("persists a refused first-turn model override before dispatching the kept model", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-agent-model-refused-"));
    const transcriptPath = path.join(tempDir, "existing-session-id.jsonl");
    mockMainSessionEntry(
      {
        sessionId: "existing-session-id",
        sessionFile: transcriptPath,
        providerOverride: "anthropic",
        modelOverride: "claude-opus-4-8",
        inputTokens: 180_000,
        // A refusal needs a MEASURED thread size: without measurement
        // provenance resolveThreadSize reports "no_measurement_provenance"
        // and the model switch is allowed through.
        usageModelProvider: "openai",
        usageModel: "gpt-small",
      },
      {},
      path.join(tempDir, "sessions.json"),
    );
    mocks.updateSessionStoreKeys.mockImplementation(async ({ mutate: updater }) => {
      const store = {
        "agent:main:main": buildExistingMainStoreEntry({
          sessionFile: transcriptPath,
          providerOverride: "anthropic",
          modelOverride: "claude-opus-4-8",
          inputTokens: 180_000,
          // A refusal needs a MEASURED thread size: without measurement
          // provenance resolveThreadSize reports "no_measurement_provenance"
          // and the model switch is allowed through.
          usageModelProvider: "openai",
          usageModel: "gpt-small",
        }),
      };
      return await updater(store);
    });
    mocks.agentCommand.mockClear();
    let dispatchSawRefusal = false;
    mocks.agentCommand.mockImplementation(async () => {
      const entries = fs
        .readFileSync(transcriptPath, "utf-8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as { message?: Record<string, unknown> });
      dispatchSawRefusal = entries.some(
        (entry) => (entry.message?.playerOneSystem as { type?: string } | undefined)?.type === "model-refused",
      );
      return {
        payloads: [{ text: "ok" }],
        meta: { durationMs: 100 },
      };
    });
    const respond = vi.fn();
    const context = {
      ...makeContext(),
      loadGatewayModelCatalog: async () => [
        {
          provider: "openai",
          id: "gpt-small",
          name: "GPT Small",
          contextWindow: 128_000,
        },
      ],
    } as GatewayRequestContext;

    try {
      await invokeAgent(
        {
          message: "Continue on the selected model",
          agentId: "main",
          sessionKey: "agent:main:main",
          sessionOverrides: { model: "openai/gpt-small" },
          idempotencyKey: "test-session-overrides-model-refused",
        },
        {
          context,
          respond,
          client: {
            connect: { scopes: ["operator.admin"] },
          } as AgentHandlerArgs["client"],
        },
      );
      expect(respond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ status: "accepted" }),
        undefined,
        expect.any(Object),
      );
      await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
      expect(dispatchSawRefusal).toBe(true);
      const transcript = fs.readFileSync(transcriptPath, "utf-8");
      expect(transcript).toContain('"type":"model-refused"');
      expect(transcript).toContain(
        '"idempotencyKey":"test-session-overrides-model-refused:model-refused:openai/gpt-small"',
      );
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("does not dispatch when a first-turn model refusal cannot be recorded", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-agent-model-refused-error-"));
    const blockedParent = path.join(tempDir, "not-a-directory");
    fs.writeFileSync(blockedParent, "blocked", "utf-8");
    const transcriptPath = path.join(blockedParent, "existing-session-id.jsonl");
    mockMainSessionEntry(
      {
        sessionId: "existing-session-id",
        sessionFile: transcriptPath,
        providerOverride: "anthropic",
        modelOverride: "claude-opus-4-8",
        inputTokens: 180_000,
        // A refusal needs a MEASURED thread size: without measurement
        // provenance resolveThreadSize reports "no_measurement_provenance"
        // and the model switch is allowed through.
        usageModelProvider: "openai",
        usageModel: "gpt-small",
      },
      {},
      path.join(tempDir, "sessions.json"),
    );
    mocks.updateSessionStoreKeys.mockImplementation(async ({ mutate: updater }) => {
      const store = {
        "agent:main:main": buildExistingMainStoreEntry({
          sessionFile: transcriptPath,
          providerOverride: "anthropic",
          modelOverride: "claude-opus-4-8",
          inputTokens: 180_000,
          // A refusal needs a MEASURED thread size: without measurement
          // provenance resolveThreadSize reports "no_measurement_provenance"
          // and the model switch is allowed through.
          usageModelProvider: "openai",
          usageModel: "gpt-small",
        }),
      };
      return await updater(store);
    });
    mocks.agentCommand.mockClear();
    const respond = vi.fn();
    const context = {
      ...makeContext(),
      loadGatewayModelCatalog: async () => [
        {
          provider: "openai",
          id: "gpt-small",
          name: "GPT Small",
          contextWindow: 128_000,
        },
      ],
    } as GatewayRequestContext;

    try {
      await invokeAgent(
        {
          message: "Continue on the selected model",
          agentId: "main",
          sessionKey: "agent:main:main",
          sessionOverrides: { model: "openai/gpt-small" },
          idempotencyKey: "test-session-overrides-model-refused-write-error",
        },
        {
          context,
          respond,
          client: {
            connect: { scopes: ["operator.admin"] },
          } as AgentHandlerArgs["client"],
        },
      );

      // KNOWN FAILING -- platform defect, do not relax.
      // appendModelFitRefusalSystemEntry acquires the session write lock OUTSIDE
      // its try/catch (src/gateway/system-entry.ts:366), so an unwritable
      // transcript directory rejects the enqueued command instead of returning
      // { ok: false, error }. The await at server-methods/agent.ts:1148 then
      // throws past the UNAVAILABLE branch below, and clearAcceptPending on
      // agent.ts:1157 never runs. The dispatch is still blocked (fail-closed),
      // but the caller gets an unhandled error and a leaked accept-pending marker.
      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({
          code: "UNAVAILABLE",
          message: expect.stringContaining("Model switch refusal could not be recorded"),
        }),
      );
      expect(mocks.agentCommand).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("preserves cliSessionIds from existing session entry", async () => {
    const existingCliSessionIds = { "claude-cli": "abc-123-def" };
    const existingClaudeCliSessionId = "abc-123-def";

    mockMainSessionEntry({
      cliSessionIds: existingCliSessionIds,
      claudeCliSessionId: existingClaudeCliSessionId,
    });

    const capturedEntry = await runMainAgentAndCaptureEntry("test-idem");
    expect(capturedEntry).toBeDefined();
    expect(capturedEntry?.cliSessionIds).toEqual(existingCliSessionIds);
    expect(capturedEntry?.claudeCliSessionId).toBe(existingClaudeCliSessionId);
  });

  it("reactivates completed subagent sessions and broadcasts send updates", async () => {
    const childSessionKey = "agent:main:subagent:followup";
    const completedRun = {
      runId: "run-old",
      childSessionKey,
      controllerSessionKey: "agent:main:main",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "initial task",
      cleanup: "keep" as const,
      createdAt: 1,
      startedAt: 2,
      endedAt: 3,
      outcome: { status: "ok" as const },
    };

    mocks.loadSessionEntry.mockReturnValue({
      cfg: {},
      storePath: "/tmp/sessions.json",
      entry: {
        sessionId: "sess-followup",
        updatedAt: Date.now(),
      },
      canonicalKey: childSessionKey,
    });
    mocks.updateSessionStoreKeys.mockImplementation(async ({ mutate: updater }) => {
      const store: Record<string, unknown> = {
        [childSessionKey]: {
          sessionId: "sess-followup",
          updatedAt: Date.now(),
        },
      };
      return await updater(store);
    });
    mocks.getSubagentRunByChildSessionKey.mockReturnValueOnce(completedRun);
    mocks.replaceSubagentRunAfterSteer.mockReturnValueOnce(true);
    mocks.loadGatewaySessionRow.mockReturnValueOnce({
      status: "running",
      startedAt: 123,
      endedAt: undefined,
      runtimeMs: 10,
    });
    mocks.agentCommand.mockResolvedValue({
      payloads: [{ text: "ok" }],
      meta: { durationMs: 100 },
    });

    const respond = vi.fn();
    const broadcastToConnIds = vi.fn();
    await invokeAgent(
      {
        message: "follow-up",
        sessionKey: childSessionKey,
        idempotencyKey: "run-new",
      },
      {
        respond,
        context: {
          dedupe: new Map(),
          chatAbortControllers: new Map(),
          addChatRun: vi.fn(),
          logGateway: { info: vi.fn(), error: vi.fn() },
          broadcastToConnIds,
          getSessionEventSubscriberConnIds: () => new Set(["conn-1"]),
        } as unknown as GatewayRequestContext,
      },
    );

    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        runId: "run-new",
        status: "accepted",
      }),
      undefined,
      { runId: "run-new" },
    );
    expect(mocks.replaceSubagentRunAfterSteer).toHaveBeenCalledWith({
      previousRunId: "run-old",
      nextRunId: "run-new",
      fallback: completedRun,
      runTimeoutSeconds: 0,
      preserveFrozenResultFallback: true,
    });
    expect(broadcastToConnIds).toHaveBeenCalledWith(
      "sessions.changed",
      expect.objectContaining({
        sessionKey: childSessionKey,
        reason: "send",
        status: "running",
        startedAt: 123,
        endedAt: undefined,
      }),
      new Set(["conn-1"]),
      { dropIfSlow: true },
    );
  });

  it("does NOT reactivate a completed subagent session for nested-lane (A2A) requests", async () => {
    const childSessionKey = "agent:main:subagent:followup-nested";
    const completedRun = {
      runId: "run-old-nested",
      childSessionKey,
      controllerSessionKey: "agent:main:main",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "initial task",
      cleanup: "keep" as const,
      createdAt: 1,
      startedAt: 2,
      endedAt: 3,
      outcome: { status: "ok" as const },
    };

    mocks.loadSessionEntry.mockReturnValue({
      cfg: {},
      storePath: "/tmp/sessions.json",
      entry: {
        sessionId: "sess-followup-nested",
        updatedAt: Date.now(),
      },
      canonicalKey: childSessionKey,
    });
    mocks.updateSessionStoreKeys.mockImplementation(async ({ mutate: updater }) => {
      const store: Record<string, unknown> = {
        [childSessionKey]: {
          sessionId: "sess-followup-nested",
          updatedAt: Date.now(),
        },
      };
      return await updater(store);
    });
    // Without the lane guard this run WOULD be found and re-registered; reset
    // afterwards so the persistent mock does not leak into later tests.
    mocks.getSubagentRunByChildSessionKey.mockReturnValue(completedRun);
    mocks.replaceSubagentRunAfterSteer.mockClear();
    mocks.agentCommand.mockResolvedValue({
      payloads: [{ text: "ok" }],
      meta: { durationMs: 100 },
    });

    try {
      const respond = vi.fn();
      await invokeAgent(
        {
          message: "a2a ping-pong reply",
          sessionKey: childSessionKey,
          idempotencyKey: "run-new-nested",
          lane: "nested",
        },
        { respond },
      );

      expect(respond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({
          runId: "run-new-nested",
          status: "accepted",
        }),
        undefined,
        { runId: "run-new-nested" },
      );
      // Nested-lane A2A deliveries must not re-register the completed child run
      // (that wipes suppressAnnounceReason and re-arms completion announces).
      expect(mocks.replaceSubagentRunAfterSteer).not.toHaveBeenCalled();
    } finally {
      mocks.getSubagentRunByChildSessionKey.mockReset();
    }
  });

  it("passes the message to agentCommand WITHOUT a timestamp (injection removed)", async () => {
    setupNewYorkTimeConfig("2026-01-29T01:30:00.000Z");

    primeMainAgentRun({ cfg: mocks.loadConfigReturn });

    await invokeAgent(
      {
        message: "Is it the weekend?",
        agentId: "main",
        sessionKey: "agent:main:main",
        idempotencyKey: "test-timestamp-inject",
      },
      { reqId: "ts-1" },
    );

    // Wait for the async agentCommand call
    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());

    // Timestamp injection was removed (2026-06-16): the message reaches the
    // agent verbatim, no leading "[DOW ...]" prefix and no trailing comment.
    const callArgs = mocks.agentCommand.mock.calls[0][0];
    expect(callArgs.message).toBe("Is it the weekend?");

    resetTimeConfig();
  });

  it.each([
    {
      name: "passes senderIsOwner=false for write-scoped gateway callers",
      scopes: ["operator.write"],
      idempotencyKey: "test-sender-owner-write",
      senderIsOwner: false,
    },
    {
      name: "passes senderIsOwner=true for admin-scoped gateway callers",
      scopes: ["operator.admin"],
      idempotencyKey: "test-sender-owner-admin",
      senderIsOwner: true,
    },
  ])("$name", async ({ scopes, idempotencyKey, senderIsOwner }) => {
    primeMainAgentRun();

    await invokeAgent(
      {
        message: "owner-tools check",
        sessionKey: "agent:main:main",
        idempotencyKey,
      },
      {
        client: {
          connect: {
            role: "operator",
            scopes,
            client: { id: "test-client", mode: "gateway" },
          },
        } as unknown as AgentHandlerArgs["client"],
      },
    );

    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    const callArgs = mocks.agentCommand.mock.calls.at(-1)?.[0] as { senderIsOwner?: boolean } | undefined;
    expect(callArgs?.senderIsOwner).toBe(senderIsOwner);
  });

  it("respects explicit bestEffortDeliver=false for main session runs", async () => {
    mocks.agentCommand.mockClear();
    primeMainAgentRun();

    await invokeAgent(
      {
        message: "strict delivery",
        agentId: "main",
        sessionKey: "agent:main:main",
        deliver: true,
        replyChannel: "telegram",
        to: "123",
        bestEffortDeliver: false,
        idempotencyKey: "test-strict-delivery",
      },
      { reqId: "strict-1" },
    );

    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    const callArgs = mocks.agentCommand.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(callArgs.bestEffortDeliver).toBe(false);
  });

  it("uses the gateway-pinned plugin registry for agent RPC runs", async () => {
    primeMainAgentRun();

    await invokeAgent({
      message: "spawn a worker",
      agentId: "main",
      sessionKey: "agent:main:main",
      idempotencyKey: "gateway-plugin-binding",
    });

    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    expect(mocks.agentCommand.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ allowGatewaySubagentBinding: true }),
    );
  });

  it("rejects public spawned-run metadata fields", async () => {
    primeMainAgentRun();
    mocks.agentCommand.mockClear();
    const respond = vi.fn();

    await invokeAgent(
      {
        message: "spawned run",
        sessionKey: "agent:main:main",
        spawnedBy: "agent:main:subagent:parent",
        workspaceDir: "/tmp/injected",
        idempotencyKey: "workspace-rejected",
      } as AgentParams,
      { reqId: "workspace-rejected-1", respond },
    );

    expect(mocks.agentCommand).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        message: expect.stringContaining("invalid agent params"),
      }),
    );
  });

  it("only forwards workspaceDir for spawned sessions with stored workspace inheritance", async () => {
    primeMainAgentRun();
    mockMainSessionEntry({
      spawnedBy: "agent:main:subagent:parent",
      spawnedWorkspaceDir: "/tmp/inherited",
    });
    mocks.updateSessionStoreKeys.mockImplementation(async ({ mutate: updater }) => {
      const store: Record<string, unknown> = {
        "agent:main:main": buildExistingMainStoreEntry({
          spawnedBy: "agent:main:subagent:parent",
          spawnedWorkspaceDir: "/tmp/inherited",
        }),
      };
      return await updater(store);
    });
    mocks.agentCommand.mockClear();

    await invokeAgent(
      {
        message: "spawned run",
        sessionKey: "agent:main:main",
        idempotencyKey: "workspace-forwarded",
      },
      { reqId: "workspace-forwarded-1" },
    );
    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    const spawnedCall = mocks.agentCommand.mock.calls.at(-1)?.[0] as { workspaceDir?: string };
    expect(spawnedCall.workspaceDir).toBe("/tmp/inherited");
  });

  it("keeps origin messageChannel as webchat while delivery channel uses last session channel", async () => {
    mocks.recordExternalUserActivity.mockClear();
    mockMainSessionEntry({
      sessionId: "existing-session-id",
      lastChannel: "telegram",
      lastTo: "12345",
    });
    mocks.updateSessionStoreKeys.mockImplementation(async ({ mutate: updater }) => {
      const store: Record<string, unknown> = {
        "agent:main:main": buildExistingMainStoreEntry({
          lastChannel: "telegram",
          lastTo: "12345",
        }),
      };
      return await updater(store);
    });
    mocks.agentCommand.mockResolvedValue({
      payloads: [{ text: "ok" }],
      meta: { durationMs: 100 },
    });

    await invokeAgent(
      {
        message: "webchat turn",
        sessionKey: "agent:main:main",
        idempotencyKey: "test-webchat-origin-channel",
      },
      {
        reqId: "webchat-origin-1",
        client: {
          connect: {
            client: { id: "webchat-ui", mode: "webchat" },
          },
        } as AgentHandlerArgs["client"],
        isWebchatConnect: () => true,
      },
    );

    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    const callArgs = mocks.agentCommand.mock.calls.at(-1)?.[0] as {
      channel?: string;
      clientMessageId?: string;
      inputProvenance?: { kind?: string; sourceChannel?: string };
      messageChannel?: string;
      runContext?: {
        messageChannel?: string;
        turnSource?: {
          provider?: string;
          accountId?: string;
          to?: string;
          threadId?: string | number;
        };
      };
    };
    expect(callArgs.channel).toBe("telegram");
    expect(callArgs.clientMessageId).toBe("test-webchat-origin-channel");
    expect(callArgs.inputProvenance).toEqual({
      kind: "external_user",
      sourceChannel: "webchat",
    });
    expect(callArgs.messageChannel).toBe("webchat");
    expect(callArgs.runContext?.messageChannel).toBe("webchat");
    expect(callArgs.runContext?.turnSource).toEqual({ provider: "webchat" });
    expect(mocks.recordExternalUserActivity).toHaveBeenCalledWith({
      sessionKey: "agent:main:main",
      agentId: "main",
    });
  });

  it("runs a message typed in the Player One chat page as a web chat turn in a chat pinned to a channel", async () => {
    mockMainSessionEntry({ sessionId: "existing-session-id", lastChannel: "telegram", lastTo: "12345" });
    mocks.updateSessionStoreKeys.mockImplementation(async ({ mutate: updater }) => {
      const store: Record<string, unknown> = {
        "agent:main:main": buildExistingMainStoreEntry({ lastChannel: "telegram", lastTo: "12345" }),
      };
      return await updater(store);
    });
    mocks.agentCommand.mockResolvedValue({ payloads: [{ text: "ok" }], meta: { durationMs: 100 } });

    await invokeAgent(
      {
        message: "web turn in the main chat",
        sessionKey: "agent:main:main",
        idempotencyKey: "test-player-one-ui-origin",
      },
      {
        reqId: "player-one-ui-origin-1",
        // What `ui/src/gateway/client.ts` declares: a chat UI by id, mode `ui`.
        client: { connect: { client: { id: "player-one-control-ui", mode: "ui" } } } as AgentHandlerArgs["client"],
        isWebchatConnect: () => false,
      },
    );

    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    const callArgs = mocks.agentCommand.mock.calls.at(-1)?.[0] as {
      channel?: string;
      deliver?: boolean;
      messageChannel?: string;
      runContext?: { messageChannel?: string; turnSource?: { provider?: string } };
    };
    // The reply route stays the channel's, nothing is sent there, and the
    // turn is the web chat's.
    expect(callArgs.channel).toBe("telegram");
    expect(callArgs.deliver).toBe(false);
    expect(callArgs.messageChannel).toBe("webchat");
    expect(callArgs.runContext?.messageChannel).toBe("webchat");
    expect(callArgs.runContext?.turnSource).toEqual({ provider: "webchat" });
  });

  it("keeps the channel's turn for a caller that is not a chat page", async () => {
    mockMainSessionEntry({ sessionId: "existing-session-id", lastChannel: "telegram", lastTo: "12345" });
    mocks.updateSessionStoreKeys.mockImplementation(async ({ mutate: updater }) => {
      const store: Record<string, unknown> = {
        "agent:main:main": buildExistingMainStoreEntry({ lastChannel: "telegram", lastTo: "12345" }),
      };
      return await updater(store);
    });
    mocks.agentCommand.mockResolvedValue({ payloads: [{ text: "ok" }], meta: { durationMs: 100 } });

    await invokeAgent(
      { message: "scripted turn", sessionKey: "agent:main:main", idempotencyKey: "test-cli-origin" },
      {
        reqId: "cli-origin-1",
        client: {
          connect: { role: "operator", scopes: ["operator.write"], client: { id: "gateway-client", mode: "backend" } },
        } as AgentHandlerArgs["client"],
        isWebchatConnect: () => false,
      },
    );

    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    const callArgs = mocks.agentCommand.mock.calls.at(-1)?.[0] as { messageChannel?: string };
    expect(callArgs.messageChannel).toBe("telegram");
  });

  it("carries client correlation for the browser control UI identity", async () => {
    mocks.recordExternalUserActivity.mockClear();
    primeMainAgentRun();

    await invokeAgent(
      {
        message: "browser turn",
        sessionKey: "agent:main:main",
        idempotencyKey: "test-control-ui-client-id",
      },
      {
        reqId: "control-ui-client-id-1",
        client: {
          connect: {
            client: { id: "player-one-control-ui", mode: "backend" },
          },
        } as AgentHandlerArgs["client"],
        isWebchatConnect: () => false,
      },
    );

    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    const callArgs = mocks.agentCommand.mock.calls.at(-1)?.[0] as {
      clientMessageId?: string;
      inputProvenance?: { kind?: string; sourceChannel?: string };
    };
    expect(callArgs.clientMessageId).toBe("test-control-ui-client-id");
    expect(callArgs.inputProvenance).toEqual({
      kind: "external_user",
      sourceChannel: "webchat",
    });
    expect(mocks.recordExternalUserActivity).toHaveBeenCalledWith({
      sessionKey: "agent:main:main",
      agentId: "main",
    });
  });

  it("notes the chat UI's own request as person activity, never another operator-write client's", async () => {
    const { listenToPersonActivity } = await import("../../test-helpers/person-activity.js");
    let heard = 0;
    const release = listenToPersonActivity(() => {
      heard++;
    });
    try {
      primeMainAgentRun();
      await invokeAgent(
        { message: "browser turn", sessionKey: "agent:main:main", idempotencyKey: "test-person-control-ui" },
        {
          reqId: "person-control-ui-1",
          client: {
            connect: { client: { id: "player-one-control-ui", mode: "backend" } },
          } as AgentHandlerArgs["client"],
          isWebchatConnect: () => false,
        },
      );
      await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
      expect(heard).toBe(1);

      mocks.agentCommand.mockClear();
      primeMainAgentRun();
      await invokeAgent(
        { message: "operator probe", sessionKey: "agent:main:main", idempotencyKey: "test-person-script" },
        {
          reqId: "person-script-1",
          client: {
            connect: {
              role: "operator",
              scopes: ["operator.write"],
              client: { id: "gateway-client", mode: "backend" },
            },
          } as AgentHandlerArgs["client"],
        },
      );
      await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
      expect(heard).toBe(1);
    } finally {
      release();
    }
  });

  it("records authenticated operator-write agent requests as external user turns", async () => {
    primeMainAgentRun();
    mocks.recordExternalUserActivity.mockClear();

    await invokeAgent(
      {
        message: "operator probe",
        sessionKey: "agent:main:main",
        idempotencyKey: "test-operator-write-client",
      },
      {
        reqId: "operator-write-client-1",
        client: {
          connect: {
            role: "operator",
            scopes: ["operator.write"],
            client: { id: "gateway-client", mode: "backend" },
          },
        } as AgentHandlerArgs["client"],
      },
    );

    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    const callArgs = mocks.agentCommand.mock.calls.at(-1)?.[0] as {
      inputProvenance?: { kind?: string; sourceChannel?: string };
    };
    expect(callArgs.inputProvenance).toEqual({
      kind: "external_user",
      sourceChannel: "webchat",
    });
    expect(mocks.recordExternalUserActivity).toHaveBeenCalledWith({
      sessionKey: "agent:main:main",
      agentId: "main",
    });
  });

  // Re-check of 2026-11-11 (narration and cards by surface): the reminder went
  // in undeclared on the runtime's own operator-write client, so the method
  // classed it as a person's message and recorded `lastExternalUserAt`. A
  // worker that ended without `task_complete` then read as the web chat for
  // good, and bought its history again with the web chat's skill and Cards.
  it("the runtime's silent-exit reminder into a helper's chat is not a person's turn, so the chat stays nobody's", async () => {
    const worker = "agent:main:subagent:job-1f6f0d2c";
    mocks.loadSessionEntry.mockReturnValue({
      cfg: {},
      storePath: "/tmp/sessions.json",
      entry: { sessionId: "worker-session-id", updatedAt: Date.now() },
      canonicalKey: worker,
    });
    mocks.updateSessionStoreKeys.mockResolvedValue(undefined);
    mocks.agentCommand.mockResolvedValue({ payloads: [{ text: "ok" }], meta: { durationMs: 100 } });
    mocks.agentCommand.mockClear();
    mocks.recordExternalUserActivity.mockClear();
    mocks.claimedTasksBySession.set(worker, [{ id: "task-1", jobId: "job-1f6f0d2c", title: "Write the report" }]);

    // The runtime's own in-process client, as `subagent.run` dispatches on it
    // (`createSyntheticOperatorClient` in gateway/server-plugins.ts), with the runtime's right to state an origin.
    const runtimeClient = {
      connect: { role: "operator", scopes: ["operator.write"], client: { id: "gateway-client", mode: "backend" } },
      internal: { allowMessageOrigin: true },
    } as AgentHandlerArgs["client"];
    const viaTheRpc = async (params: AgentParams) => {
      await invokeAgent(params, { client: runtimeClient, reqId: String(params.idempotencyKey) });
      return { runId: String(params.idempotencyKey) };
    };
    const surfaceOf = (kind: string | undefined) =>
      resolveTurnSurface({
        sessionKey: worker,
        channelId: "webchat",
        inputProvenanceKind: kind,
        personHasWritten: (sessionKey) =>
          mocks.recordExternalUserActivity.mock.calls.some(([call]) => call?.sessionKey === sessionKey),
      });
    const nobodys = { promptSource: "subagent", chatSource: "subagent" };
    // A relayed turn before the reminder.
    expect(surfaceOf("inter_session")).toEqual(nobodys);

    let onSubagentEnded: ((event: unknown) => void) | undefined;
    installSilentExitReminderHook({
      on: (_name: string, handler: (event: unknown) => void) => {
        onSubagentEnded = handler;
      },
      logger: { info: vi.fn(), warn: vi.fn() },
      runtime: { subagent: { run: viaTheRpc } },
    } as never);
    try {
      onSubagentEnded?.({ targetSessionKey: worker, runId: "worker-run-1", outcome: "ok" });
      await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    } finally {
      mocks.claimedTasksBySession.delete(worker);
    }

    const reminder = mocks.agentCommand.mock.calls.at(-1)?.[0] as {
      message?: string;
      inputProvenance?: { kind?: string; sourceTool?: string; sourceSessionKey?: string };
    };
    expect(reminder.message).toContain("[[oc:silent-exit-reminder]]");
    expect(reminder.inputProvenance).toMatchObject({ kind: "inter_session", sourceTool: "silent_exit_reminder" });
    // No sender session: a manager's message would lift the worker's halt.
    expect(reminder.inputProvenance?.sourceSessionKey).toBeUndefined();
    expect(mocks.recordExternalUserActivity).not.toHaveBeenCalled();
    // The reminder's own turn and the relayed turn after it read as before.
    expect(surfaceOf(reminder.inputProvenance?.kind)).toEqual(nobodys);
    expect(surfaceOf("inter_session")).toEqual(nobodys);

    // Control: the same message undeclared is what the method takes for a
    // person's, and that is what turns the chat into the web chat.
    await viaTheRpc({ message: "undeclared", sessionKey: worker, idempotencyKey: "undeclared-notice" });
    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalledTimes(2));
    expect(mocks.recordExternalUserActivity).toHaveBeenCalledWith({ sessionKey: worker, agentId: "main" });
    expect(surfaceOf("inter_session")).toEqual({ promptSource: "webchat", chatSource: "webchat" });
  });

  it("forwards explicit Model Router context without deriving voice from the session key", async () => {
    primeMainAgentRun();

    await invokeAgent({
      message: "voice prime",
      sessionKey: "agent:main:voice:call-1",
      routing: { surface: "voice", voiceMode: true },
      idempotencyKey: "voice-routing-context",
    });

    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    const callArgs = mocks.agentCommand.mock.calls.at(-1)?.[0] as {
      runContext?: {
        routing?: { surface?: string; voiceMode?: boolean; scope?: string };
      };
    };
    expect(callArgs.runContext?.routing).toEqual({
      surface: "voice",
      voiceMode: true,
    });
  });

  it("reuses a subagent capability scope on a later run", async () => {
    primeMainAgentRun();
    const sessionKey = "agent:coordinator:subagent:job-run";
    mocks.loadSessionEntry.mockReturnValue({
      cfg: {},
      storePath: "/tmp/sessions.json",
      entry: buildExistingMainStoreEntry({ subagentRoutingScope: "reasoning" }),
      canonicalKey: sessionKey,
    });
    mocks.updateSessionStoreKeys.mockImplementation(async ({ mutate: updater }) => {
      const store: Record<string, unknown> = {
        [sessionKey]: buildExistingMainStoreEntry({ subagentRoutingScope: "reasoning" }),
      };
      return await updater(store);
    });

    await invokeAgent({
      message: "worker completion arrived while idle",
      sessionKey,
      idempotencyKey: "stored-subagent-routing-scope",
    });

    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    const callArgs = mocks.agentCommand.mock.calls.at(-1)?.[0] as {
      runContext?: { routing?: { scope?: string } };
    };
    expect(callArgs.runContext?.routing).toEqual({ scope: "reasoning" });
  });

  it("lets an explicit run scope override the stored subagent capability", async () => {
    primeMainAgentRun();
    const sessionKey = "agent:coordinator:subagent:job-run";
    mocks.loadSessionEntry.mockReturnValue({
      cfg: {},
      storePath: "/tmp/sessions.json",
      entry: buildExistingMainStoreEntry({ subagentRoutingScope: "reasoning" }),
      canonicalKey: sessionKey,
    });
    mocks.updateSessionStoreKeys.mockImplementation(async ({ mutate: updater }) => {
      const store: Record<string, unknown> = {
        [sessionKey]: buildExistingMainStoreEntry({ subagentRoutingScope: "reasoning" }),
      };
      return await updater(store);
    });

    await invokeAgent({
      message: "run this turn as coding",
      sessionKey,
      routingScope: "coding",
      idempotencyKey: "explicit-subagent-routing-scope",
    });

    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    const callArgs = mocks.agentCommand.mock.calls.at(-1)?.[0] as {
      runContext?: { routing?: { scope?: string } };
    };
    expect(callArgs.runContext?.routing).toEqual({ scope: "coding" });
  });

  it("carries a run's account into its routing, beside its scope", async () => {
    primeMainAgentRun();
    mocks.agentCommand.mockClear();
    await invokeAgent({
      message: "summarise a chunk",
      sessionKey: "agent:main:main",
      routingScope: "summarise-file",
      routingAccount: { provider: "anthropic", model: "claude-turn" },
      idempotencyKey: "routing-account",
    });

    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    const callArgs = mocks.agentCommand.mock.calls.at(-1)?.[0] as {
      runContext?: { routing?: { scope?: string; account?: unknown } };
    };
    expect(callArgs.runContext?.routing).toEqual({
      scope: "summarise-file",
      account: { provider: "anthropic", model: "claude-turn" },
    });
  });

  it("rejects internal system-entry turns from ordinary gateway callers", async () => {
    primeMainAgentRun();
    mocks.agentCommand.mockClear();
    const respond = vi.fn();

    await invokeAgent(
      {
        message: "voice prime",
        sessionKey: "agent:main:voice:call-1",
        inputSystemEntry: {
          type: "mode-change",
          text: "Voice call started.",
          idempotencyKey: "voice-start:attempt-1",
        },
        suppressAssistantDisplay: true,
        clientMessageId: "delivery:voice-start:attempt-1",
        idempotencyKey: "voice-prime:attempt-1",
      },
      {
        client: {
          connect: { scopes: ["operator.write"] },
        } as AgentHandlerArgs["client"],
        respond,
      },
    );

    expect(mocks.agentCommand).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        message: "internal system-entry turns are not authorized for this caller.",
      }),
    );
  });

  it("forwards internal system-entry turns with an internal capability", async () => {
    primeMainAgentRun();

    await invokeAgent(
      {
        message: "voice prime",
        sessionKey: "agent:main:voice:call-1",
        inputSystemEntry: {
          type: "mode-change",
          text: "Voice call started.",
          idempotencyKey: "voice-start:attempt-1",
        },
        suppressAssistantDisplay: true,
        clientMessageId: "delivery:voice-start:attempt-1",
        idempotencyKey: "voice-prime:attempt-1",
      },
      {
        client: {
          connect: { scopes: ["operator.write"] },
          internal: { allowInternalSystemEntry: true },
        } as AgentHandlerArgs["client"],
      },
    );

    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    expect(mocks.agentCommand.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({
        senderIsOwner: false,
        inputSystemEntry: expect.objectContaining({
          idempotencyKey: "voice-start:attempt-1",
        }),
        suppressAssistantDisplay: true,
        clientMessageId: "delivery:voice-start:attempt-1",
      }),
    );
  });

  it("forwards a prepared system-entry batch and uses its final task as the turn authority", async () => {
    primeMainAgentRun();

    const inputSystemEntries = [
      {
        type: "prepared-agent-attachment" as const,
        text: "FLOW.md source",
        idempotencyKey: "prepared:test:attachment:0",
      },
      {
        type: "prepared-agent-task" as const,
        text: "Review the source.",
        idempotencyKey: "prepared:test:task",
      },
    ];
    await invokeAgent(
      {
        message: ".",
        sessionKey: "agent:passthrough:prepared-task:test",
        inputSystemEntries,
        suppressAssistantDisplay: true,
        idempotencyKey: "prepared:test:run",
      },
      {
        client: {
          connect: { scopes: ["operator.write"] },
          internal: { allowInternalSystemEntry: true },
        } as AgentHandlerArgs["client"],
      },
    );

    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    expect(mocks.agentCommand.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({
        inputSystemEntries,
        inputSystemEntry: inputSystemEntries.at(-1),
        suppressAssistantDisplay: true,
      }),
    );
  });

  it("delegates owner authority to a trusted internal system-entry turn", async () => {
    primeMainAgentRun();

    await invokeAgent(
      {
        message: "Connection ready",
        sessionKey: "agent:main:main",
        inputSystemEntry: {
          type: "connection-status",
          text: "Connection ready",
          idempotencyKey: "connection-status:attempt-1",
        },
        clientMessageId: "connection-status:attempt-1",
        idempotencyKey: "connection-status-run:attempt-1",
      },
      {
        client: {
          connect: { scopes: ["operator.write"] },
          internal: {
            allowInternalSystemEntry: true,
            trustedRunAuthority: "owner",
          },
        } as AgentHandlerArgs["client"],
      },
    );

    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    expect(mocks.agentCommand.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({
        senderIsOwner: true,
        inputSystemEntry: expect.objectContaining({
          type: "connection-status",
        }),
      }),
    );
  });

  it("does not delegate internal run authority to an ordinary user turn", async () => {
    primeMainAgentRun();

    await invokeAgent(
      {
        message: "Ordinary input",
        sessionKey: "agent:main:main",
        idempotencyKey: "ordinary-internal-run-authority",
      },
      {
        client: {
          connect: { scopes: ["operator.write"] },
          internal: {
            trustedRunAuthority: "owner",
          },
        } as AgentHandlerArgs["client"],
      },
    );

    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    expect(mocks.agentCommand.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({
        senderIsOwner: false,
      }),
    );
  });

  it("records owner authority on the session entry when an admin client drives the turn", async () => {
    mockMainSessionEntry({ sessionId: "existing-session-id" });
    const getCapturedEntry = captureUpdatedMainEntry();
    mocks.agentCommand.mockResolvedValue({
      payloads: [{ text: "ok" }],
      meta: { durationMs: 100 },
    });

    await invokeAgent(
      {
        message: "Schedule the deploy check",
        sessionKey: "agent:main:main",
        idempotencyKey: "owner-authority-stamp",
      },
      {
        client: {
          connect: { scopes: ["operator.admin"] },
        } as AgentHandlerArgs["client"],
      },
    );

    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    expect(mocks.agentCommand.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ senderIsOwner: true, ownerAuthoritySource: "connection" }),
    );
    expect(getCapturedEntry()).toEqual(expect.objectContaining({ ownerAuthority: true }));
  });

  it("keeps owner authority for a platform-initiated re-entry into an owner session", async () => {
    // A job completion / needs-input callback arrives on the synthetic
    // WRITE-scope plugin client. Without inheritance the owner-only tools
    // (oc_cron, webhook, ...) vanish for exactly the turn that must schedule
    // follow-up work.
    mockMainSessionEntry({ sessionId: "existing-session-id", ownerAuthority: true });
    mocks.updateSessionStoreKeys.mockResolvedValue(undefined);
    mocks.agentCommand.mockResolvedValue({
      payloads: [{ text: "ok" }],
      meta: { durationMs: 100 },
    });

    await invokeAgent(
      {
        message: "Job 4d20d031 finished.",
        sessionKey: "agent:main:main",
        idempotencyKey: "job-callback-owner-inherit",
      },
      {
        client: {
          connect: { scopes: ["operator.write"] },
        } as AgentHandlerArgs["client"],
      },
    );

    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    expect(mocks.agentCommand.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ senderIsOwner: true }));
  });

  it("keeps owner authority for an internal system-entry callback on the synthetic gateway client (#421)", async () => {
    // A timer callback (cron sessionInput) dispatches on the real synthetic
    // plugin client: role "operator", operator.write scope, backend runtime
    // client info, with the server-granted internal system-entry permission.
    // That client shape matches the operator-write provenance default, so
    // without the system-entry carve-out the run is mislabelled external_user:
    // owner inheritance is skipped and the callback counts as user engagement.
    mockMainSessionEntry({ sessionId: "existing-session-id", ownerAuthority: true });
    mocks.updateSessionStoreKeys.mockResolvedValue(undefined);
    mocks.recordExternalUserActivity.mockClear();
    mocks.agentCommand.mockResolvedValue({
      payloads: [{ text: "ok" }],
      meta: { durationMs: 100 },
    });

    await invokeAgent(
      {
        message: "Timer fired: re-check the deploy.",
        sessionKey: "agent:main:main",
        inputSystemEntry: {
          type: "timer-callback",
          text: "Timer fired: re-check the deploy.",
          idempotencyKey: "timer-callback:attempt-1",
        },
        idempotencyKey: "timer-callback-owner-inherit",
      },
      {
        client: {
          connect: {
            role: "operator",
            scopes: ["operator.write"],
            client: { id: "gateway-client", mode: "backend" },
          },
          internal: { allowInternalSystemEntry: true },
        } as AgentHandlerArgs["client"],
      },
    );

    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    expect(mocks.agentCommand.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({
        senderIsOwner: true,
      }),
    );
    expect(mocks.recordExternalUserActivity).not.toHaveBeenCalled();
  });

  it("does not let an internal system-entry callback create owner authority in a non-owner session", async () => {
    // The security boundary of the carve-out above: dropping the external_user
    // tag must not by itself confer owner. Inheritance still requires the
    // session to have been driven by an admin-scoped client at some point.
    primeMainAgentRun();

    await invokeAgent(
      {
        message: "Timer fired in a session the owner never drove.",
        sessionKey: "agent:main:main",
        inputSystemEntry: {
          type: "timer-callback",
          text: "Timer fired in a session the owner never drove.",
          idempotencyKey: "timer-callback:non-owner",
        },
        idempotencyKey: "timer-callback-no-owner-grant",
      },
      {
        client: {
          connect: {
            role: "operator",
            scopes: ["operator.write"],
            client: { id: "gateway-client", mode: "backend" },
          },
          internal: { allowInternalSystemEntry: true },
        } as AgentHandlerArgs["client"],
      },
    );

    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    expect(mocks.agentCommand.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ senderIsOwner: false }));
  });

  it("does not grant owner authority to an external user reaching an owner session", async () => {
    mockMainSessionEntry({ sessionId: "existing-session-id", ownerAuthority: true });
    mocks.updateSessionStoreKeys.mockResolvedValue(undefined);
    mocks.agentCommand.mockResolvedValue({
      payloads: [{ text: "ok" }],
      meta: { durationMs: 100 },
    });

    await invokeAgent(
      {
        message: "hello",
        sessionKey: "agent:main:main",
        inputProvenance: { kind: "external_user", sourceChannel: "whatsapp" },
        idempotencyKey: "external-user-no-owner-inherit",
      },
      {
        client: {
          connect: { scopes: ["operator.write"] },
        } as AgentHandlerArgs["client"],
      },
    );

    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    expect(mocks.agentCommand.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ senderIsOwner: false }));
  });

  it("keeps owner authority for an internal re-entry on callGateway's own backend client", async () => {
    // The 0.3.208 flip's mechanism A (planning/oc-cron-owner-only-flip.md):
    // subagent control, orphan recovery, ACP spawn and agent-via-gateway all
    // re-enter through this handler on `callGateway`, whose connection is role
    // "operator" with the write scope and a backend gateway-client -- exactly
    // the shape that defaulted to external_user provenance and skipped the
    // session's owner authority, so the owner's own session lost `oc_cron`
    // mid-conversation. The default classifies the transport and now decides
    // nothing; the session's stamp does.
    mockMainSessionEntry({ sessionId: "existing-session-id", ownerAuthority: true });
    mocks.updateSessionStoreKeys.mockResolvedValue(undefined);
    mocks.agentCommand.mockResolvedValue({
      payloads: [{ text: "ok" }],
      meta: { durationMs: 100 },
    });

    await invokeAgent(
      {
        message: "Worker 3 needs input on the deploy check.",
        sessionKey: "agent:main:main",
        idempotencyKey: "internal-re-entry-owner-inherit",
      },
      {
        client: {
          connect: {
            role: "operator",
            scopes: ["operator.write"],
            client: { id: "gateway-client", mode: "backend" },
          },
        } as AgentHandlerArgs["client"],
      },
    );

    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    expect(mocks.agentCommand.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ senderIsOwner: true, ownerAuthoritySource: "session-stamp" }),
    );
  });

  it("does not let a write-scoped backend client mint the session's owner stamp", async () => {
    // The other half of the boundary: a client that carries no owner authority
    // of its own cannot create an owner session it could come back to.
    mockMainSessionEntry({ sessionId: "existing-session-id" });
    const getCapturedEntry = captureUpdatedMainEntry();
    mocks.agentCommand.mockResolvedValue({
      payloads: [{ text: "ok" }],
      meta: { durationMs: 100 },
    });

    await invokeAgent(
      {
        message: "Schedule the deploy check",
        sessionKey: "agent:main:main",
        idempotencyKey: "write-scoped-no-owner-stamp",
      },
      {
        client: {
          connect: {
            role: "operator",
            scopes: ["operator.write"],
            client: { id: "gateway-client", mode: "backend" },
          },
        } as AgentHandlerArgs["client"],
      },
    );

    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    expect(mocks.agentCommand.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ senderIsOwner: false, ownerAuthoritySource: "none" }),
    );
    expect(getCapturedEntry()?.ownerAuthority).toBeUndefined();
  });

  it("leaves a session that never ran as owner without owner authority", async () => {
    primeMainAgentRun();

    await invokeAgent(
      {
        message: "Job finished.",
        sessionKey: "agent:main:main",
        idempotencyKey: "no-established-owner-authority",
      },
      {
        client: {
          connect: { scopes: ["operator.write"] },
        } as AgentHandlerArgs["client"],
      },
    );

    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    expect(mocks.agentCommand.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ senderIsOwner: false }));
  });

  it("handles missing cliSessionIds gracefully", async () => {
    mockMainSessionEntry({});

    const capturedEntry = await runMainAgentAndCaptureEntry("test-idem-2");
    expect(capturedEntry).toBeDefined();
    // Should be undefined, not cause an error
    expect(capturedEntry?.cliSessionIds).toBeUndefined();
    expect(capturedEntry?.claudeCliSessionId).toBeUndefined();
  });

  it("prunes legacy main alias keys when writing a canonical session entry", async () => {
    mocks.loadSessionEntry.mockReturnValue({
      cfg: {
        session: { mainKey: "work" },
        agents: { list: [{ id: "main", default: true }] },
      },
      storePath: "/tmp/sessions.json",
      entry: {
        sessionId: "existing-session-id",
        updatedAt: Date.now(),
      },
      canonicalKey: "agent:main:work",
    });

    let capturedStore: Record<string, unknown> | undefined;
    mocks.updateSessionStoreKeys.mockImplementation(async ({ mutate: updater }) => {
      const store: Record<string, unknown> = {
        "agent:main:work": { sessionId: "existing-session-id", updatedAt: 10 },
        "agent:main:MAIN": { sessionId: "legacy-session-id", updatedAt: 5 },
      };
      await updater(store);
      capturedStore = store;
    });

    mocks.agentCommand.mockResolvedValue({
      payloads: [{ text: "ok" }],
      meta: { durationMs: 100 },
    });

    await invokeAgent(
      {
        message: "test",
        agentId: "main",
        sessionKey: "main",
        idempotencyKey: "test-idem-alias-prune",
      },
      { reqId: "3" },
    );

    expect(mocks.updateSessionStoreKeys).toHaveBeenCalled();
    expect(capturedStore).toBeDefined();
    expect(capturedStore?.["agent:main:work"]).toBeDefined();
    expect(capturedStore?.["agent:main:MAIN"]).toBeUndefined();
  });

  // There is no typed `/new` or `/reset` (operator ruling, 2026-09-24): the
  // operator's own text reaches the model as sent, in the chat it was sent to.
  it.each([
    ["an admin", ["operator.admin"]],
    ["a write-scoped caller", ["operator.write"]],
  ])("passes %s's /new and /reset to the model as words, with no reset", async (_who, scopes) => {
    for (const text of ["/new", "/reset", "/reset check status", "/NEW"]) {
      primeMainAgentRun({ sessionId: "existing-session-id" });
      mocks.performGatewaySessionReset.mockClear();
      mocks.agentCommand.mockClear();

      const respond = await invokeAgent(
        {
          message: text,
          sessionKey: "agent:main:main",
          idempotencyKey: `test-idem-words-${scopes[0]}-${text}`,
        },
        {
          reqId: "4",
          client: { connect: { scopes } } as AgentHandlerArgs["client"],
        },
      );

      await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
      expect(mocks.performGatewaySessionReset, text).not.toHaveBeenCalled();
      expect(respond, text).not.toHaveBeenCalledWith(false, undefined, expect.anything());
      const call = mocks.agentCommand.mock.calls.at(-1)?.[0] as
        | { message?: string; sessionId?: string; parseInlineDirectives?: boolean }
        | undefined;
      // The timestamp stamp may lead; the operator's words end the message intact.
      expect(call?.message?.endsWith(text), text).toBe(true);
      expect(call?.message, text).not.toContain("Session Startup");
      expect(call?.sessionId, text).toBe("existing-session-id");
      // The operator's other directives are untouched: only the reset is gone.
      expect(call?.parseInlineDirectives, text).toBeUndefined();
    }
  });

  it("rejects malformed agent session keys early in agent handler", async () => {
    mocks.agentCommand.mockClear();
    const respond = await invokeAgent(
      {
        message: "test",
        sessionKey: "agent:main",
        idempotencyKey: "test-malformed-session-key",
      },
      { reqId: "4" },
    );

    expect(mocks.agentCommand).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        message: expect.stringContaining("malformed session key"),
      }),
    );
  });

  /**
   * CHUNK 13 PIN -- agent.identity.get refuses an agent that does not exist.
   *
   * `resolveAssistantIdentity` is a RENDERER: handed an unknown id it falls
   * through to DEFAULT_ASSISTANT_IDENTITY, which is right for painting a chat
   * that has no agent and wrong for a lookup. Before this guard the RPC
   * answered a fabricated `{ name: "Assistant", avatar: "A" }` for an agent
   * that had never existed or had been deleted -- a successful response
   * describing nothing (verify-44's refusal audit).
   *
   * Nothing was relying on it: `agent.identity.get` has no caller in the
   * runtime, the UI, the plugin, services or the browser extension. It is an
   * advertised method with no consumer, which is why the fabrication survived.
   */
  it("refuses an unknown agent id, in the sentence the other agent RPCs use", async () => {
    mocks.listAgentIds.mockReturnValue(["main"]);
    mocks.loadConfigReturn = { agents: { list: [{ id: "main", default: true }] } };

    const respond = await invokeAgentIdentityGet({ agentId: "ghost" }, { reqId: "identity-unknown" });

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        message: 'invalid agent.identity.get params: unknown agent id "ghost"',
      }),
    );
  });

  it("refuses an unknown agent reached through a session key", async () => {
    // A session whose agent was deleted is the same fabrication by another
    // door: the key resolves to an id that is no longer registered.
    //
    // This suite DOUBLES `resolveAgentIdFromSessionKey`, so the key string
    // alone decides nothing -- the double is what the handler reads, and left
    // at its default it answers "main" and the test would pass for the wrong
    // reason (a registered agent, no refusal, green).
    mocks.resolveAgentIdFromSessionKey.mockReturnValue("ghost");
    mocks.listAgentIds.mockReturnValue(["main"]);
    mocks.loadConfigReturn = { agents: { list: [{ id: "main", default: true }] } };

    const respond = await invokeAgentIdentityGet({ sessionKey: "agent:ghost:main" }, { reqId: "identity-unknown-key" });

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        message: expect.stringContaining('unknown agent id "ghost"'),
      }),
    );
  });

  it("CONTROL: a registered agent still answers with its own identity", async () => {
    // Without this the refusal above would pass just as well against a handler
    // that had stopped answering altogether.
    mocks.listAgentIds.mockReturnValue(["main", "ada"]);
    mocks.loadConfigReturn = {
      agents: {
        list: [{ id: "main", default: true }, { id: "ada" }],
      },
    };
    // Its name is on its contact card (36c23b5cd3), in a store of this test's own.
    setOrchestrationDbPathForTests(":memory:");
    try {
      nameAgentsForTests({ ada: "Ada" });

      const respond = await invokeAgentIdentityGet({ agentId: "ada" }, { reqId: "identity-known" });

      expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ agentId: "ada", name: "Ada" }), undefined);
    } finally {
      closeOrchestrationDb();
      setOrchestrationDbPathForTests(null);
    }
  });

  it("CONTROL: with no agentId and no sessionKey it still answers for the default", async () => {
    // The guard must fire only when the caller NAMED an agent. A config with
    // no agents.list resolves its default to "main", which is legitimately
    // unregistered -- a blanket check would refuse a fresh install its own
    // identity.
    mocks.loadConfigReturn = {};

    const respond = await invokeAgentIdentityGet({}, { reqId: "identity-default" });

    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ agentId: "main" }), undefined);
  });

  it("rejects malformed session keys in agent.identity.get", async () => {
    const respond = await invokeAgentIdentityGet(
      {
        sessionKey: "agent:main",
      },
      { reqId: "5" },
    );

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        message: expect.stringContaining("malformed session key"),
      }),
    );
  });
});

describe("a run a non-owner started, that no model could answer", () => {
  const as = (scope: string) => ({ connect: { scopes: [scope] } }) as AgentHandlerArgs["client"];

  it("is answered neutrally to its starter, and with the full reason to the owner who asks again", async () => {
    const runId = "agent-owner-asks-later";
    const account = "Work (openai-codex:work)";
    mocks.resolveAgentIdFromSessionKey.mockReturnValue("main");
    primeMainAgentRun();
    mocks.persistChatRequestFailureInSessionLane.mockReset().mockResolvedValue({ ok: true, recorded: true });
    mocks.agentCommand.mockRejectedValueOnce(
      createModelFallbackFailureError({ message: `All models failed (1): ${account} hit its limit`, attempts: [] }),
    );
    const context = makeContext();
    const ask = async (scope: string) => {
      const respond = vi.fn();
      await invokeAgent(
        { message: "Hello", agentId: "main", sessionKey: "agent:main:main", idempotencyKey: runId },
        { respond, reqId: runId, context, client: as(scope) },
      );
      return respond;
    };

    const starter = await ask("operator.write");
    await waitForAssertion(() => expect(starter).toHaveBeenCalledTimes(2));
    expect(JSON.stringify(starter.mock.calls[1]?.slice(0, 3))).toContain(CONTACT_FAILURE_TEXT);
    expect(JSON.stringify(starter.mock.calls[1]?.slice(0, 3))).not.toContain(account);

    expect(JSON.stringify((await ask("operator.admin")).mock.calls)).toContain(account);
    expect(JSON.stringify((await ask("operator.write")).mock.calls)).not.toContain(account);
  });
});

describe("agent.wait", () => {
  async function invokeAgentWait(runId: string) {
    const respond = vi.fn();
    await agentHandlers["agent.wait"]({
      params: { runId, timeoutMs: 1 },
      respond: respond as never,
      context: makeContext(),
      req: { type: "req", id: `wait-${runId}`, method: "agent.wait" },
      client: null,
      isWebchatConnect: () => false,
    });
    return respond;
  }

  it("says a run still waiting in a lane is queued, and behind how many now", async () => {
    // Protocol test 3: the wait expired for 91 s with no reason while the turn
    // sat behind four runs on `main`.
    resetQueuedRunsForTest();
    noteRunQueued({
      runId: "run-queued",
      sessionKey: "agent:main:subagent:worker",
      lane: "main",
      info: { queuedAhead: 3, activeCount: 4, current: () => ({ queuedAhead: 1, activeCount: 4 }) },
      now: 1_000,
    });
    try {
      const respond = await invokeAgentWait("run-queued");

      expect(respond).toHaveBeenCalledWith(true, {
        runId: "run-queued",
        status: "timeout",
        waitExpired: true,
        queued: { lane: "main", queuedAhead: 1, activeCount: 4, queuedAt: 1_000 },
      });
    } finally {
      resetQueuedRunsForTest();
    }
  });

  it("CONTROL: a wait on a run that is not waiting in a lane expires as before", async () => {
    const respond = await invokeAgentWait("run-not-queued");

    expect(respond).toHaveBeenCalledWith(true, { runId: "run-not-queued", status: "timeout", waitExpired: true });
  });
});

describe("the load governor's spawn gate", () => {
  // A manager's worker: an existing team-chat session with no registry run.
  const workerKey = "agent:main:subagent:a2a-worker";
  const governorChokes: string[] = [];

  function primeWorkerWhileShedding() {
    // Earlier cases leave these pointing elsewhere (an agent "ghost", say).
    mocks.loadConfigReturn = {};
    mocks.resolveAgentIdFromSessionKey.mockReturnValue("main");
    mocks.listAgentIds.mockReturnValue(["main"]);
    mocks.loadSessionEntry.mockReset();
    mocks.loadSessionEntry.mockReturnValue({
      cfg: {},
      storePath: "/tmp/sessions.json",
      entry: {
        sessionId: "worker-session",
        updatedAt: Date.now(),
        spawnedBy: "agent:main:subagent:a2a-manager",
        role: "worker",
      },
      canonicalKey: workerKey,
    });
    mocks.updateSessionStoreKeys.mockResolvedValue(undefined);
    mocks.getSubagentRunByChildSessionKey.mockReturnValue(undefined);
    mocks.agentCommand.mockClear();
    mocks.agentCommand.mockResolvedValue({ payloads: [{ text: "ok" }], meta: { durationMs: 1 } });
    governorChokes.length = 0;
    mocks.governorDecision = (choke) => {
      governorChokes.push(choke);
      return {
        allow: false,
        wouldDeny: true,
        posture: "shed",
        mode: "enforce",
        reason: "paused",
        retryAfterMs: 30_000,
      };
    };
  }

  it("does not take a team worker's wake on the subagent lane for a spawn", async () => {
    // The session-input queue sends a team worker's turns to the subagent lane
    // (session-input/turn-lane.ts). Read as a spawn, the governor refused it
    // under pressure and the teammate's message was dropped after its retries.
    primeWorkerWhileShedding();
    try {
      await invokeAgent(
        { message: "Part 3 changed", sessionKey: workerKey, idempotencyKey: "worker-wake", lane: "subagent" },
        {
          client: {
            connect: { scopes: ["operator.write"] },
            internal: { allowRemoteAuthorAttribution: true },
          } as AgentHandlerArgs["client"],
        },
      );

      await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
      expect(mocks.agentCommand.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ lane: "subagent" }));
      expect(governorChokes).not.toContain("subagent-spawn");
    } finally {
      mocks.governorDecision = undefined;
    }
  });

  it("leaves a queued row for a registered helper on the subagent lane while shedding", async () => {
    // The reroute to the nested lane is for steer and announce, the control
    // messages that reduce load. A teammate's message to a sessions_spawn
    // helper is its ordinary work: the nested lane is one wide and shared
    // with cron's inner operations.
    primeWorkerWhileShedding();
    const registeredRun = {
      runId: "run-old",
      childSessionKey: workerKey,
      controllerSessionKey: "agent:main:main",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "write part 3",
      cleanup: "keep" as const,
      createdAt: 1,
      startedAt: 2,
      endedAt: 3,
      outcome: { status: "ok" as const },
    };
    mocks.getSubagentRunByChildSessionKey.mockReturnValue(registeredRun);
    mocks.replaceSubagentRunAfterSteer.mockReturnValue(true);
    mocks.governorStatus = () => ({ enabled: true, mode: "enforce", posture: "shed" });
    try {
      await invokeAgent(
        { message: "Part 3 changed", sessionKey: workerKey, idempotencyKey: "helper-wake", lane: "subagent" },
        {
          client: {
            connect: { scopes: ["operator.write"] },
            internal: { allowRemoteAuthorAttribution: true },
          } as AgentHandlerArgs["client"],
        },
      );
      await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
      expect(mocks.agentCommand.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ lane: "subagent" }));

      // CONTROL: the same request from an ordinary connection is a steer, rerouted.
      mocks.agentCommand.mockClear();
      await invokeAgent(
        { message: "steer", sessionKey: workerKey, idempotencyKey: "helper-steer", lane: "subagent" },
        { client: { connect: { scopes: ["operator.write"] } } as AgentHandlerArgs["client"] },
      );
      await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
      expect(mocks.agentCommand.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ lane: "nested" }));
    } finally {
      mocks.governorDecision = undefined;
      mocks.governorStatus = undefined;
      mocks.getSubagentRunByChildSessionKey.mockReset();
      mocks.replaceSubagentRunAfterSteer.mockReset();
    }
  });

  it("CONTROL: still refuses a new run on the subagent lane from an ordinary connection while shedding", async () => {
    primeWorkerWhileShedding();
    try {
      const respond = await invokeAgent(
        { message: "start", sessionKey: workerKey, idempotencyKey: "spawn-like", lane: "subagent" },
        { client: { connect: { scopes: ["operator.write"] } } as AgentHandlerArgs["client"] },
      );

      expect(governorChokes).toContain("subagent-spawn");
      expect(respond).toHaveBeenCalledWith(false, undefined, expect.objectContaining({ message: "paused" }));
      expect(mocks.agentCommand).not.toHaveBeenCalled();
    } finally {
      mocks.governorDecision = undefined;
    }
  });
});

describe("the operator's words to a running session", () => {
  // Protocol test 4 (mai, 2026-11-16): spoken in a worker's chat 16 s into its
  // run, the message waited 86 s for the run to end, past five tool-call seams.
  function runOn(sessionId: string) {
    setActiveEmbeddedRun(sessionId, {
      queueMessage: async () => {},
      steerCustom: (message: unknown) => message as object,
      steerMessage: (message: unknown) => message as object,
      isStreaming: () => true,
      isCompacting: () => false,
      abort: () => {},
    } as Parameters<typeof setActiveEmbeddedRun>[1]);
  }

  function prime(sessionId: string) {
    // Earlier cases leave these pointing elsewhere (an agent "ghost", say).
    mocks.loadConfigReturn = {};
    mocks.resolveAgentIdFromSessionKey.mockReturnValue("main");
    mocks.listAgentIds.mockReturnValue(["main"]);
    mocks.loadSessionEntry.mockReset();
    mockMainSessionEntry({ sessionId });
    mocks.updateSessionStoreKeys.mockResolvedValue(undefined);
    mocks.agentCommand.mockClear();
    mocks.agentCommand.mockResolvedValue({ payloads: [{ text: "ok" }], meta: { durationMs: 1 } });
    mocks.chatSend.mockReset();
  }

  it("join the running turn through the web chat's mid-turn door instead of waiting behind it", async () => {
    prime("running-session");
    runOn("running-session");
    try {
      await invokeAgent({
        message: "Make Part 2 a numbered list.",
        agentId: "main",
        sessionKey: "agent:main:main",
        idempotencyKey: "join-running",
      });

      expect(mocks.chatSend).toHaveBeenCalledOnce();
      const handedOff = mocks.chatSend.mock.calls[0]?.[0] as { params: unknown } | undefined;
      expect(handedOff?.params).toEqual({
        sessionKey: "agent:main:main",
        message: "Make Part 2 a numbered list.",
        idempotencyKey: "join-running",
      });
      expect(mocks.agentCommand).not.toHaveBeenCalled();
    } finally {
      runsTesting.resetActiveEmbeddedRuns();
    }
  });

  // T-9d2b4e6a1f37: every send from the chat page carries the page's context (`extraSystemPrompt`), and a scheduled
  // task's run on mai kept such a send waiting 36 s (26 Nov 2026, 23:32:41).
  it("join with the page's own context for the operator's words, which goes on through chat.send", async () => {
    prime("running-with-context");
    runOn("running-with-context");
    try {
      await invokeAgent(
        {
          message: "Make Part 2 a numbered list.",
          agentId: "main",
          sessionKey: "agent:main:main",
          idempotencyKey: "join-with-context",
          extraSystemPrompt: "Panels note.",
        },
        { client: { connect: { scopes: ["operator.admin"] } } as AgentHandlerArgs["client"] },
      );

      expect(mocks.chatSend).toHaveBeenCalledOnce();
      const handedOff = mocks.chatSend.mock.calls[0]?.[0] as { params: unknown } | undefined;
      expect(handedOff?.params).toEqual({
        sessionKey: "agent:main:main",
        message: "Make Part 2 a numbered list.",
        idempotencyKey: "join-with-context",
        extraSystemPrompt: "Panels note.",
      });
      expect(mocks.agentCommand).not.toHaveBeenCalled();
    } finally {
      runsTesting.resetActiveEmbeddedRuns();
    }
  });

  it("keep their own dispatch when a sender who is not the owner carries that context", async () => {
    prime("running-non-owner");
    runOn("running-non-owner");
    try {
      await invokeAgent(
        {
          message: "Make Part 2 a numbered list.",
          agentId: "main",
          sessionKey: "agent:main:main",
          idempotencyKey: "non-owner-context",
          extraSystemPrompt: "Panels note.",
        },
        { client: { connect: { scopes: ["operator.write"] } } as AgentHandlerArgs["client"] },
      );

      expect(mocks.chatSend).not.toHaveBeenCalled();
      await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    } finally {
      runsTesting.resetActiveEmbeddedRuns();
    }
  });

  it("CONTROL: start a turn of their own on an idle session", async () => {
    prime("idle-session");

    await invokeAgent({
      message: "Make Part 2 a numbered list.",
      agentId: "main",
      sessionKey: "agent:main:main",
      idempotencyKey: "idle-send",
    });

    await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
    expect(mocks.chatSend).not.toHaveBeenCalled();
  });

  it("answer the retry of a handed-off message the same way after the run has ended, not with a second turn", async () => {
    prime("retry-session");
    mocks.chatSend.mockImplementation(({ respond }: { respond: (ok: boolean, payload: unknown) => void }) => {
      respond(true, { runId: "join-retry", status: "started", sessionKey: "agent:main:main" });
    });
    const context = makeContext();
    const request = {
      message: "Make Part 2 a numbered list.",
      agentId: "main",
      sessionKey: "agent:main:main",
      idempotencyKey: "join-retry",
    };
    runOn("retry-session");
    try {
      await invokeAgent(request, { context });
    } finally {
      runsTesting.resetActiveEmbeddedRuns();
    }

    // The run has ended; the client retries the same request.
    const retried = await invokeAgent(request, { context });

    expect(mocks.chatSend).toHaveBeenCalledOnce();
    expect(retried).toHaveBeenCalledWith(
      true,
      { runId: "join-retry", status: "started", sessionKey: "agent:main:main" },
      undefined,
      { cached: true },
    );
    expect(mocks.agentCommand).not.toHaveBeenCalled();
  });

  it("answer a retry with the failure when the hand-off failed after its acknowledgement", async () => {
    prime("failing-session");
    const failure = { code: "UNAVAILABLE", message: "dispatch failed" };
    mocks.chatSend.mockImplementation(
      ({ respond }: { respond: (ok: boolean, payload?: unknown, error?: unknown) => void }) => {
        respond(true, { runId: "join-fails", status: "started" });
        respond(false, { runId: "join-fails", status: "error" }, failure);
      },
    );
    const context = makeContext();
    const request = {
      message: "Make Part 2 a numbered list.",
      agentId: "main",
      sessionKey: "agent:main:main",
      idempotencyKey: "join-fails",
    };
    runOn("failing-session");
    try {
      await invokeAgent(request, { context });
    } finally {
      runsTesting.resetActiveEmbeddedRuns();
    }

    const retried = await invokeAgent(request, { context });

    expect(retried).toHaveBeenCalledWith(false, { runId: "join-fails", status: "error" }, failure, { cached: true });
    expect(mocks.agentCommand).not.toHaveBeenCalled();
  });

  it("CONTROL: the passthrough agent's session keeps its own turn, run or no run", async () => {
    // chat.send does not serve the passthrough agent (isAuthorizedSessionAgent).
    const sessionKey = "agent:passthrough:auto-title:join";
    prime("passthrough-session");
    mocks.resolveAgentIdFromSessionKey.mockReturnValue("passthrough");
    mocks.loadSessionEntry.mockReturnValue({
      cfg: { agents: { list: [{ id: "main", default: true }] } },
      storePath: "/tmp/sessions.json",
      entry: { sessionId: "passthrough-session", updatedAt: Date.now() },
      canonicalKey: sessionKey,
    });
    runOn("passthrough-session");
    try {
      await invokeAgent({
        message: "Generate a title",
        agentId: "passthrough",
        sessionKey,
        idempotencyKey: "passthrough-send",
      });

      await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
      expect(mocks.chatSend).not.toHaveBeenCalled();
    } finally {
      runsTesting.resetActiveEmbeddedRuns();
      mocks.resolveAgentIdFromSessionKey.mockReturnValue("main");
    }
  });

  it("CONTROL: a request with a dispatch of its own keeps it on a running session", async () => {
    prime("running-session-2");
    runOn("running-session-2");
    try {
      await invokeAgent({
        message: "Part 3 changed",
        agentId: "main",
        sessionKey: "agent:main:main",
        idempotencyKey: "nested-send",
        lane: "nested",
      });

      await waitForAssertion(() => expect(mocks.agentCommand).toHaveBeenCalled());
      expect(mocks.chatSend).not.toHaveBeenCalled();
    } finally {
      runsTesting.resetActiveEmbeddedRuns();
    }
  });
});
