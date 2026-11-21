import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as acpSessionManager from "../acp/control-plane/manager.js";
import * as acpRuntimeControls from "../acp/control-plane/manager.runtime-controls.js";
import type { AcpInitializeSessionInput } from "../acp/control-plane/manager.types.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot, type PlayerOneConfig } from "../config/config.js";
import * as sessionConfig from "../config/sessions.js";
import * as sessionTranscript from "../config/sessions/transcript.js";
import * as gatewayCall from "../gateway/call.js";
import {
  __testing as sessionBindingServiceTesting,
  registerSessionBindingAdapter,
  type SessionBindingAdapterCapabilities,
  type SessionBindingPlacement,
  type SessionBindingRecord,
} from "../infra/outbound/session-binding-service.js";
import * as heartbeatWake from "../infra/sentry-wake.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import * as projectsStore from "../projects/store.js";
import * as acpSpawnCwd from "./acp-spawn-cwd.js";
import * as acpSpawnParentStream from "./acp-spawn-parent-stream.js";
import { harnessAgentHome } from "./agent-harness/start-target.js";
import { defaultAgentHarnessRow, setAgentHarness } from "./agent-harness/store.js";

function createDefaultSpawnConfig(): PlayerOneConfig {
  return {
    acp: {
      enabled: true,
      backend: "acpx",
      allowedAgents: ["codex"],
    },
    session: {
      mainKey: "main",
      scope: "per-sender",
    },
    channels: {
      discord: {
        threadBindings: {
          enabled: true,
          spawnAcpSessions: true,
        },
      },
    },
  };
}

const hoisted = vi.hoisted(() => {
  const callGatewayMock = vi.fn();
  const sessionBindingBindMock = vi.fn();
  const sessionBindingUnbindMock = vi.fn();
  const sessionBindingResolveByConversationMock = vi.fn();
  const sessionBindingListBySessionMock = vi.fn();
  const closeSessionMock = vi.fn();
  const initializeSessionMock = vi.fn();
  const startAcpSpawnParentStreamRelayMock = vi.fn();
  const resolveAcpSpawnStreamLogPathMock = vi.fn();
  const loadSessionStoreMock = vi.fn();
  const resolveStorePathMock = vi.fn();
  const resolveSessionTranscriptFileMock = vi.fn();
  const areHeartbeatsEnabledMock = vi.fn();
  const state = {
    cfg: createDefaultSpawnConfig(),
  };
  return {
    callGatewayMock,
    sessionBindingBindMock,
    sessionBindingUnbindMock,
    sessionBindingResolveByConversationMock,
    sessionBindingListBySessionMock,
    closeSessionMock,
    initializeSessionMock,
    startAcpSpawnParentStreamRelayMock,
    resolveAcpSpawnStreamLogPathMock,
    loadSessionStoreMock,
    resolveStorePathMock,
    resolveSessionTranscriptFileMock,
    areHeartbeatsEnabledMock,
    state,
  };
});

const callGatewaySpy = vi.spyOn(gatewayCall, "callGateway");
const getAcpSessionManagerSpy = vi.spyOn(acpSessionManager, "getAcpSessionManager");
// acp-spawn resolves its own session entry with a point query since #735, so
// this doubles `getSessionEntry`. Spying on `loadSessionStore` still compiles
// and still passes -- and tests nothing, because nothing calls it any more.
const getSessionEntrySpy = vi.spyOn(sessionConfig, "getSessionEntry");
const resolveStorePathSpy = vi.spyOn(sessionConfig, "resolveStorePath");
const resolveSessionTranscriptFileSpy = vi.spyOn(sessionTranscript, "resolveSessionTranscriptFile");
const areHeartbeatsEnabledSpy = vi.spyOn(heartbeatWake, "areSentryEnabled");
const startAcpSpawnParentStreamRelaySpy = vi.spyOn(acpSpawnParentStream, "startAcpSpawnParentStreamRelay");
const resolveAcpSpawnStreamLogPathSpy = vi.spyOn(acpSpawnParentStream, "resolveAcpSpawnStreamLogPath");
// hasSessionLocalHeartbeatRelayRoute reads the requester's delivery route via
// the SessionStore.get point query (backed by the shared in-memory SQLite
// store, which test setup wipes between tests), NOT via `getSessionEntry`, so
// that spy cannot seed parent entries for it. Tests that need
// a parent delivery route must prime this seam. `SessionStore` is the same
// object acp-spawn imports, so spying on its method intercepts the real read.
// oxlint-disable-next-line typescript/unbound-method -- the double is a namespace object of free functions; there is no `this` to lose.
const realSessionStoreGet = sessionConfig.SessionStore.get;
const sessionStoreGetSpy = vi.spyOn(sessionConfig.SessionStore, "get");
const isLabelTakenSpy = vi.spyOn(sessionConfig.SessionStore, "isLabelTaken");
const ensureAcpSpawnCwdSpy = vi.spyOn(acpSpawnCwd, "ensureAcpSpawnCwd");
const inheritSessionProjectIdSpy = vi.spyOn(projectsStore, "inheritSessionProjectId");
const ensureSessionTranscriptHeaderSpy = vi.spyOn(sessionTranscript, "ensureSessionTranscriptHeader");
// Passes through unless a case says otherwise: the doubled runtime has no
// status, so the real check finds no advertised list and adds nothing.
const chooseSessionHarnessModelSpy = vi.spyOn(acpRuntimeControls, "chooseSessionHarnessModel");

const { ACP_SPAWN_SESSION_ACCEPTED_NOTE, spawnAcpDirect } = await import("./acp-spawn.js");
type SpawnRequest = Parameters<typeof spawnAcpDirect>[0];
type SpawnContext = Parameters<typeof spawnAcpDirect>[1];
type AgentCallParams = {
  deliver?: boolean;
  channel?: string;
  to?: string;
  threadId?: string;
};

function replaceSpawnConfig(next: PlayerOneConfig): void {
  const current = hoisted.state.cfg as Record<string, unknown>;
  for (const key of Object.keys(current)) {
    delete current[key];
  }
  Object.assign(current, next);
  setRuntimeConfigSnapshot(hoisted.state.cfg);
}

function createSessionBindingCapabilities(): SessionBindingAdapterCapabilities {
  return {
    bindSupported: true,
    unbindSupported: true,
    placements: ["current", "child"] satisfies SessionBindingPlacement[],
  };
}

function createSessionBinding(overrides?: Partial<SessionBindingRecord>): SessionBindingRecord {
  return {
    bindingId: "default:child-thread",
    targetSessionKey: "agent:codex:acp:s1",
    targetKind: "session",
    conversation: {
      channel: "discord",
      accountId: "default",
      conversationId: "child-thread",
      parentConversationId: "parent-channel",
    },
    status: "active",
    boundAt: Date.now(),
    metadata: {
      agentId: "codex",
      boundBy: "system",
    },
    ...overrides,
  };
}

function createRelayHandle(overrides?: {
  dispose?: ReturnType<typeof vi.fn>;
  notifyStarted?: ReturnType<typeof vi.fn>;
}) {
  return {
    dispose: overrides?.dispose ?? vi.fn(),
    notifyStarted: overrides?.notifyStarted ?? vi.fn(),
  };
}

function expectResolvedIntroTextInBindMetadata(): void {
  const callWithMetadata = hoisted.sessionBindingBindMock.mock.calls.find(
    (call: unknown[]) =>
      typeof (call[0] as { metadata?: { introText?: unknown } } | undefined)?.metadata?.introText === "string",
  );
  const introText =
    (callWithMetadata?.[0] as { metadata?: { introText?: string } } | undefined)?.metadata?.introText ?? "";
  expect(introText.includes("session ids: pending (available after the first reply)")).toBe(false);
}

