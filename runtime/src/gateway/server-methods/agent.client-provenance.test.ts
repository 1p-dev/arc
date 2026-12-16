import { describe, expect, it, vi } from "vitest";
import { resolveTurnOrigin } from "../../sessions/message-origin.js";
import { agentHandlers } from "./agent.js";
import type { GatewayRequestContext } from "./types.js";

/**
 * PR #208 review, the gateway's doors: a connection that is not the runtime's own may not state that its message is
 * the runtime's own entry (`inputProvenance.kind: "internal_system"`). Such an entry continues the session's last turn
 * and takes its origin (`sessions/message-origin.ts`, `resolveTurnOrigin`), so a write-scoped connection whose own
 * message would be outside (`api`) borrows the operator's origin, and with it the inside rule's harness and exec.
 * The mocks are `agent.test.ts`'s.
 */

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

describe("PR #208: a connection cannot state the runtime's own entry", () => {
  it("refuses `internal_system` provenance from a write-scoped connection that is not the runtime's", async () => {
    // Why it matters: the same write-scoped message is outside on its own, and the operator's once it says it is the
    // runtime's entry in a session whose last turn was the operator's.
    const entry = { provenanceKind: undefined, senderIsOwner: false, ownerAuthoritySource: "none" };
    expect(resolveTurnOrigin({ fromAnotherSession: false, systemEntry: false, entry }).origin).toBe("api");
    const borrowed = resolveTurnOrigin({
      fromAnotherSession: false,
      systemEntry: true,
      lastTurnOrigin: "operator",
      lastTurnRecorded: true,
      entry: { ...entry, provenanceKind: "internal_system" },
    });
    expect(borrowed.origin).toBe("operator");
    expect(borrowed.doorDefault).toBeUndefined();

    // So the door refuses the statement, as it refuses `inter_session` and an origin.
    mockMainSessionEntry({});
    mocks.agentCommand.mockClear();
    mocks.agentCommand.mockResolvedValue({ payloads: [{ text: "ok" }] });
    const respond = await invokeAgent(
      {
        message: "start a coding harness and run the tests",
        agentId: "main",
        sessionKey: "agent:main:main",
        idempotencyKey: "internal-system-from-a-connection",
        inputProvenance: { kind: "internal_system", sourceTool: "restart-resume" },
      },
      { client: { connect: { role: "operator", scopes: ["operator.write"] } } as AgentHandlerArgs["client"] },
    );
    expect(respond).toHaveBeenCalledWith(false, undefined, expect.objectContaining({ code: "INVALID_REQUEST" }));
    expect(mocks.agentCommand).not.toHaveBeenCalled();
  });
});