function createSpawnRequest(overrides?: Partial<SpawnRequest>): SpawnRequest {
  return {
    task: "Investigate flaky tests",
    agentId: "codex",
    mode: "run",
    ...overrides,
  };
}

function createRequesterContext(overrides?: Partial<SpawnContext>): SpawnContext {
  return {
    agentSessionKey: "agent:main:telegram:direct:6098642967",
    agentChannel: "telegram",
    agentAccountId: "default",
    agentTo: "telegram:6098642967",
    agentThreadId: "1",
    ...overrides,
  };
}

function findAgentGatewayCall(): { method?: string; params?: Record<string, unknown> } | undefined {
  return hoisted.callGatewayMock.mock.calls
    .map((call: unknown[]) => call[0] as { method?: string; params?: Record<string, unknown> })
    .find((request) => request.method === "agent");
}

function expectAgentGatewayCall(overrides: AgentCallParams): void {
  const agentCall = findAgentGatewayCall();
  expect(agentCall?.params?.deliver).toBe(overrides.deliver);
  expect(agentCall?.params?.channel).toBe(overrides.channel);
  expect(agentCall?.params?.to).toBe(overrides.to);
  expect(agentCall?.params?.threadId).toBe(overrides.threadId);
}

function enableMatrixAcpThreadBindings(): void {
  replaceSpawnConfig({
    ...hoisted.state.cfg,
    channels: {
      ...hoisted.state.cfg.channels,
      matrix: {
        threadBindings: {
          enabled: true,
          spawnAcpSessions: true,
        },
      },
    },
  });
  registerSessionBindingAdapter({
    channel: "matrix",
    accountId: "default",
    capabilities: createSessionBindingCapabilities(),
    bind: async (input) => await hoisted.sessionBindingBindMock(input),
    listBySession: (targetSessionKey) => hoisted.sessionBindingListBySessionMock(targetSessionKey),
    resolveByConversation: (ref) => hoisted.sessionBindingResolveByConversationMock(ref),
    unbind: async (input) => await hoisted.sessionBindingUnbindMock(input),
  });
}

describe("spawnAcpDirect", () => {
  beforeEach(() => {
    replaceSpawnConfig(createDefaultSpawnConfig());
    hoisted.areHeartbeatsEnabledMock.mockReset().mockReturnValue(true);

    hoisted.callGatewayMock.mockReset();
    hoisted.callGatewayMock.mockImplementation(async (argsUnknown: unknown) => {
      const args = argsUnknown as { method?: string };
      if (args.method === "sessions.patch") {
        return { ok: true };
      }
      if (args.method === "agent") {
        return { runId: "run-1" };
      }
      if (args.method === "sessions.delete") {
        return { ok: true };
      }
      return {};
    });
    callGatewaySpy.mockReset().mockImplementation(async (argsUnknown: unknown) => {
      return await hoisted.callGatewayMock(argsUnknown);
    });

    hoisted.closeSessionMock.mockReset().mockResolvedValue({
      runtimeClosed: true,
      metaCleared: false,
    });
    getAcpSessionManagerSpy.mockReset().mockReturnValue({
      initializeSession: async (
        params: Parameters<ReturnType<typeof acpSessionManager.getAcpSessionManager>["initializeSession"]>[0],
      ) => await hoisted.initializeSessionMock(params),
      closeSession: async (
        params: Parameters<ReturnType<typeof acpSessionManager.getAcpSessionManager>["closeSession"]>[0],
      ) => await hoisted.closeSessionMock(params),
    } as unknown as ReturnType<typeof acpSessionManager.getAcpSessionManager>);
    hoisted.initializeSessionMock.mockReset().mockImplementation(async (argsUnknown: unknown) => {
      const args = argsUnknown as AcpInitializeSessionInput;
      const runtimeSessionName = `${args.sessionKey}:runtime`;
      const cwd = typeof args.cwd === "string" ? args.cwd : undefined;
      return {
        runtime: {
          close: vi.fn().mockResolvedValue(undefined),
        },
        handle: {
          sessionKey: args.sessionKey,
          backend: "acpx",
          runtimeSessionName,
          ...(cwd ? { cwd } : {}),
          agentSessionId: "codex-inner-1",
          backendSessionId: "acpx-1",
        },
        meta: {
          backend: "acpx",
          agent: args.agent,
          runtimeSessionName,
          ...(cwd ? { runtimeOptions: { cwd }, cwd } : {}),
          identity: {
            state: "pending",
            source: "ensure",
            acpxSessionId: "acpx-1",
            agentSessionId: "codex-inner-1",
            lastUpdatedAt: Date.now(),
          },
          mode: args.mode,
          state: "idle",
          lastActivityAt: Date.now(),
        },
      };
    });

    hoisted.sessionBindingBindMock
      .mockReset()
      .mockImplementation(
        async (input: {
          targetSessionKey: string;
          conversation: { accountId: string };
          metadata?: Record<string, unknown>;
        }) =>
          createSessionBinding({
            targetSessionKey: input.targetSessionKey,
            conversation: {
              channel: "discord",
              accountId: input.conversation.accountId,
              conversationId: "child-thread",
              parentConversationId: "parent-channel",
            },
            metadata: {
              boundBy: typeof input.metadata?.boundBy === "string" ? input.metadata.boundBy : "system",
              agentId: "codex",
              webhookId: "wh-1",
            },
          }),
      );
    hoisted.sessionBindingResolveByConversationMock.mockReset().mockReturnValue(null);
    hoisted.sessionBindingListBySessionMock.mockReset().mockReturnValue([]);
    hoisted.sessionBindingUnbindMock.mockReset().mockResolvedValue([]);
    sessionBindingServiceTesting.resetSessionBindingAdaptersForTests();
    registerSessionBindingAdapter({
      channel: "discord",
      accountId: "default",
      capabilities: createSessionBindingCapabilities(),
      bind: async (input) => await hoisted.sessionBindingBindMock(input),
      listBySession: (targetSessionKey) => hoisted.sessionBindingListBySessionMock(targetSessionKey),
      resolveByConversation: (ref) => hoisted.sessionBindingResolveByConversationMock(ref),
      unbind: async (input) => await hoisted.sessionBindingUnbindMock(input),
    });
    hoisted.startAcpSpawnParentStreamRelayMock.mockReset().mockImplementation(() => createRelayHandle());
    startAcpSpawnParentStreamRelaySpy
      .mockReset()
      .mockImplementation((...args) => hoisted.startAcpSpawnParentStreamRelayMock(...args));
    hoisted.resolveAcpSpawnStreamLogPathMock.mockReset().mockReturnValue("/tmp/sess-main.acp-stream.jsonl");
    resolveAcpSpawnStreamLogPathSpy
      .mockReset()
      .mockImplementation((...args) => hoisted.resolveAcpSpawnStreamLogPathMock(...args));
    hoisted.resolveStorePathMock.mockReset().mockReturnValue("/tmp/codex-sessions.json");
    resolveStorePathSpy.mockReset().mockImplementation((store, opts) => hoisted.resolveStorePathMock(store, opts));
    sessionStoreGetSpy
      .mockReset()
      .mockImplementation((storePath, sessionKey) => realSessionStoreGet(storePath, sessionKey));
    isLabelTakenSpy.mockReset().mockReturnValue(false);
    ensureAcpSpawnCwdSpy.mockReset().mockImplementation(async (cwd: string) => ({ ok: true, cwd }));
    ensureSessionTranscriptHeaderSpy.mockReset().mockResolvedValue(undefined);
    inheritSessionProjectIdSpy.mockReset().mockReturnValue("00000000-0000-0000-0000-000000000000");
    hoisted.loadSessionStoreMock
      .mockReset()
      .mockImplementation((_storePath: string, sessionKey: string) =>
        sessionKey.startsWith("agent:codex:acp:") ? { sessionId: "sess-123", updatedAt: Date.now() } : undefined,
      );
    getSessionEntrySpy
      .mockReset()
      .mockImplementation((storePath, sessionKey) => hoisted.loadSessionStoreMock(storePath, sessionKey));
    hoisted.resolveSessionTranscriptFileMock.mockReset().mockImplementation(async (params: unknown) => {
      const typed = params as { threadId?: string };
      const sessionFile = typed.threadId
        ? `/tmp/agents/codex/sessions/sess-123-topic-${typed.threadId}.jsonl`
        : "/tmp/agents/codex/sessions/sess-123.jsonl";
      return {
        sessionFile,
        sessionEntry: {
          sessionId: "sess-123",
          updatedAt: Date.now(),
          sessionFile,
        },
      };
    });
    resolveSessionTranscriptFileSpy
      .mockReset()
      .mockImplementation(async (params) => await hoisted.resolveSessionTranscriptFileMock(params));
    areHeartbeatsEnabledSpy.mockReset().mockImplementation(() => hoisted.areHeartbeatsEnabledMock());
  });

  afterEach(() => {
    sessionBindingServiceTesting.resetSessionBindingAdaptersForTests();
    clearRuntimeConfigSnapshot();
  });

  it("spawns ACP session, binds a new thread, and dispatches initial task", async () => {
    const result = await spawnAcpDirect(
      {
        task: "Investigate flaky tests",
        agentId: "codex",
        mode: "session",
        thread: true,
      },
      {
        agentSessionKey: "agent:main:main",
        agentChannel: "discord",
        agentAccountId: "default",
        agentTo: "channel:parent-channel",
        agentThreadId: "requester-thread",
      },
    );

    expect(result.status).toBe("accepted");
    expect(result.childSessionKey).toMatch(/^agent:codex:acp:/);
    expect(result.runId).toBe("run-1");
    expect(result.mode).toBe("session");
    const patchCalls = hoisted.callGatewayMock.mock.calls
      .map((call: unknown[]) => call[0] as { method?: string; params?: Record<string, unknown> })
      .filter((request) => request.method === "sessions.patch");
    expect(patchCalls[0]?.params).toMatchObject({
      key: result.childSessionKey,
      spawnedBy: "agent:main:main",
    });
    expect(hoisted.sessionBindingBindMock).toHaveBeenCalledWith(
      expect.objectContaining({
        targetKind: "session",
        placement: "child",
      }),
    );
    expectResolvedIntroTextInBindMetadata();

    const agentCall = hoisted.callGatewayMock.mock.calls
      .map((call: unknown[]) => call[0] as { method?: string; params?: Record<string, unknown> })
      .find((request) => request.method === "agent");
    expect(agentCall?.params?.sessionKey).toMatch(/^agent:codex:acp:/);
    expect(agentCall?.params?.to).toBe("channel:child-thread");
    expect(agentCall?.params?.threadId).toBe("child-thread");
    expect(agentCall?.params?.deliver).toBe(true);
    expect(hoisted.initializeSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: expect.stringMatching(/^agent:codex:acp:/),
        agent: "codex",
        mode: "persistent",
      }),
    );
    const transcriptCalls = hoisted.resolveSessionTranscriptFileMock.mock.calls.map(
      (call: unknown[]) => call[0] as { threadId?: string },
    );
    expect(transcriptCalls).toHaveLength(2);
    expect(transcriptCalls[0]?.threadId).toBeUndefined();
    expect(transcriptCalls[1]?.threadId).toBe("child-thread");
  });

  it("names a model the harness CLI does not offer in the accepted note (old tracker #852)", async () => {
    const notice =
      "Arc's bundled codex adapter (@player-one-fixture/l17-adapter) doesn't offer cli-wanted-model; used its own default, cli-default-model.";
    chooseSessionHarnessModelSpy.mockResolvedValueOnce({
      requested: "cli-wanted-model",
      outcome: "agent-default",
      notice,
    });

    const result = await spawnAcpDirect(
      { task: "Create and run a hello world program", agentId: "codex", mode: "session", thread: true },
      { agentSessionKey: "agent:main:aa:webchat-parent", agentChannel: "webchat" },
    );

    expect(result.status).toBe("accepted");
    expect(result.note).toContain("linked child session");
    expect(result.note?.endsWith(notice)).toBe(true);
    // The check reads the session the spawn just initialised.
    const checked = chooseSessionHarnessModelSpy.mock.calls.at(-1)?.[0];
    expect(checked?.meta.agent).toBe("codex");
    expect(checked?.handle.sessionKey).toBe(result.childSessionKey);
  });

  it("keeps the note, and the spawn, when the advertised-model check fails", async () => {
    chooseSessionHarnessModelSpy.mockRejectedValueOnce(new Error("status unavailable"));

    const result = await spawnAcpDirect(
      { task: "Create and run a hello world program", agentId: "codex", mode: "session", thread: true },
      { agentSessionKey: "agent:main:aa:webchat-parent", agentChannel: "webchat" },
    );

    expect(result.status).toBe("accepted");
    expect(result.note).toBe(ACP_SPAWN_SESSION_ACCEPTED_NOTE);
  });

  it("uses the linked child session instead of a channel thread binding for webchat", async () => {
    const result = await spawnAcpDirect(
      {
        task: "Create and run a hello world program",
        agentId: "codex",
        mode: "session",
        thread: true,
      },
      {
        agentSessionKey: "agent:main:aa:webchat-parent",
        agentChannel: "webchat",
      },
    );

    expect(result).toMatchObject({
      status: "accepted",
      mode: "session",
      note: expect.stringContaining("linked child session"),
    });
    expect(result.childSessionKey).toMatch(/^agent:codex:acp:/);
    expect(hoisted.sessionBindingBindMock).not.toHaveBeenCalled();
    expect(hoisted.initializeSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: result.childSessionKey,
        agent: "codex",
        mode: "persistent",
      }),
    );
    const patchCalls = hoisted.callGatewayMock.mock.calls
      .map((call: unknown[]) => call[0] as { method?: string; params?: Record<string, unknown> })
      .filter((request) => request.method === "sessions.patch");
    expect(patchCalls[0]?.params).toMatchObject({
      key: result.childSessionKey,
      spawnedBy: "agent:main:aa:webchat-parent",
    });
    expect(patchCalls[1]?.params).toMatchObject({
      key: "agent:main:aa:webchat-parent",
      appendChildSessionKey: result.childSessionKey,
    });
    // The child must land in the spawner's Project -- otherwise project-scoped
    // surfaces (sidebar) file it under Default Project, away from its parent.
    expect(inheritSessionProjectIdSpy).toHaveBeenCalledTimes(1);
    expect(inheritSessionProjectIdSpy).toHaveBeenCalledWith("agent:main:aa:webchat-parent", result.childSessionKey);
    expectAgentGatewayCall({
      deliver: false,
      channel: undefined,
      to: undefined,
      threadId: undefined,
    });
  });

  it("records on a coding-harness session the origin of the turn that started it", async () => {
    const lineagePatch = () =>
      hoisted.callGatewayMock.mock.calls
        .map((call: unknown[]) => call[0] as { method?: string; params?: Record<string, unknown> })
        .find((request) => request.method === "sessions.patch" && typeof request.params?.spawnedBy === "string")
        ?.params;
    const stranger = await spawnAcpDirect(
      { task: "Build it", agentId: "codex", mode: "session", thread: true },
      {
        agentSessionKey: "agent:main:aa:webchat-parent",
        agentChannel: "webchat",
        operatorDeviceTurn: {
          sessionKey: "agent:main:aa:webchat-parent",
          origin: { origin: "contact", passedOn: false },
        },
      },
    );
    expect(stranger.status).toBe("accepted");
    expect(lineagePatch()).toMatchObject({
      spawnedBy: "agent:main:aa:webchat-parent",
      messageOrigin: "contact",
    });

    hoisted.callGatewayMock.mockClear();
    const operator = await spawnAcpDirect(
      { task: "Build it", agentId: "codex", mode: "session", thread: true },
      {
        agentSessionKey: "agent:main:aa:webchat-parent",
        agentChannel: "webchat",
        operatorDeviceTurn: {
          sessionKey: "agent:main:aa:webchat-parent",
          origin: { origin: "operator", passedOn: false },
        },
      },
    );
    expect(operator.status).toBe("accepted");
    expect(lineagePatch()).toMatchObject({ messageOrigin: "operator" });

    // A turn whose run holds no origin records none on it.
    hoisted.callGatewayMock.mockClear();
    const unknown = await spawnAcpDirect(
      { task: "Build it", agentId: "codex", mode: "session", thread: true },
      {
        agentSessionKey: "agent:main:aa:webchat-parent",
        agentChannel: "webchat",
        operatorDeviceTurn: { sessionKey: "agent:main:aa:webchat-parent", runId: "run-nobody-holds" },
      },
    );
    expect(unknown.status).toBe("accepted");
    expect(lineagePatch()?.messageOrigin).toBeUndefined();
  });

  it("sends the first task as the starting session's, with the starting turn's origin, never as a person's", async () => {
    const result = await spawnAcpDirect(
      { task: "Build it", agentId: "codex", cwd: "/tmp", inTree: true },
      {
        agentSessionKey: "agent:main:aa:webchat-parent",
        agentChannel: "webchat",
        operatorDeviceTurn: {
          sessionKey: "agent:main:aa:webchat-parent",
          origin: { origin: "operator", passedOn: false },
        },
      },
    );

    expect(result.status).toBe("accepted");
    expect(findAgentGatewayCall()?.params).toMatchObject({
      message: "Build it",
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: "agent:main:aa:webchat-parent",
        sourceTool: "sessions_spawn",
        origin: "operator",
      },
    });
  });

  it("spawns Matrix thread-bound ACP sessions from top-level room targets", async () => {
    enableMatrixAcpThreadBindings();
    hoisted.sessionBindingBindMock.mockImplementationOnce(
      async (input: {
        targetSessionKey: string;
        conversation: { accountId: string; conversationId: string; parentConversationId?: string };
        metadata?: Record<string, unknown>;
      }) =>
        createSessionBinding({
          targetSessionKey: input.targetSessionKey,
          conversation: {
            channel: "matrix",
            accountId: input.conversation.accountId,
            conversationId: "child-thread",
            parentConversationId: input.conversation.parentConversationId ?? "!room:example",
          },
          metadata: {
            boundBy: typeof input.metadata?.boundBy === "string" ? input.metadata.boundBy : "system",
            agentId: "codex",
            webhookId: "wh-1",
          },
        }),
    );

    const result = await spawnAcpDirect(
      {
        task: "Investigate flaky tests",
        agentId: "codex",
        mode: "session",
        thread: true,
      },
      {
        agentSessionKey: "agent:main:matrix:channel:!room:example",
        agentChannel: "matrix",
        agentAccountId: "default",
        agentTo: "room:!room:example",
      },
    );
    expect(result.status).toBe("accepted");
    expect(hoisted.sessionBindingBindMock).toHaveBeenCalledWith(
      expect.objectContaining({
        placement: "child",
        conversation: expect.objectContaining({
          channel: "matrix",
          accountId: "default",
          conversationId: "!room:example",
        }),
      }),
    );
    expectAgentGatewayCall({
      deliver: true,
      channel: "matrix",
      to: "room:!room:example",
      threadId: "child-thread",
    });
  });

  it.each([
    {
      name: "inlines delivery for run-mode spawns from non-subagent requester sessions",
      ctx: createRequesterContext(),
      expectedAgentCall: {
        deliver: true,
        channel: "telegram",
        to: "telegram:6098642967",
        threadId: "1",
      } satisfies AgentCallParams,
      expectTranscriptPersistence: true,
    },
    {
      name: "does not inline delivery for run-mode spawns from subagent requester sessions",
      ctx: createRequesterContext({
        agentSessionKey: "agent:main:subagent:orchestrator",
        agentThreadId: undefined,
      }),
      expectedAgentCall: {
        deliver: false,
        channel: undefined,
        to: undefined,
        threadId: undefined,
      } satisfies AgentCallParams,
      expectTranscriptPersistence: false,
    },
  ])("$name", async ({ ctx, expectedAgentCall, expectTranscriptPersistence }) => {
    const result = await spawnAcpDirect(createSpawnRequest(), ctx);

    expect(result.status).toBe("accepted");
    expect(result.mode).toBe("run");
    expect(result.streamLogPath).toBeUndefined();
    // Parented spawns always get the completion-return watch; progress
    // streaming stays off unless the stream plan enables it.
    expect(hoisted.startAcpSpawnParentStreamRelayMock).toHaveBeenCalledWith(
      expect.objectContaining({ streamProgress: false }),
    );
    if (expectTranscriptPersistence) {
      expect(hoisted.resolveSessionTranscriptFileMock).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "sess-123",
          storePath: "/tmp/codex-sessions.json",
          agentId: "codex",
        }),
      );
    }
    expectAgentGatewayCall(expectedAgentCall);
  });

  it("keeps ACP spawn running when session-file persistence fails", async () => {
    hoisted.resolveSessionTranscriptFileMock.mockRejectedValueOnce(new Error("disk full"));

    const result = await spawnAcpDirect(
      {
        task: "Investigate flaky tests",
        agentId: "codex",
        mode: "run",
      },
      {
        agentSessionKey: "agent:main:main",
        agentChannel: "telegram",
        agentAccountId: "default",
        agentTo: "telegram:6098642967",
        agentThreadId: "1",
      },
    );

    expect(result.status).toBe("accepted");
    expect(result.childSessionKey).toMatch(/^agent:codex:acp:/);
    const agentCall = hoisted.callGatewayMock.mock.calls
      .map((call: unknown[]) => call[0] as { method?: string; params?: Record<string, unknown> })
      .find((request) => request.method === "agent");
    expect(agentCall?.params?.sessionKey).toBe(result.childSessionKey);
  });

  it("includes cwd in ACP thread intro banner when provided at spawn time", async () => {
    const result = await spawnAcpDirect(
      {
        task: "Check workspace",
        agentId: "codex",
        cwd: "/home/bob/clawd",
        mode: "session",
        thread: true,
      },
      {
        agentSessionKey: "agent:main:main",
        agentChannel: "discord",
        agentAccountId: "default",
        agentTo: "channel:parent-channel",
      },
    );

    expect(result.status).toBe("accepted");
    expect(hoisted.sessionBindingBindMock).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          introText: expect.stringContaining("cwd: /home/bob/clawd"),
        }),
      }),
    );
  });

  it("rejects disallowed ACP agents", async () => {
    replaceSpawnConfig({
      ...hoisted.state.cfg,
      acp: {
        enabled: true,
        backend: "acpx",
        allowedAgents: ["claudecode"],
      },
    });

    const result = await spawnAcpDirect(
      {
        task: "hello",
        agentId: "codex",
      },
      {
        agentSessionKey: "agent:main:main",
      },
    );

    expect(result).toMatchObject({
      status: "forbidden",
    });
  });

  it("requires an explicit ACP agent when no config default exists", async () => {
    const result = await spawnAcpDirect(
      {
        task: "hello",
      },
      {
        agentSessionKey: "agent:main:main",
      },
    );

    expect(result.status).toBe("error");
    expect(result.error).toContain("set `acp.defaultAgent`");
  });

  it("fails fast when Discord ACP thread spawn is disabled", async () => {
    replaceSpawnConfig({
      ...hoisted.state.cfg,
      channels: {
        discord: {
          threadBindings: {
            enabled: true,
            spawnAcpSessions: false,
          },
        },
      },
    });

    const result = await spawnAcpDirect(
      {
        task: "hello",
        agentId: "codex",
        thread: true,
        mode: "session",
      },
      {
        agentChannel: "discord",
        agentAccountId: "default",
        agentTo: "channel:parent-channel",
      },
    );

    expect(result.status).toBe("error");
    expect(result.error).toContain("spawnAcpSessions=true");
  });

  it("forbids ACP spawn from sandboxed requester sessions", async () => {
    replaceSpawnConfig({
      ...hoisted.state.cfg,
      agents: {
        defaults: {
          sandbox: { mode: "all" },
        },
      },
    });

    const result = await spawnAcpDirect(
      {
        task: "hello",
        agentId: "codex",
      },
      {
        agentSessionKey: "agent:main:subagent:parent",
      },
    );

    expect(result.status).toBe("forbidden");
    expect(result.error).toContain("Sandboxed sessions cannot spawn ACP sessions");
    expect(hoisted.callGatewayMock).not.toHaveBeenCalled();
    expect(hoisted.initializeSessionMock).not.toHaveBeenCalled();
  });

  it("forbids ACP spawn after the requesting agent is unregistered", async () => {
    replaceSpawnConfig({
      ...hoisted.state.cfg,
      agents: { list: [{ id: "main" }] },
    });

    const result = await spawnAcpDirect(createSpawnRequest(), {
      agentSessionKey: "agent:scout:main",
    });

    expect(result).toMatchObject({
      status: "forbidden",
      error: expect.stringContaining("no longer registered"),
    });
    expect(ensureAcpSpawnCwdSpy).not.toHaveBeenCalled();
    expect(hoisted.callGatewayMock).not.toHaveBeenCalled();
    expect(hoisted.initializeSessionMock).not.toHaveBeenCalled();
    expect(hoisted.sessionBindingBindMock).not.toHaveBeenCalled();
  });

  it('forbids sandbox="require" for runtime=acp', async () => {
    const result = await spawnAcpDirect(
      {
        task: "hello",
        agentId: "codex",
        sandbox: "require",
      },
      {
        agentSessionKey: "agent:main:main",
      },
    );

    expect(result.status).toBe("forbidden");
    expect(result.error).toContain('sandbox="require"');
    expect(hoisted.callGatewayMock).not.toHaveBeenCalled();
    expect(hoisted.initializeSessionMock).not.toHaveBeenCalled();
  });

  it('streams ACP progress to parent when streamTo="parent"', async () => {
    const firstHandle = createRelayHandle();
    const secondHandle = createRelayHandle();
    hoisted.startAcpSpawnParentStreamRelayMock
      .mockReset()
      .mockReturnValueOnce(firstHandle)
      .mockReturnValueOnce(secondHandle);

    const result = await spawnAcpDirect(
      {
        task: "Investigate flaky tests",
        agentId: "codex",
        streamTo: "parent",
      },
      {
        agentSessionKey: "agent:main:main",
        agentChannel: "discord",
        agentAccountId: "default",
        agentTo: "channel:parent-channel",
      },
    );

    expect(result.status).toBe("accepted");
    expect(result.streamLogPath).toBe("/tmp/sess-main.acp-stream.jsonl");
    const agentCall = hoisted.callGatewayMock.mock.calls
      .map((call: unknown[]) => call[0] as { method?: string; params?: Record<string, unknown> })
      .find((request) => request.method === "agent");
    const agentCallIndex = hoisted.callGatewayMock.mock.calls.findIndex(
      (call: unknown[]) => (call[0] as { method?: string }).method === "agent",
    );
    const relayCallOrder = hoisted.startAcpSpawnParentStreamRelayMock.mock.invocationCallOrder[0];
    const agentCallOrder = hoisted.callGatewayMock.mock.invocationCallOrder[agentCallIndex];
    expect(agentCall?.params?.deliver).toBe(false);
    expect(typeof relayCallOrder).toBe("number");
    expect(typeof agentCallOrder).toBe("number");
    expect(relayCallOrder < agentCallOrder).toBe(true);
    expect(hoisted.startAcpSpawnParentStreamRelayMock).toHaveBeenCalledWith(
      expect.objectContaining({
        parentSessionKey: "agent:main:main",
        agentId: "codex",
        logPath: "/tmp/sess-main.acp-stream.jsonl",
        emitStartNotice: false,
      }),
    );
    const relayRuns = hoisted.startAcpSpawnParentStreamRelayMock.mock.calls.map(
      (call: unknown[]) => (call[0] as { runId?: string }).runId,
    );
    expect(relayRuns).toContain(agentCall?.params?.idempotencyKey);
    expect(relayRuns).toContain(result.runId);
    expect(hoisted.resolveAcpSpawnStreamLogPathMock).toHaveBeenCalledWith({
      childSessionKey: expect.stringMatching(/^agent:codex:acp:/),
    });
    expect(firstHandle.dispose).toHaveBeenCalledTimes(1);
    expect(firstHandle.notifyStarted).not.toHaveBeenCalled();
    expect(secondHandle.notifyStarted).toHaveBeenCalledTimes(1);
  });

  it("implicitly streams mode=run ACP spawns for subagent requester sessions", async () => {
    replaceSpawnConfig({
      ...hoisted.state.cfg,
      agents: {
        defaults: {
          sentry: {
            every: "30m",
            target: "last",
          },
        },
      },
    });
    const firstHandle = createRelayHandle();
    const secondHandle = createRelayHandle();
    hoisted.startAcpSpawnParentStreamRelayMock
      .mockReset()
      .mockReturnValueOnce(firstHandle)
      .mockReturnValueOnce(secondHandle);
    // The implicit-stream gate reads the parent entry through SessionStore.get
    // (see the seam comment at the spy declaration); a loadSessionStore
    // override never reaches it. Serve the parent's session-local delivery
    // route through the seam the source actually reads.
    sessionStoreGetSpy.mockImplementation((storePath, sessionKey) =>
      sessionKey === "agent:main:subagent:parent"
        ? {
            sessionId: "parent-sess-1",
            updatedAt: Date.now(),
            deliveryContext: {
              channel: "discord",
              to: "channel:parent-channel",
              accountId: "default",
            },
          }
        : realSessionStoreGet(storePath, sessionKey),
    );

    const result = await spawnAcpDirect(
      {
        task: "Investigate flaky tests",
        agentId: "codex",
      },
      {
        agentSessionKey: "agent:main:subagent:parent",
        agentChannel: "discord",
        agentAccountId: "default",
        agentTo: "channel:parent-channel",
      },
    );

    expect(result.status).toBe("accepted");
    expect(result.mode).toBe("run");
    expect(result.streamLogPath).toBe("/tmp/sess-main.acp-stream.jsonl");
    const agentCall = hoisted.callGatewayMock.mock.calls
      .map((call: unknown[]) => call[0] as { method?: string; params?: Record<string, unknown> })
      .find((request) => request.method === "agent");
    expect(agentCall?.params?.deliver).toBe(false);
    expect(agentCall?.params?.channel).toBeUndefined();
    expect(agentCall?.params?.to).toBeUndefined();
    expect(agentCall?.params?.threadId).toBeUndefined();
    expect(sessionStoreGetSpy).toHaveBeenCalledWith("/tmp/codex-sessions.json", "agent:main:subagent:parent");
    expect(hoisted.startAcpSpawnParentStreamRelayMock).toHaveBeenCalledWith(
      expect.objectContaining({
        parentSessionKey: "agent:main:subagent:parent",
        agentId: "codex",
        logPath: "/tmp/sess-main.acp-stream.jsonl",
        emitStartNotice: false,
        streamProgress: true,
      }),
    );
    expect(firstHandle.dispose).toHaveBeenCalledTimes(1);
    expect(secondHandle.notifyStarted).toHaveBeenCalledTimes(1);
  });

  it("does not implicitly stream when sentry target is not session-local", async () => {
    replaceSpawnConfig({
      ...hoisted.state.cfg,
      agents: {
        defaults: {
          sentry: {
            every: "30m",
            target: "discord",
            to: "channel:ops-room",
          },
        },
      },
    });

    const result = await spawnAcpDirect(
      {
        task: "Investigate flaky tests",
        agentId: "codex",
      },
      {
        agentSessionKey: "agent:main:subagent:fixed-target",
      },
    );

    expect(result.status).toBe("accepted");
    expect(result.mode).toBe("run");
    expect(result.streamLogPath).toBeUndefined();
    expect(hoisted.startAcpSpawnParentStreamRelayMock).toHaveBeenCalledWith(
      expect.objectContaining({ streamProgress: false }),
    );
  });

  it("does not implicitly stream when session scope is global", async () => {
    replaceSpawnConfig({
      ...hoisted.state.cfg,
      session: {
        ...hoisted.state.cfg.session,
        scope: "global",
      },
      agents: {
        defaults: {
          sentry: {
            every: "30m",
            target: "last",
          },
        },
      },
    });

    const result = await spawnAcpDirect(
      {
        task: "Investigate flaky tests",
        agentId: "codex",
      },
      {
        agentSessionKey: "agent:main:subagent:global-scope",
      },
    );

    expect(result.status).toBe("accepted");
    expect(result.mode).toBe("run");
    expect(result.streamLogPath).toBeUndefined();
    expect(hoisted.startAcpSpawnParentStreamRelayMock).toHaveBeenCalledWith(
      expect.objectContaining({ streamProgress: false }),
    );
  });

  it("does not implicitly stream for subagent requester sessions when sentry is disabled", async () => {
    replaceSpawnConfig({
      ...hoisted.state.cfg,
      agents: {
        list: [{ id: "main", sentry: { every: "30m" } }, { id: "research" }],
      },
    });

    const result = await spawnAcpDirect(
      {
        task: "Investigate flaky tests",
        agentId: "codex",
      },
      {
        agentSessionKey: "agent:research:subagent:orchestrator",
      },
    );

    expect(result.status).toBe("accepted");
    expect(result.mode).toBe("run");
    expect(result.streamLogPath).toBeUndefined();
    expect(hoisted.startAcpSpawnParentStreamRelayMock).toHaveBeenCalledWith(
      expect.objectContaining({ streamProgress: false }),
    );
  });

  it("does not implicitly stream for subagent requester sessions when sentry cadence is invalid", async () => {
    replaceSpawnConfig({
      ...hoisted.state.cfg,
      agents: {
        list: [
          {
            id: "research",
            sentry: { every: "0m" },
          },
        ],
      },
    });

    const result = await spawnAcpDirect(
      {
        task: "Investigate flaky tests",
        agentId: "codex",
      },
      {
        agentSessionKey: "agent:research:subagent:invalid-heartbeat",
      },
    );

    expect(result.status).toBe("accepted");
    expect(result.mode).toBe("run");
    expect(result.streamLogPath).toBeUndefined();
    expect(hoisted.startAcpSpawnParentStreamRelayMock).toHaveBeenCalledWith(
      expect.objectContaining({ streamProgress: false }),
    );
  });

  it("does not implicitly stream when heartbeats are runtime-disabled", async () => {
    hoisted.areHeartbeatsEnabledMock.mockReturnValue(false);

    const result = await spawnAcpDirect(
      {
        task: "Investigate flaky tests",
        agentId: "codex",
      },
      {
        agentSessionKey: "agent:main:subagent:runtime-disabled",
      },
    );

    expect(result.status).toBe("accepted");
    expect(result.mode).toBe("run");
    expect(result.streamLogPath).toBeUndefined();
    expect(hoisted.startAcpSpawnParentStreamRelayMock).toHaveBeenCalledWith(
      expect.objectContaining({ streamProgress: false }),
    );
  });

  it("does not implicitly stream for legacy subagent requester session keys", async () => {
    const result = await spawnAcpDirect(
      {
        task: "Investigate flaky tests",
        agentId: "codex",
      },
      {
        agentSessionKey: "subagent:legacy-worker",
      },
    );

    expect(result.status).toBe("accepted");
    expect(result.mode).toBe("run");
    expect(result.streamLogPath).toBeUndefined();
    expect(hoisted.startAcpSpawnParentStreamRelayMock).toHaveBeenCalledWith(
      expect.objectContaining({ streamProgress: false }),
    );
  });

  it("does not implicitly stream for subagent requester sessions with thread context", async () => {
    const result = await spawnAcpDirect(
      {
        task: "Investigate flaky tests",
        agentId: "codex",
      },
      {
        agentSessionKey: "agent:main:subagent:thread-context",
        agentChannel: "discord",
        agentAccountId: "default",
        agentTo: "channel:parent-channel",
        agentThreadId: "requester-thread",
      },
    );

    expect(result.status).toBe("accepted");
    expect(result.mode).toBe("run");
    expect(result.streamLogPath).toBeUndefined();
    expect(hoisted.startAcpSpawnParentStreamRelayMock).toHaveBeenCalledWith(
      expect.objectContaining({ streamProgress: false }),
    );
  });

  it("does not implicitly stream for thread-bound subagent requester sessions", async () => {
    hoisted.sessionBindingListBySessionMock.mockImplementation((targetSessionKey: string) => {
      if (targetSessionKey === "agent:main:subagent:thread-bound") {
        return [
          createSessionBinding({
            targetSessionKey,
            targetKind: "subagent",
            status: "active",
          }),
        ];
      }
      return [];
    });

    const result = await spawnAcpDirect(
      {
        task: "Investigate flaky tests",
        agentId: "codex",
      },
      {
        agentSessionKey: "agent:main:subagent:thread-bound",
        agentChannel: "discord",
        agentAccountId: "default",
        agentTo: "channel:parent-channel",
      },
    );

    expect(result.status).toBe("accepted");
    expect(result.mode).toBe("run");
    expect(result.streamLogPath).toBeUndefined();
    expect(hoisted.startAcpSpawnParentStreamRelayMock).toHaveBeenCalledWith(
      expect.objectContaining({ streamProgress: false }),
    );
  });

  it("announces parent relay start only after successful child dispatch", async () => {
    const firstHandle = createRelayHandle();
    const secondHandle = createRelayHandle();
    hoisted.startAcpSpawnParentStreamRelayMock
      .mockReset()
      .mockReturnValueOnce(firstHandle)
      .mockReturnValueOnce(secondHandle);

    const result = await spawnAcpDirect(
      {
        task: "Investigate flaky tests",
        agentId: "codex",
        streamTo: "parent",
      },
      {
        agentSessionKey: "agent:main:main",
      },
    );

    expect(result.status).toBe("accepted");
    expect(firstHandle.notifyStarted).not.toHaveBeenCalled();
    expect(secondHandle.notifyStarted).toHaveBeenCalledTimes(1);
    const notifyOrder = secondHandle.notifyStarted.mock.invocationCallOrder;
    const agentCallIndex = hoisted.callGatewayMock.mock.calls.findIndex(
      (call: unknown[]) => (call[0] as { method?: string }).method === "agent",
    );
    const agentCallOrder = hoisted.callGatewayMock.mock.invocationCallOrder[agentCallIndex];
    expect(typeof agentCallOrder).toBe("number");
    expect(typeof notifyOrder[0]).toBe("number");
    expect(notifyOrder[0] > agentCallOrder).toBe(true);
  });

  it("keeps inline delivery for thread-bound ACP session mode", async () => {
    replaceSpawnConfig({
      ...hoisted.state.cfg,
      channels: {
        ...hoisted.state.cfg.channels,
        telegram: {
          threadBindings: {
            enabled: true,
          },
        },
      },
    });
    registerSessionBindingAdapter({
      channel: "telegram",
      accountId: "default",
      capabilities: createSessionBindingCapabilities(),
      bind: async (input) => await hoisted.sessionBindingBindMock(input),
      listBySession: (targetSessionKey) => hoisted.sessionBindingListBySessionMock(targetSessionKey),
      resolveByConversation: (ref) => hoisted.sessionBindingResolveByConversationMock(ref),
      unbind: async (input) => await hoisted.sessionBindingUnbindMock(input),
    });

    const result = await spawnAcpDirect(
      {
        task: "Investigate flaky tests",
        agentId: "codex",
        mode: "session",
        thread: true,
      },
      {
        agentSessionKey: "agent:main:telegram:group:-1003342490704:topic:2",
        agentChannel: "telegram",
        agentAccountId: "default",
        agentTo: "telegram:-1003342490704",
        agentThreadId: "2",
      },
    );

    expect(result.status).toBe("accepted");
    expect(result.mode).toBe("session");
    const agentCall = hoisted.callGatewayMock.mock.calls
      .map((call: unknown[]) => call[0] as { method?: string; params?: Record<string, unknown> })
      .find((request) => request.method === "agent");
    expect(agentCall?.params?.deliver).toBe(true);
    expect(agentCall?.params?.channel).toBe("telegram");
  });

  // A harness a manager starts as its worker (`teammate` start with harness):
  // its answers go to the manager, never to the channel the manager's turn came from.
  it("starts a harness in the tree: a persistent chat under its starter, no thread bound, nothing to the channel", async () => {
    replaceSpawnConfig({
      ...hoisted.state.cfg,
      channels: { ...hoisted.state.cfg.channels, telegram: { threadBindings: { enabled: true } } },
    });
    const agentCallsAtPlacing: number[] = [];
    const afterCreate = vi.fn(async () => {
      agentCallsAtPlacing.push(
        hoisted.callGatewayMock.mock.calls.filter(
          (call: unknown[]) => (call[0] as { method?: string }).method === "agent",
        ).length,
      );
    });

    const result = await spawnAcpDirect(
      { task: "Build the parser", agentId: "codex", cwd: "/tmp", inTree: true, model: "openai-codex/gpt-5.5" },
      {
        agentSessionKey: "agent:main:telegram:group:-1003342490704:topic:2",
        agentChannel: "telegram",
        agentAccountId: "default",
        agentTo: "telegram:-1003342490704",
        agentThreadId: "2",
        afterCreate,
      },
    );

    expect(result).toMatchObject({ status: "accepted", mode: "session" });
    expect(hoisted.sessionBindingBindMock).not.toHaveBeenCalled();
    expect(hoisted.initializeSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "persistent", model: "openai-codex/gpt-5.5" }),
    );
    // Its place is recorded once its row exists and before its first turn starts.
    expect(afterCreate).toHaveBeenCalledWith(result.childSessionKey);
    expect(agentCallsAtPlacing).toEqual([0]);
    expectAgentGatewayCall({ deliver: false, channel: undefined, to: undefined, threadId: undefined });
  });

  it("disposes pre-registered parent relay when initial ACP dispatch fails", async () => {
    const relayHandle = createRelayHandle();
    hoisted.startAcpSpawnParentStreamRelayMock.mockReturnValueOnce(relayHandle);
    hoisted.callGatewayMock.mockImplementation(async (argsUnknown: unknown) => {
      const args = argsUnknown as { method?: string };
      if (args.method === "sessions.patch") {
        return { ok: true };
      }
      if (args.method === "agent") {
        throw new Error("agent dispatch failed");
      }
      if (args.method === "sessions.delete") {
        return { ok: true };
      }
      return {};
    });

    const result = await spawnAcpDirect(
      {
        task: "Investigate flaky tests",
        agentId: "codex",
        streamTo: "parent",
      },
      {
        agentSessionKey: "agent:main:main",
      },
    );

    expect(result.status).toBe("error");
    expect(result.error).toContain("agent dispatch failed");
    expect(relayHandle.dispose).toHaveBeenCalledTimes(1);
    expect(relayHandle.notifyStarted).not.toHaveBeenCalled();
  });

  it('rejects streamTo="parent" without requester session context', async () => {
    const result = await spawnAcpDirect(
      {
        task: "Investigate flaky tests",
        agentId: "codex",
        streamTo: "parent",
      },
      {
        agentChannel: "discord",
        agentAccountId: "default",
        agentTo: "channel:parent-channel",
      },
    );

    expect(result.status).toBe("error");
    expect(result.error).toContain('streamTo="parent"');
    expect(hoisted.callGatewayMock).not.toHaveBeenCalled();
    expect(hoisted.startAcpSpawnParentStreamRelayMock).not.toHaveBeenCalled();
  });

  it("creates the requested cwd before any session state is created", async () => {
    const result = await spawnAcpDirect(
      createSpawnRequest({ cwd: "/home/bob/does-not-exist-yet" }),
      createRequesterContext(),
    );

    expect(result.status).toBe("accepted");
    expect(ensureAcpSpawnCwdSpy).toHaveBeenCalledWith("/home/bob/does-not-exist-yet");
    const ensureOrder = ensureAcpSpawnCwdSpy.mock.invocationCallOrder[0];
    const firstGatewayOrder = hoisted.callGatewayMock.mock.invocationCallOrder[0];
    expect(typeof ensureOrder).toBe("number");
    expect(typeof firstGatewayOrder).toBe("number");
    expect(ensureOrder < firstGatewayOrder).toBe(true);
    expect(hoisted.initializeSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: "/home/bob/does-not-exist-yet" }),
    );
  });

  it("returns a plain error and creates no session state when the cwd cannot be created", async () => {
    ensureAcpSpawnCwdSpy.mockResolvedValueOnce({
      ok: false,
      error: "cwd could not be created: /proc/nope/x (EACCES: permission denied)",
    });

    const result = await spawnAcpDirect(createSpawnRequest({ cwd: "/proc/nope/x" }), createRequesterContext());

    expect(result.status).toBe("error");
    expect(result.error).toBe("cwd could not be created: /proc/nope/x (EACCES: permission denied)");
    expect(result.error).not.toContain("isolation");
    expect(hoisted.callGatewayMock).not.toHaveBeenCalled();
    expect(hoisted.initializeSessionMock).not.toHaveBeenCalled();
  });

  it("rejects a relative cwd with a plain error before any session state exists", async () => {
    const result = await spawnAcpDirect(createSpawnRequest({ cwd: "relative/dir" }), createRequesterContext());

    expect(result.status).toBe("error");
    expect(result.error).toContain("absolute path");
    expect(ensureAcpSpawnCwdSpy).not.toHaveBeenCalled();
    expect(hoisted.callGatewayMock).not.toHaveBeenCalled();
    expect(hoisted.initializeSessionMock).not.toHaveBeenCalled();
  });

  it("seeds the child transcript header with the session cwd at spawn time", async () => {
    const result = await spawnAcpDirect(createSpawnRequest({ cwd: "/home/bob/clawd" }), createRequesterContext());

    expect(result.status).toBe("accepted");
    expect(ensureSessionTranscriptHeaderSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionFile: "/tmp/agents/codex/sessions/sess-123.jsonl",
        sessionId: "sess-123",
        cwd: "/home/bob/clawd",
      }),
    );
  });

  it("rejects a duplicate label before creating any session state", async () => {
    isLabelTakenSpy.mockReturnValue(true);

    const result = await spawnAcpDirect(createSpawnRequest({ label: "codex-hello-world" }), createRequesterContext());

    expect(result.status).toBe("error");
    expect(result.error).toBe("label already in use: codex-hello-world");
    expect(isLabelTakenSpy).toHaveBeenCalledWith("/tmp/codex-sessions.json", "codex-hello-world");
    expect(hoisted.callGatewayMock).not.toHaveBeenCalled();
    expect(hoisted.initializeSessionMock).not.toHaveBeenCalled();
  });

  it("deletes the pre-created session entry after a failed spawn so a same-label retry succeeds", async () => {
    hoisted.initializeSessionMock.mockRejectedValueOnce(new Error("ACP session init failed: backend exploded"));

    const failed = await spawnAcpDirect(createSpawnRequest({ label: "retry-me" }), createRequesterContext());

    expect(failed.status).toBe("error");
    const gatewayCalls = hoisted.callGatewayMock.mock.calls.map(
      (call: unknown[]) => call[0] as { method?: string; params?: Record<string, unknown> },
    );
    const createPatch = gatewayCalls.find(
      (request) => request.method === "sessions.patch" && request.params?.label === "retry-me",
    );
    expect(createPatch?.params?.key).toMatch(/^agent:codex:acp:/);
    const deleteCall = gatewayCalls.find((request) => request.method === "sessions.delete");
    expect(deleteCall?.params).toMatchObject({
      key: createPatch?.params?.key,
      internalDeleteKind: "ephemeral",
      deleteTranscript: true,
    });

    // Retry with the SAME label: the deleted row no longer reserves it.
    const retry = await spawnAcpDirect(createSpawnRequest({ label: "retry-me" }), createRequesterContext());
    expect(retry.status).toBe("accepted");
  });

  it("releases the label when the failed-spawn session delete fails", async () => {
    hoisted.initializeSessionMock.mockRejectedValueOnce(new Error("ACP session init failed: backend exploded"));
    hoisted.callGatewayMock.mockImplementation(async (argsUnknown: unknown) => {
      const args = argsUnknown as { method?: string };
      if (args.method === "sessions.patch") {
        return { ok: true };
      }
      if (args.method === "sessions.delete") {
        throw new Error("session store unavailable");
      }
      return {};
    });
    sessionStoreGetSpy.mockImplementation((storePath, sessionKey) =>
      sessionKey.startsWith("agent:codex:acp:")
        ? { sessionId: "sess-123", updatedAt: Date.now(), label: "stuck-label" }
        : realSessionStoreGet(storePath, sessionKey),
    );

    const result = await spawnAcpDirect(createSpawnRequest({ label: "stuck-label" }), createRequesterContext());

    expect(result.status).toBe("error");
    const gatewayCalls = hoisted.callGatewayMock.mock.calls.map(
      (call: unknown[]) => call[0] as { method?: string; params?: Record<string, unknown> },
    );
    const createPatch = gatewayCalls.find(
      (request) => request.method === "sessions.patch" && request.params?.label === "stuck-label",
    );
    expect(createPatch?.params?.key).toMatch(/^agent:codex:acp:/);
    const releasePatch = gatewayCalls.find(
      (request) => request.method === "sessions.patch" && request.params?.label === null,
    );
    expect(releasePatch?.params?.key).toBe(createPatch?.params?.key);
  });

  // Plan `harness-agents`: a harness agent's chat is keyed by its own id and
  // runs on the harness its row names, in its home (round contract 3).
  describe("a harness agent", () => {
    afterEach(() => {
      closePlayerOneDb();
    });

    it("is started under its own id, on its row's harness, in its home", async () => {
      closePlayerOneDb();
      await setAgentHarness(defaultAgentHarnessRow("robin", "codex"));
      const result = await spawnAcpDirect(
        { task: "Do the parser", agentId: "robin", inTree: true },
        { agentSessionKey: "agent:main:main" },
      );
      expect(result.status).toBe("accepted");
      expect(result.childSessionKey).toMatch(/^agent:robin:acp:/);
      expect(hoisted.initializeSessionMock).toHaveBeenCalledWith(
        expect.objectContaining({ sessionKey: result.childSessionKey, agent: "codex", cwd: harnessAgentHome("robin") }),
      );
    });

    it("is not started from a sandboxed session", async () => {
      closePlayerOneDb();
      await setAgentHarness(defaultAgentHarnessRow("robin", "codex"));
      const result = await spawnAcpDirect(
        { task: "Do the parser", agentId: "robin", inTree: true },
        { agentSessionKey: "agent:main:main", sandboxed: true },
      );
      expect(result.status).toBe("forbidden");
      expect(hoisted.callGatewayMock).not.toHaveBeenCalled();
      expect(hoisted.initializeSessionMock).not.toHaveBeenCalled();
    });

    it("is not started in a folder out of its home, nor on a harness the policy does not allow", async () => {
      closePlayerOneDb();
      await setAgentHarness(defaultAgentHarnessRow("robin", "codex"));
      await setAgentHarness(defaultAgentHarnessRow("quill", "claude"));
      const outside = await spawnAcpDirect(
        { task: "Do the parser", agentId: "robin", inTree: true, cwd: "/etc" },
        { agentSessionKey: "agent:main:main" },
      );
      expect(outside).toMatchObject({ status: "error", error: expect.stringContaining("inside the agent's home") });
      const notAllowed = await spawnAcpDirect(
        { task: "Do the parser", agentId: "quill", inTree: true },
        { agentSessionKey: "agent:main:main" },
      );
      expect(notAllowed).toMatchObject({ status: "forbidden", error: expect.stringContaining('"claude"') });
      expect(hoisted.initializeSessionMock).not.toHaveBeenCalled();
    });
  });
});
