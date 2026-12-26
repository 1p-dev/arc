import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import * as acpSessionManager from "../acp/control-plane/manager.js";
import * as acpRuntimeControls from "../acp/control-plane/manager.runtime-controls.js";
import type { AcpInitializeSessionInput } from "../acp/control-plane/manager.types.js";
import { machineSignInProfileId } from "../canon/machine-sign-in.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot, type PlayerOneConfig } from "../config/config.js";
import * as sessionConfig from "../config/sessions.js";
import * as sessionTranscript from "../config/sessions/transcript.js";
import * as gatewayCall from "../gateway/call.js";
import { resolveHarnessScopeForStart } from "../gateway/harness-pool/effective-pool.js";
import * as sessionUtils from "../gateway/session-utils.js";
import { changeMachine } from "../machines/store.js";
import { closePlayerOneDb, getPlayerOneDb } from "../player-one-db/database.js";
import * as projectsStore from "../projects/store.js";
import * as acpSpawnCwd from "./acp-spawn-cwd.js";
import * as acpSpawnParentStream from "./acp-spawn-parent-stream.js";
import * as sessionTargetDecision from "./agent-harness/session-target-decision.js";
import { harnessAgentHome } from "./agent-harness/start-target.js";
import { defaultAgentHarnessRow, setAgentHarness } from "./agent-harness/store.js";
import { saveAuthProfileStore } from "./auth-profiles/store.js";
import * as activePool from "./routing/active-pool.js";
import { writeAccountPool } from "./routing/pools-store.js";
import * as sessionInputStore from "./session-input/store.js";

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
  };
}

const hoisted = vi.hoisted(() => {
  const callGatewayMock = vi.fn();
  const closeSessionMock = vi.fn();
  const initializeSessionMock = vi.fn();
  const startAcpSpawnParentStreamRelayMock = vi.fn();
  const resolveAcpSpawnStreamLogPathMock = vi.fn();
  const loadSessionStoreMock = vi.fn();
  const resolveStorePathMock = vi.fn();
  const resolveSessionTranscriptFileMock = vi.fn();
  const state = {
    cfg: createDefaultSpawnConfig(),
  };
  return {
    callGatewayMock,
    closeSessionMock,
    initializeSessionMock,
    startAcpSpawnParentStreamRelayMock,
    resolveAcpSpawnStreamLogPathMock,
    loadSessionStoreMock,
    resolveStorePathMock,
    resolveSessionTranscriptFileMock,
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
const startAcpSpawnParentStreamRelaySpy = vi.spyOn(acpSpawnParentStream, "startAcpSpawnParentStreamRelay");
const resolveAcpSpawnStreamLogPathSpy = vi.spyOn(acpSpawnParentStream, "resolveAcpSpawnStreamLogPath");
// The failed-spawn label release reads the surviving row via the
// SessionStore.get point query (backed by the shared in-memory SQLite store,
// which test setup wipes between tests), NOT via `getSessionEntry`, so that
// spy cannot seed it. `SessionStore` is the same object the cleanup imports,
// so spying on its method intercepts the real read.
// oxlint-disable-next-line typescript/unbound-method -- the double is a namespace object of free functions; there is no `this` to lose.
const realSessionStoreGet = sessionConfig.SessionStore.get;
const sessionStoreGetSpy = vi.spyOn(sessionConfig.SessionStore, "get");
const isLabelTakenSpy = vi.spyOn(sessionConfig.SessionStore, "isLabelTaken");
const ensureAcpSpawnCwdSpy = vi.spyOn(acpSpawnCwd, "ensureAcpSpawnCwd");
const inheritSessionProjectIdSpy = vi.spyOn(projectsStore, "inheritSessionProjectId");
const setSessionProjectIdSpy = vi.spyOn(projectsStore, "setSessionProjectId");
const ensureSessionTranscriptHeaderSpy = vi.spyOn(sessionTranscript, "ensureSessionTranscriptHeader");
// Passes through unless a case says otherwise: the doubled runtime has no
// status, so the real check finds no advertised list and adds nothing.
const chooseSessionHarnessModelSpy = vi.spyOn(acpRuntimeControls, "chooseSessionHarnessModel");

const { ACP_SPAWN_SESSION_ACCEPTED_NOTE, ACP_SPAWN_SLOW_CONFIRM_NOTE, spawnAcpDirect } = await import("./acp-spawn.js");
const {
  clearLateOrphanRechecksForTests,
  deleteFailedSpawnRowInProcessFallbackForTests,
  pendingLateOrphanRecheckTimersForTests,
  runLateOrphanRechecksForTests,
} = await import("../acp/control-plane/spawn.js");
type SpawnRequest = Parameters<typeof spawnAcpDirect>[0];
type SpawnContext = Parameters<typeof spawnAcpDirect>[1];

const STARTER = "agent:main:aa:webchat-parent";

function replaceSpawnConfig(next: PlayerOneConfig): void {
  const current = hoisted.state.cfg as Record<string, unknown>;
  for (const key of Object.keys(current)) {
    delete current[key];
  }
  Object.assign(current, next);
  setRuntimeConfigSnapshot(hoisted.state.cfg);
}

/** What the gateway client throws when the gateway answers a request with a refusal. */
function gatewayRefusal(message: string): Error {
  const err = new Error(message);
  err.name = "GatewayClientRequestError";
  return err;
}

function createRelayHandle() {
  return { dispose: vi.fn() };
}

function createSpawnRequest(overrides?: Partial<SpawnRequest>): SpawnRequest {
  return {
    task: "Investigate flaky tests",
    agentId: "codex",
    ...overrides,
  };
}

function createRequesterContext(overrides?: Partial<SpawnContext>): SpawnContext {
  return {
    agentSessionKey: STARTER,
    ...overrides,
  };
}

type GatewayRequest = { method?: string; params?: Record<string, unknown> };

function gatewayRequests(): GatewayRequest[] {
  return hoisted.callGatewayMock.mock.calls.map((call: unknown[]) => call[0] as GatewayRequest);
}

function findAgentGatewayCall(): GatewayRequest | undefined {
  return gatewayRequests().find((request) => request.method === "agent");
}

function agentCallOrder(): number | undefined {
  const index = hoisted.callGatewayMock.mock.calls.findIndex(
    (call: unknown[]) => (call[0] as { method?: string }).method === "agent",
  );
  return hoisted.callGatewayMock.mock.invocationCallOrder[index];
}

describe("spawnAcpDirect", () => {
  beforeEach(async () => {
    replaceSpawnConfig(createDefaultSpawnConfig());
    // `codex` is a harness agent on its own harness, as the seeded one is.
    closePlayerOneDb();
    await setAgentHarness(defaultAgentHarnessRow("codex", "codex"));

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
    setSessionProjectIdSpy.mockReset().mockReturnValue(undefined);
    hoisted.loadSessionStoreMock
      .mockReset()
      .mockImplementation((_storePath: string, sessionKey: string) =>
        sessionKey.startsWith("agent:codex:acp:") ? { sessionId: "sess-123", updatedAt: Date.now() } : undefined,
      );
    getSessionEntrySpy
      .mockReset()
      .mockImplementation((storePath, sessionKey) => hoisted.loadSessionStoreMock(storePath, sessionKey));
    hoisted.resolveSessionTranscriptFileMock.mockReset().mockImplementation(async () => {
      const sessionFile = "/tmp/agents/codex/sessions/sess-123.jsonl";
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
  });

  afterEach(() => {
    clearLateOrphanRechecksForTests();
    clearRuntimeConfigSnapshot();
    closePlayerOneDb();
  });

  // A harness agent a manager starts as its worker (`teammate` start): its
  // answers go to the manager, never to the channel the manager's turn came from.
  it("starts a persistent chat under its starter, in its project and its home, delivering nothing to a channel", async () => {
    const agentCallsAtPlacing: number[] = [];
    const afterCreate = vi.fn(async () => {
      agentCallsAtPlacing.push(gatewayRequests().filter((request) => request.method === "agent").length);
    });

    const result = await spawnAcpDirect(createSpawnRequest(), createRequesterContext({ afterCreate }));

    expect(result).toMatchObject({
      status: "accepted",
      runId: "run-1",
      note: ACP_SPAWN_SESSION_ACCEPTED_NOTE,
    });
    expect(result.childSessionKey).toMatch(/^agent:codex:acp:/);
    const patchCalls = gatewayRequests().filter((request) => request.method === "sessions.patch");
    expect(patchCalls[0]?.params).toMatchObject({
      key: result.childSessionKey,
      spawnedBy: STARTER,
    });
    expect(patchCalls[1]?.params).toMatchObject({
      key: STARTER,
      appendChildSessionKey: result.childSessionKey,
    });
    // The child must land in the spawner's Project -- otherwise project-scoped
    // surfaces (sidebar) file it under Default Project, away from its parent.
    expect(inheritSessionProjectIdSpy).toHaveBeenCalledTimes(1);
    expect(inheritSessionProjectIdSpy).toHaveBeenCalledWith(STARTER, result.childSessionKey);
    expect(hoisted.initializeSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: result.childSessionKey,
        agent: "codex",
        mode: "persistent",
        cwd: harnessAgentHome("codex"),
      }),
    );
    expect(hoisted.resolveSessionTranscriptFileMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "sess-123",
        storePath: "/tmp/codex-sessions.json",
        agentId: "codex",
      }),
    );
    // Its place is recorded once its row exists and before its first turn starts.
    expect(afterCreate).toHaveBeenCalledWith(result.childSessionKey);
    expect(agentCallsAtPlacing).toEqual([0]);
    const agentCall = findAgentGatewayCall();
    expect(agentCall?.params).toMatchObject({ sessionKey: result.childSessionKey, deliver: false });
    expect(agentCall?.params?.channel).toBeUndefined();
    expect(agentCall?.params?.to).toBeUndefined();
    expect(agentCall?.params?.accountId).toBeUndefined();
    expect(agentCall?.params?.threadId).toBeUndefined();
  });

  // A-1125-54: a start that names a project (`teammate` start's `project`, checked by the starter's rules before the
  // spawn) files the harness chat there, not under the starter's.
  it("files the child under the project the start names before sessions.patch, and never inherits starter pool across projects", async () => {
    const getSessionProjectIdSpy = vi.spyOn(projectsStore, "getSessionProjectId").mockReturnValue("proj-starter");
    const loadSessionEntrySpy = vi.spyOn(sessionUtils, "loadSessionEntry").mockReturnValue({
      cfg: hoisted.state.cfg,
      storePath: "/tmp/main-sessions.json",
      store: {},
      canonicalKey: STARTER,
      legacyKey: undefined,
      requestedKey: STARTER,
      entry: {
        sessionId: "sess-starter",
        updatedAt: 1,
        poolId: "pool-starter",
        poolAssignedBy: "operator",
        poolCoversChildren: true,
      },
    });
    try {
      const result = await spawnAcpDirect(createSpawnRequest({ projectId: "proj-testing" }), createRequesterContext());

      expect(result).toMatchObject({ status: "accepted" });
      expect(setSessionProjectIdSpy).toHaveBeenCalledTimes(1);
      expect(setSessionProjectIdSpy).toHaveBeenCalledWith(result.childSessionKey, "proj-testing");
      expect(inheritSessionProjectIdSpy).not.toHaveBeenCalled();

      // Project must be recorded BEFORE sessions.patch runs so the pool guard reads the child's project.
      const setProjectOrder = setSessionProjectIdSpy.mock.invocationCallOrder[0];
      const firstPatchCallIndex = hoisted.callGatewayMock.mock.calls.findIndex(
        ([arg]) => (arg as { method?: string })?.method === "sessions.patch",
      );
      const firstPatchOrder = hoisted.callGatewayMock.mock.invocationCallOrder[firstPatchCallIndex];
      expect(typeof setProjectOrder).toBe("number");
      expect(typeof firstPatchOrder).toBe("number");
      expect(setProjectOrder < firstPatchOrder).toBe(true);

      // Cross-project child receives no inherited poolId or poolAssignedBy in sessions.patch.
      const patchCalls = gatewayRequests().filter((request) => request.method === "sessions.patch");
      expect(patchCalls[0]?.params?.poolId).toBeUndefined();
      expect(patchCalls[0]?.params?.poolAssignedBy).toBeUndefined();
    } finally {
      loadSessionEntrySpy.mockRestore();
      getSessionProjectIdSpy.mockRestore();
    }
  });

  it("rolls back the child's recorded project when sessions.patch refuses the spawn", async () => {
    const deleteSessionProjectIdsSpy = vi.spyOn(projectsStore, "deleteSessionProjectIds").mockReturnValue(1);
    hoisted.callGatewayMock.mockImplementationOnce(async () => {
      throw new Error("cross_payer_confirmation_required");
    });
    try {
      const result = await spawnAcpDirect(createSpawnRequest({ projectId: "proj-testing" }), createRequesterContext());
      expect(result).toMatchObject({
        status: "error",
        error: "cross_payer_confirmation_required",
      });
      expect(setSessionProjectIdSpy).toHaveBeenCalledTimes(1);
      const recordedKey = setSessionProjectIdSpy.mock.calls[0]?.[0];
      expect(deleteSessionProjectIdsSpy).toHaveBeenCalledTimes(1);
      expect(deleteSessionProjectIdsSpy).toHaveBeenCalledWith([recordedKey]);
    } finally {
      deleteSessionProjectIdsSpy.mockRestore();
    }
  });

  it("passes fenced poolScope to resolveSessionStartTarget and sessions.patch across cross-project, unreadable-starter, and same-project operator starts", async () => {
    const startTargetSpy = vi.spyOn(sessionTargetDecision, "resolveSessionStartTarget");
    const coverSpy = vi.spyOn(activePool, "isChildCoveredByParentOperatorPool");
    const getSessionProjectIdSpy = vi.spyOn(projectsStore, "getSessionProjectId");
    const loadSessionEntrySpy = vi.spyOn(sessionUtils, "loadSessionEntry").mockReturnValue({
      cfg: hoisted.state.cfg,
      storePath: "/tmp/main-sessions.json",
      store: {},
      canonicalKey: STARTER,
      legacyKey: undefined,
      requestedKey: STARTER,
      entry: {
        sessionId: "sess-starter",
        updatedAt: 1,
        poolId: "pool-starter",
        poolAssignedBy: "operator",
        poolCoversChildren: true,
      },
    });
    try {
      // (a) Child started into another project: no inherited pool, no operator cover; cover compares child project.
      getSessionProjectIdSpy.mockReturnValue("proj-starter");
      hoisted.callGatewayMock.mockClear();
      startTargetSpy.mockClear();
      coverSpy.mockClear();
      const crossRes = await spawnAcpDirect(
        createSpawnRequest({ projectId: "proj-testing" }),
        createRequesterContext(),
      );
      expect(crossRes.status).toBe("accepted");
      const crossScope = startTargetSpy.mock.calls[0]?.[0]?.poolScope;
      expect(crossScope).toEqual({ agentId: "codex", projectId: "proj-testing" });
      expect(crossScope?.sessionPoolId).toBeUndefined();
      expect(crossScope?.sessionPoolInheritedFromOperator).toBeUndefined();
      expect(coverSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          parentProjectId: "proj-starter",
          childProjectId: "proj-testing",
          parentProjectUnreadable: false,
        }),
      );
      const crossPatch = gatewayRequests().find((request) => request.method === "sessions.patch");
      expect(crossPatch?.params?.poolId).toBeUndefined();
      expect(crossPatch?.params?.poolAssignedBy).toBeUndefined();

      // (b) Unreadable starter project: fails closed with no inherited pool and no operator cover.
      getSessionProjectIdSpy.mockImplementation(() => {
        throw new Error("starter project store unreadable");
      });
      hoisted.callGatewayMock.mockClear();
      startTargetSpy.mockClear();
      coverSpy.mockClear();
      const unreadRes = await spawnAcpDirect(createSpawnRequest(), createRequesterContext());
      expect(unreadRes.status).toBe("accepted");
      const unreadScope = startTargetSpy.mock.calls[0]?.[0]?.poolScope;
      expect(unreadScope?.sessionPoolId).toBeUndefined();
      expect(unreadScope?.sessionPoolAssignedBy).toBeUndefined();
      expect(unreadScope?.sessionPoolInheritedFromOperator).toBeUndefined();
      expect(coverSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          parentProjectUnreadable: true,
        }),
      );
      const unreadPatch = gatewayRequests().find((request) => request.method === "sessions.patch");
      expect(unreadPatch?.params?.poolId).toBeUndefined();
      expect(unreadPatch?.params?.poolAssignedBy).toBeUndefined();

      // (c) Same-project child of an operator-pooled starter: inherits pool and operator cover mark.
      getSessionProjectIdSpy.mockReturnValue("proj-starter");
      hoisted.callGatewayMock.mockClear();
      startTargetSpy.mockClear();
      coverSpy.mockClear();
      const sameRes = await spawnAcpDirect(createSpawnRequest(), createRequesterContext());
      expect(sameRes.status).toBe("accepted");
      const sameScope = startTargetSpy.mock.calls[0]?.[0]?.poolScope;
      expect(sameScope).toEqual({
        agentId: "codex",
        projectId: "proj-starter",
        sessionPoolId: "pool-starter",
        sessionPoolAssignedBy: "inherited",
        sessionPoolInheritedFromOperator: true,
      });
      expect(coverSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          poolId: "pool-starter",
          parentProjectId: "proj-starter",
          childProjectId: "proj-starter",
          parentProjectUnreadable: false,
        }),
      );
      const samePatch = gatewayRequests().find((request) => request.method === "sessions.patch");
      expect(samePatch?.params?.poolId).toBe("pool-starter");
      expect(samePatch?.params?.poolAssignedBy).toBe("inherited");
    } finally {
      loadSessionEntrySpy.mockRestore();
      startTargetSpy.mockRestore();
      coverSpy.mockRestore();
      getSessionProjectIdSpy.mockRestore();
    }
  });

  it("settles the pool the check before the start named, however a phone chat's project is filed", async () => {
    const pool = (id: string) =>
      writeAccountPool({ id, name: id, isDefault: false, accountOrder: [], strategy: { kind: "inherit" } });
    pool("phone-first-pool");
    pool("phone-second-pool");
    const first = projectsStore.createProject({ name: "Phone First", defaultPoolId: "phone-first-pool" }).id;
    const second = projectsStore.createProject({ name: "Phone Second", defaultPoolId: "phone-second-pool" }).id;
    // `setSessionProjectId` is doubled here, so the chats are filed through the function under it.
    const file = (key: string, project: string) => projectsStore.setSessionProjectIds([key], project);
    file("voice:15550002001", first);
    file("agent:main:voice:15550002002", first);
    file("voice:15550002003", first);
    file("agent:main:voice:15550002003", second);
    file("agent:main:voice:Call-AbC", first);
    const cases: Array<{ starter: string; projectId?: string; pool?: string }> = [
      { starter: "voice:15550002001", pool: "phone-first-pool" },
      { starter: "voice:15550002001", projectId: second },
      { starter: "voice:15550002002" },
      { starter: "voice:15550002003", pool: "phone-first-pool" },
      { starter: "agent:main:voice:Call-AbC", pool: "phone-first-pool" },
    ];
    const startTargetSpy = vi.spyOn(sessionTargetDecision, "resolveSessionStartTarget");
    try {
      for (const { starter, projectId, pool: expected } of cases) {
        startTargetSpy.mockClear();
        const named = projectId ? { projectId } : {};
        await spawnAcpDirect(createSpawnRequest(named), createRequesterContext({ agentSessionKey: starter }));
        const settled = startTargetSpy.mock.calls[0]?.[0]?.poolScope;
        expect(settled, starter).toBeDefined();
        expect(settled?.sessionPoolId, starter).toBe(expected);
        const checked = resolveHarnessScopeForStart({ starterSessionKey: starter, agentId: "codex", ...named });
        expect(checked, starter).toEqual(settled);
      }
    } finally {
      startTargetSpy.mockRestore();
    }
  });

  it("still names the starter as the child's lead when it files the child elsewhere", async () => {
    const result = await spawnAcpDirect(createSpawnRequest({ projectId: "proj-testing" }), createRequesterContext());

    const patchCalls = gatewayRequests().filter((request) => request.method === "sessions.patch");
    expect(patchCalls[0]?.params).toMatchObject({
      key: result.childSessionKey,
      spawnedBy: STARTER,
    });
  });

  it("watches the run for its starter from before the dispatch, and again on the runId the runtime answers with", async () => {
    const firstHandle = createRelayHandle();
    const secondHandle = createRelayHandle();
    hoisted.startAcpSpawnParentStreamRelayMock
      .mockReset()
      .mockReturnValueOnce(firstHandle)
      .mockReturnValueOnce(secondHandle);

    const result = await spawnAcpDirect(createSpawnRequest(), createRequesterContext());

    expect(result.status).toBe("accepted");
    const relayCallOrder = hoisted.startAcpSpawnParentStreamRelayMock.mock.invocationCallOrder[0];
    expect(typeof relayCallOrder).toBe("number");
    expect(relayCallOrder < (agentCallOrder() ?? 0)).toBe(true);
    expect(hoisted.startAcpSpawnParentStreamRelayMock).toHaveBeenCalledWith({
      runId: findAgentGatewayCall()?.params?.idempotencyKey,
      parentSessionKey: STARTER,
      childSessionKey: result.childSessionKey,
      agentId: "codex",
      logPath: "/tmp/sess-main.acp-stream.jsonl",
    });
    expect(hoisted.startAcpSpawnParentStreamRelayMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ runId: "run-1" }),
    );
    expect(hoisted.resolveAcpSpawnStreamLogPathMock).toHaveBeenCalledWith({
      childSessionKey: result.childSessionKey,
    });
    expect(firstHandle.dispose).toHaveBeenCalledTimes(1);
    expect(secondHandle.dispose).not.toHaveBeenCalled();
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
      createSpawnRequest({ task: "Create and run a hello world program" }),
      createRequesterContext(),
    );

    expect(result.status).toBe("accepted");
    expect(result.note).toContain("linked child session");
    expect(result.note?.endsWith(notice)).toBe(true);
    // The check reads the session the spawn just initialised.
    const checked = chooseSessionHarnessModelSpy.mock.calls.at(-1)?.[0];
    expect(checked?.meta.agent).toBe("codex");
    expect(checked?.handle.sessionKey).toBe(result.childSessionKey);
  });

  it("names a routing rule's model that isn't used in the accepted note, and not for a model the start named", async () => {
    const own = "openai-codex/gpt-5.4";
    await setAgentHarness({ ...defaultAgentHarnessRow("codex", "codex"), model: own, models: [own] });
    const decide = sessionTargetDecision.resolveSessionStartTarget;
    const decideSpy = vi
      .spyOn(sessionTargetDecision, "resolveSessionStartTarget")
      .mockImplementation(async (params) => {
        const decided = await decide(params);
        return decided.kind === "target"
          ? {
              ...decided,
              target: {
                ...decided.target,
                ignoredRuleModel: { harness: "codex", model: "openai-codex/rule-model", agentModel: own },
              },
            }
          : decided;
      });
    try {
      const plain = await spawnAcpDirect(createSpawnRequest(), createRequesterContext());
      expect(plain.status).toBe("accepted");
      expect(plain.note).toContain("A routing rule names rule-model, but it isn't used");

      const named = await spawnAcpDirect(createSpawnRequest({ model: own }), createRequesterContext());
      expect(named.note).not.toContain("A routing rule names");
    } finally {
      decideSpy.mockRestore();
    }
  });

  it("hands what chose the harness to the session's start, as the door that named it says", async () => {
    await spawnAcpDirect(
      createSpawnRequest({ harness: "codex", harnessChosenBy: { by: "rule", ruleId: "r-1" } }),
      createRequesterContext(),
    );
    expect(hoisted.initializeSessionMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ harnessChosenBy: { by: "rule", ruleId: "r-1" } }),
    );
    await spawnAcpDirect(createSpawnRequest({ harness: "codex" }), createRequesterContext());
    expect(hoisted.initializeSessionMock).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ harnessChosenBy: expect.anything() }),
    );
  });

  it("records Auto or the agent's usual harness when the door names none and no rule decides", async () => {
    await spawnAcpDirect(createSpawnRequest({ askedAuto: true }), createRequesterContext());
    expect(hoisted.initializeSessionMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ harnessChosenBy: { by: "auto" } }),
    );
    await spawnAcpDirect(createSpawnRequest(), createRequesterContext());
    expect(hoisted.initializeSessionMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ harnessChosenBy: { by: "agent-default" } }),
    );
  });

  it("names it too when the start's door named the harness and passes the rule's model on", async () => {
    const own = "openai-codex/gpt-5.4";
    await setAgentHarness({ ...defaultAgentHarnessRow("codex", "codex"), model: own, models: [own] });
    const started = await spawnAcpDirect(
      createSpawnRequest({
        harness: "codex",
        ignoredRuleModel: { harness: "codex", model: "openai-codex/rule-model", agentModel: own },
      }),
      createRequesterContext(),
    );
    expect(started.status).toBe("accepted");
    expect(started.note).toContain("A routing rule names rule-model, but it isn't used");
  });

  it("keeps the note, and the spawn, when the advertised-model check fails", async () => {
    chooseSessionHarnessModelSpy.mockRejectedValueOnce(new Error("status unavailable"));

    const result = await spawnAcpDirect(createSpawnRequest(), createRequesterContext());

    expect(result.status).toBe("accepted");
    expect(result.note).toBe(ACP_SPAWN_SESSION_ACCEPTED_NOTE);
  });

  it("records on a coding-harness session the origin of the turn that started it", async () => {
    const lineagePatch = () =>
      gatewayRequests().find(
        (request) => request.method === "sessions.patch" && typeof request.params?.spawnedBy === "string",
      )?.params;
    const stranger = await spawnAcpDirect(
      createSpawnRequest({ task: "Build it" }),
      createRequesterContext({
        operatorDeviceTurn: { sessionKey: STARTER, origin: { origin: "contact", passedOn: false } },
      }),
    );
    expect(stranger.status).toBe("accepted");
    expect(lineagePatch()).toMatchObject({ spawnedBy: STARTER, messageOrigin: "contact" });

    hoisted.callGatewayMock.mockClear();
    const operator = await spawnAcpDirect(
      createSpawnRequest({ task: "Build it" }),
      createRequesterContext({
        operatorDeviceTurn: {
          sessionKey: STARTER,
          origin: { origin: "operator", passedOn: false },
        },
      }),
    );
    expect(operator.status).toBe("accepted");
    expect(lineagePatch()).toMatchObject({ messageOrigin: "operator" });

    // A turn whose run holds no origin records none on it.
    hoisted.callGatewayMock.mockClear();
    const unknown = await spawnAcpDirect(
      createSpawnRequest({ task: "Build it" }),
      createRequesterContext({
        operatorDeviceTurn: { sessionKey: STARTER, runId: "run-nobody-holds" },
      }),
    );
    expect(unknown.status).toBe("accepted");
    expect(lineagePatch()?.messageOrigin).toBeUndefined();
  });

  // The review of lane G, G1: every later turn of a harness session a scheduled turn started carries the
  // jobs that turn descends from, so they are recorded on its row beside its origin.
  it("records on a coding-harness session the scheduled jobs the starting turn descends from", async () => {
    const lineagePatch = () =>
      gatewayRequests().find(
        (request) => request.method === "sessions.patch" && typeof request.params?.spawnedBy === "string",
      )?.params;
    const result = await spawnAcpDirect(
      createSpawnRequest({ task: "Build it" }),
      createRequesterContext({
        operatorDeviceTurn: {
          sessionKey: STARTER,
          origin: { origin: "operator", passedOn: false, scheduledJobs: ["job-worker"] },
        },
      }),
    );
    expect(result.status).toBe("accepted");
    expect(lineagePatch()).toMatchObject({
      messageOrigin: "operator",
      scheduledJobs: ["job-worker"],
    });
  });

  it("sends the first task as the starting session's, with the starting turn's origin, never as a person's", async () => {
    const result = await spawnAcpDirect(
      createSpawnRequest({ task: "Build it" }),
      createRequesterContext({
        operatorDeviceTurn: {
          sessionKey: STARTER,
          origin: { origin: "operator", passedOn: false },
        },
      }),
    );

    expect(result.status).toBe("accepted");
    expect(findAgentGatewayCall()?.params).toMatchObject({
      message: "Build it",
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: STARTER,
        sourceTool: "sessions_spawn",
        origin: "operator",
      },
    });
  });

  it("keeps the spawn running when session-file persistence fails", async () => {
    hoisted.resolveSessionTranscriptFileMock.mockRejectedValueOnce(new Error("disk full"));

    const result = await spawnAcpDirect(createSpawnRequest(), createRequesterContext());

    expect(result.status).toBe("accepted");
    expect(result.childSessionKey).toMatch(/^agent:codex:acp:/);
    expect(findAgentGatewayCall()?.params?.sessionKey).toBe(result.childSessionKey);
  });

  it("runs on the model the caller names and pins it, else runs the agent's row default without pinning", async () => {
    await spawnAcpDirect(createSpawnRequest({ model: "openai-codex/gpt-5.5" }), createRequesterContext());
    expect(hoisted.initializeSessionMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        model: "openai-codex/gpt-5.5",
        pinModel: true,
        modelInitiatedBy: "agent",
      }),
    );

    await setAgentHarness({
      ...defaultAgentHarnessRow("codex", "codex"),
      model: "openai-codex/gpt-5.4",
    });
    await spawnAcpDirect(createSpawnRequest(), createRequesterContext());
    const defaultCall = hoisted.initializeSessionMock.mock.calls.at(-1)?.[0] as AcpInitializeSessionInput | undefined;
    expect(defaultCall).toMatchObject({ model: "openai-codex/gpt-5.4" });
    expect(defaultCall?.pinModel).toBeUndefined();
    expect(defaultCall?.modelInitiatedBy).toBeUndefined();

    await setAgentHarness({ ...defaultAgentHarnessRow("codex", "codex"), model: null });
    await spawnAcpDirect(createSpawnRequest(), createRequesterContext());
    const unmodelledCall = hoisted.initializeSessionMock.mock.calls.at(-1)?.[0] as
      | AcpInitializeSessionInput
      | undefined;
    expect(unmodelledCall?.model).toBeUndefined();
    expect(unmodelledCall?.pinModel).toBeUndefined();
    expect(unmodelledCall?.modelInitiatedBy).toBeUndefined();
  });

  it("marks a model its door took from a routing rule as the rule's, not the starter's", async () => {
    const modelRule = { ruleId: "coding", when: [{ provider: "scope", value: "coding" }] };
    const started = await spawnAcpDirect(
      createSpawnRequest({
        model: "openai-codex/gpt-5.5",
        modelInitiatedBy: "rule",
        modelRule,
      }),
      createRequesterContext(),
    );
    expect(started.status, String(started.error)).toBe("accepted");
    expect(hoisted.initializeSessionMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ pinModel: true, modelInitiatedBy: "rule", modelRule }),
    );
  });

  it("refuses a harness the policy does not allow, before any session state exists", async () => {
    replaceSpawnConfig({
      ...hoisted.state.cfg,
      acp: {
        enabled: true,
        backend: "acpx",
        allowedAgents: ["claudecode"],
      },
    });

    const result = await spawnAcpDirect(createSpawnRequest(), createRequesterContext());

    expect(result).toMatchObject({ status: "forbidden" });
    expect(hoisted.callGatewayMock).not.toHaveBeenCalled();
    expect(hoisted.initializeSessionMock).not.toHaveBeenCalled();
  });

  it("starts nothing while ACP is turned off", async () => {
    replaceSpawnConfig({ ...hoisted.state.cfg, acp: { ...hoisted.state.cfg.acp, enabled: false } });

    const result = await spawnAcpDirect(createSpawnRequest(), createRequesterContext());

    expect(result).toMatchObject({
      status: "forbidden",
      error: expect.stringContaining("acp.enabled=false"),
    });
    expect(ensureAcpSpawnCwdSpy).not.toHaveBeenCalled();
    expect(hoisted.callGatewayMock).not.toHaveBeenCalled();
    expect(hoisted.initializeSessionMock).not.toHaveBeenCalled();
  });

  // The route that ran a harness named by its id, in any folder, went with sessions_spawn's ACP route.
  it("refuses an agent that runs on no coding harness, before any session state exists", async () => {
    const result = await spawnAcpDirect(createSpawnRequest({ agentId: "scout" }), createRequesterContext());

    expect(result).toMatchObject({
      status: "error",
      error: expect.stringContaining("scout runs on no coding harness"),
    });
    expect(ensureAcpSpawnCwdSpy).not.toHaveBeenCalled();
    expect(hoisted.callGatewayMock).not.toHaveBeenCalled();
    expect(hoisted.initializeSessionMock).not.toHaveBeenCalled();
  });

  it("forbids a start from a sandboxed requester session", async () => {
    replaceSpawnConfig({
      ...hoisted.state.cfg,
      agents: {
        defaults: {
          sandbox: { mode: "all" },
        },
      },
    });

    const result = await spawnAcpDirect(createSpawnRequest(), {
      agentSessionKey: "agent:main:subagent:parent",
    });

    expect(result.status).toBe("forbidden");
    expect(result.error).toBe(
      "A sandboxed session cannot start a coding harness: a harness runs on the host, outside the sandbox.",
    );
    expect(hoisted.callGatewayMock).not.toHaveBeenCalled();
    expect(hoisted.initializeSessionMock).not.toHaveBeenCalled();
  });

  it("forbids a start after the requesting agent is unregistered", async () => {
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
  });

  it("disposes the pre-registered parent relay and removes the session when the gateway refuses the initial dispatch", async () => {
    const relayHandle = createRelayHandle();
    hoisted.startAcpSpawnParentStreamRelayMock.mockReturnValueOnce(relayHandle);
    hoisted.callGatewayMock.mockImplementation(async (argsUnknown: unknown) => {
      const args = argsUnknown as { method?: string };
      if (args.method === "sessions.patch") {
        return { ok: true };
      }
      if (args.method === "agent") {
        throw gatewayRefusal("agent dispatch failed");
      }
      if (args.method === "sessions.delete") {
        return { ok: true };
      }
      return {};
    });

    const result = await spawnAcpDirect(createSpawnRequest(), createRequesterContext());

    expect(result.status).toBe("error");
    expect(result.error).toContain("agent dispatch failed");
    expect(relayHandle.dispose).toHaveBeenCalledTimes(1);
    expect(gatewayRequests().find((request) => request.method === "sessions.delete")?.params).toMatchObject({
      key: result.childSessionKey,
      deleteTranscript: true,
    });
  });

  // A-1125-48: the harness runtime refuses a session its computer cannot run at the ensure, so a start answers with that
  // sentence and leaves nothing; before, the start was "accepted" and its first turn refused.
  it("answers a computer's refusal at the ensure as its own error, and removes the session it made", async () => {
    const refusal =
      "robin may change only its folder, and Claude Code has no sandbox on Sam's server that could hold it to its folder, so it was not started there.";
    hoisted.initializeSessionMock.mockRejectedValueOnce(new Error(refusal));

    const result = await spawnAcpDirect(createSpawnRequest(), createRequesterContext());

    expect(result).toMatchObject({
      status: "error",
      error: expect.stringContaining("so it was not started there"),
    });
    const created = gatewayRequests().find(
      (request) => request.method === "sessions.patch" && typeof request.params?.spawnedBy === "string",
    );
    expect(gatewayRequests().find((request) => request.method === "sessions.delete")?.params).toMatchObject({
      key: created?.params?.key,
    });
    expect(findAgentGatewayCall()).toBeUndefined();
  });

  it("removes the session, and starts no harness, when its place in the tree cannot be recorded", async () => {
    const afterCreate = vi.fn(async () => {
      throw new Error("The harness's team could not be recorded: the session store has no row for it.");
    });

    const result = await spawnAcpDirect(createSpawnRequest(), createRequesterContext({ afterCreate }));

    expect(result).toMatchObject({
      status: "error",
      error: expect.stringContaining("could not be recorded"),
    });
    const created = gatewayRequests().find(
      (request) => request.method === "sessions.patch" && typeof request.params?.spawnedBy === "string",
    );
    expect(gatewayRequests().find((request) => request.method === "sessions.delete")?.params).toMatchObject({
      key: created?.params?.key,
      internalDeleteKind: "ephemeral",
    });
    expect(hoisted.initializeSessionMock).not.toHaveBeenCalled();
    expect(findAgentGatewayCall()).toBeUndefined();
    expect(hoisted.startAcpSpawnParentStreamRelayMock).not.toHaveBeenCalled();
  });

  it("creates the folder it starts in, inside its home, before any session state is created", async () => {
    const folder = path.join(harnessAgentHome("codex"), "repos", "does-not-exist-yet");

    const result = await spawnAcpDirect(
      createSpawnRequest({ cwd: "repos/does-not-exist-yet" }),
      createRequesterContext(),
    );

    expect(result.status).toBe("accepted");
    expect(ensureAcpSpawnCwdSpy).toHaveBeenCalledWith(folder);
    const ensureOrder = ensureAcpSpawnCwdSpy.mock.invocationCallOrder[0];
    const firstGatewayOrder = hoisted.callGatewayMock.mock.invocationCallOrder[0];
    expect(typeof ensureOrder).toBe("number");
    expect(typeof firstGatewayOrder).toBe("number");
    expect(ensureOrder < firstGatewayOrder).toBe(true);
    expect(hoisted.initializeSessionMock).toHaveBeenCalledWith(expect.objectContaining({ cwd: folder }));
  });

  it("returns a plain error and creates no session state when the folder cannot be created", async () => {
    ensureAcpSpawnCwdSpy.mockResolvedValueOnce({
      ok: false,
      error: "cwd could not be created: repos/x (EACCES: permission denied)",
    });

    const result = await spawnAcpDirect(createSpawnRequest({ cwd: "repos/x" }), createRequesterContext());

    expect(result.status).toBe("error");
    expect(result.error).toBe("cwd could not be created: repos/x (EACCES: permission denied)");
    expect(result.error).not.toContain("isolation");
    expect(hoisted.callGatewayMock).not.toHaveBeenCalled();
    expect(hoisted.initializeSessionMock).not.toHaveBeenCalled();
  });

  it("seeds the child transcript header with the session cwd at spawn time", async () => {
    const result = await spawnAcpDirect(createSpawnRequest(), createRequesterContext());

    expect(result.status).toBe("accepted");
    expect(ensureSessionTranscriptHeaderSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionFile: "/tmp/agents/codex/sessions/sess-123.jsonl",
        sessionId: "sess-123",
        cwd: harnessAgentHome("codex"),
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

  it("rejects a malformed label before creating any session state", async () => {
    const result = await spawnAcpDirect(createSpawnRequest({ label: "x".repeat(513) }), createRequesterContext());

    expect(result).toMatchObject({ status: "error", error: expect.stringContaining("too long") });
    expect(hoisted.callGatewayMock).not.toHaveBeenCalled();
    expect(hoisted.initializeSessionMock).not.toHaveBeenCalled();
  });

  it("deletes the pre-created session entry after a failed spawn so a same-label retry succeeds", async () => {
    hoisted.initializeSessionMock.mockRejectedValueOnce(new Error("ACP session init failed: backend exploded"));

    const failed = await spawnAcpDirect(createSpawnRequest({ label: "retry-me" }), createRequesterContext());

    expect(failed.status).toBe("error");
    const createPatch = gatewayRequests().find(
      (request) => request.method === "sessions.patch" && request.params?.label === "retry-me",
    );
    expect(createPatch?.params?.key).toMatch(/^agent:codex:acp:/);
    const deleteCall = gatewayRequests().find((request) => request.method === "sessions.delete");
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
    const createPatch = gatewayRequests().find(
      (request) => request.method === "sessions.patch" && request.params?.label === "stuck-label",
    );
    expect(createPatch?.params?.key).toMatch(/^agent:codex:acp:/);
    const releasePatch = gatewayRequests().find(
      (request) => request.method === "sessions.patch" && request.params?.label === null,
    );
    expect(releasePatch?.params?.key).toBe(createPatch?.params?.key);
  });

  // Plan `harness-agents`: a harness agent's chat is keyed by its own id and
  // runs on the harness its row names, in its home (round contract 3).
  describe("a harness agent", () => {
    it("is started under its own id, on its row's harness, in its home", async () => {
      await setAgentHarness(defaultAgentHarnessRow("robin", "codex"));
      const result = await spawnAcpDirect(
        { task: "Do the parser", agentId: "robin" },
        { agentSessionKey: "agent:main:main" },
      );
      expect(result.status).toBe("accepted");
      expect(result.childSessionKey).toMatch(/^agent:robin:acp:/);
      expect(hoisted.initializeSessionMock).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionKey: result.childSessionKey,
          agent: "codex",
          cwd: harnessAgentHome("robin"),
        }),
      );
    });

    it("is not started from a sandboxed session", async () => {
      await setAgentHarness(defaultAgentHarnessRow("robin", "codex"));
      const result = await spawnAcpDirect(
        { task: "Do the parser", agentId: "robin" },
        { agentSessionKey: "agent:main:main", sandboxed: true },
      );
      expect(result.status).toBe("forbidden");
      expect(hoisted.callGatewayMock).not.toHaveBeenCalled();
      expect(hoisted.initializeSessionMock).not.toHaveBeenCalled();
    });

    it("is not started in a folder out of its home, nor on a harness the policy does not allow", async () => {
      await setAgentHarness(defaultAgentHarnessRow("robin", "codex"));
      await setAgentHarness(defaultAgentHarnessRow("quill", "claude"));
      for (const cwd of ["/etc", "../codex", "repos/../../codex", "repos\\..\\..\\codex"]) {
        const outside = await spawnAcpDirect(
          { task: "Do the parser", agentId: "robin", cwd },
          { agentSessionKey: "agent:main:main" },
        );
        expect(outside, cwd).toMatchObject({
          status: "error",
          error: expect.stringContaining("inside the agent's home"),
        });
      }
      const notAllowed = await spawnAcpDirect(
        { task: "Do the parser", agentId: "quill" },
        { agentSessionKey: "agent:main:main" },
      );
      expect(notAllowed).toMatchObject({
        status: "forbidden",
        error: expect.stringContaining('"claude"'),
      });
      expect(ensureAcpSpawnCwdSpy).not.toHaveBeenCalled();
      expect(hoisted.callGatewayMock).not.toHaveBeenCalled();
      expect(hoisted.initializeSessionMock).not.toHaveBeenCalled();
    });

    // T-1214: an explicit model pin on an own-sign-in harness (Antigravity CLI) checks live models at start,
    // refusing and cleaning up if unservable; unpinned starts stay lazy.
    it("refuses an unservable explicit pin on an own-sign-in harness at start and cleans up, while unpinned stays lazy", async () => {
      replaceSpawnConfig({
        acp: {
          enabled: true,
          backend: "arc",
          allowedAgents: ["codex", "antigravity"],
        },
        session: {
          mainKey: "main",
          scope: "per-sender",
        },
      });
      await changeMachine("work-box", () => ({
        write: {
          name: "work-box",
          kind: "sidekick",
          nodeId: "node-work",
          setup: [],
          notes: "",
          provenance: { createdBy: "test", createdAt: 1, updatedBy: "test", updatedAt: 1 },
        },
        result: undefined,
      }));
      await setAgentHarness({
        ...defaultAgentHarnessRow("agy-local", "antigravity"),
        machine: "work-box",
        model: "antigravity/claude-opus-5-5",
      });
      const readLiveModels = vi.fn(async () => ({
        availableModels: ["gemini-4-neon", "gemini-4-carbon"],
        currentModel: "gemini-4-neon",
      }));
      const closeRuntime = vi.fn(async () => {});
      hoisted.initializeSessionMock.mockImplementation(async (input: AcpInitializeSessionInput) => ({
        runtime: {
          ensureSession: vi.fn(),
          runTurn: vi.fn(),
          cancel: vi.fn(async () => {}),
          close: closeRuntime,
          readLiveModels,
        },
        handle: {
          sessionKey: input.sessionKey,
          backend: "arc",
          runtimeSessionName: input.sessionKey,
        },
        meta: {
          backend: "arc",
          agent: input.agent,
          runtimeSessionName: input.sessionKey,
          mode: input.mode,
          state: "idle",
          lastActivityAt: Date.now(),
          ...(input.model ? { runtimeOptions: { model: input.model } } : {}),
          ...(input.pinModel && input.model ? { modelPinned: true as const } : {}),
        },
      }));

      // Unpinned start (even with a row default model) stays lazy (no readLiveModels call, no pinModel).
      const unpinned = await spawnAcpDirect(
        { task: "Check repo", agentId: "agy-local" },
        { agentSessionKey: "agent:main:main" },
      );
      expect(unpinned.status).toBe("accepted");
      expect(readLiveModels).not.toHaveBeenCalled();
      expect(hoisted.initializeSessionMock).toHaveBeenLastCalledWith(expect.not.objectContaining({ pinModel: true }));

      // Explicit pin missing from live account models refuses cleanly at start (after one partial-list re-read)
      // and cleans up the runtime + session without dispatching an agent turn.
      hoisted.callGatewayMock.mockClear();
      const refused = await spawnAcpDirect(
        {
          task: "Review PR",
          agentId: "agy-local",
          model: "antigravity/claude-opus-5-5",
          effort: "high",
        },
        { agentSessionKey: "agent:main:main" },
      );
      expect(refused).toMatchObject({
        status: "error",
        error:
          "Antigravity CLI's signed-in account does not offer antigravity/claude-opus-5-5 right now. Models offered now: antigravity/gemini-4-neon, antigravity/gemini-4-carbon.",
      });
      expect(readLiveModels).toHaveBeenCalledTimes(2);
      expect(closeRuntime).toHaveBeenCalledTimes(1);
      expect(gatewayRequests().some((request) => request.method === "agent")).toBe(false);

      // The same model by its catalogue name is saved and checked as the harness's own ref.
      const byCatalogueName = await spawnAcpDirect(
        { task: "Review PR", agentId: "agy-local", model: "anthropic/claude-opus-5-5" },
        { agentSessionKey: "agent:main:main" },
      );
      expect(byCatalogueName).toMatchObject({
        status: "error",
        error: expect.stringContaining("does not offer antigravity/claude-opus-5-5 right now"),
      });
      expect(hoisted.initializeSessionMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ model: "antigravity/claude-opus-5-5", pinModel: true }),
      );
    });

    it("says in the note which pool sign-in it took when an earlier one was passed over, without naming the computer", async () => {
      replaceSpawnConfig({
        acp: { enabled: true, backend: "arc", allowedAgents: ["claude", "antigravity"] },
        session: { mainKey: "main", scope: "per-sender" },
      });
      await changeMachine("work-box", () => ({
        write: {
          name: "work-box",
          kind: "sidekick",
          nodeId: "node-work",
          setup: [],
          notes: "",
          provenance: { createdBy: "test", createdAt: 1, updatedBy: "test", updatedAt: 1 },
        },
        result: undefined,
      }));
      await setAgentHarness({
        ...defaultAgentHarnessRow("claude-switched", "claude"),
        machine: "work-box",
        reach: "computer",
      });
      const signIn = (home: string, status: "signed-in" | "expired") => ({
        type: "machine" as const,
        provider: "google-antigravity",
        nodeId: "node-work",
        home,
        status,
        statusAt: 1,
      });
      const [first, second] = ["home-1", "home-2"].map((home) =>
        machineSignInProfileId("node-work", "google-antigravity", home),
      );
      const allowed = { allowed: true, by: "operator" as const, at: "2026-12-01T00:00:00.000Z" };
      saveAuthProfileStore({
        version: 1,
        profiles: { [first]: signIn("home-1", "expired"), [second]: signIn("home-2", "signed-in") },
        agentUse: { [first]: allowed, [second]: allowed },
      });
      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [],
        strategy: { kind: "inherit" },
        harnessSignInRefs: [first, second],
      });

      const result = await spawnAcpDirect(
        { task: "Check repo", agentId: "claude-switched", harness: "antigravity" },
        { agentSessionKey: "agent:main:main" },
      );

      expect(result).toMatchObject({ status: "accepted" });
      expect(result.note).toContain(ACP_SPAWN_SESSION_ACCEPTED_NOTE);
      expect(result.note).toContain("runs on sign-in number 2");
      expect(result.note).toContain("number 1: not signed in");
      expect(result.note).not.toContain("work-box");
    });

    it("surfaces stream-slot seatWait in SpawnAcpResult.waiting and note to the starter", async () => {
      const streamWait = {
        resource: "stream:node-work",
        seats: 16,
        held: 16,
        position: 1,
        ahead: 0,
        message: "waiting for a stream slot on PC (16/16 streams in use); 0 ahead",
      };
      hoisted.initializeSessionMock.mockImplementationOnce(async (input: AcpInitializeSessionInput) => ({
        runtime: {
          ensureSession: vi.fn(),
          runTurn: vi.fn(),
          cancel: vi.fn(async () => {}),
          close: vi.fn(async () => {}),
        },
        handle: {
          sessionKey: input.sessionKey,
          backend: "acpx",
          runtimeSessionName: input.sessionKey,
        },
        meta: {
          backend: "acpx",
          agent: input.agent,
          runtimeSessionName: input.sessionKey,
          mode: input.mode,
          state: "idle",
          lastActivityAt: Date.now(),
        },
        seatWait: streamWait,
      }));

      const result = await spawnAcpDirect(createSpawnRequest(), createRequesterContext());
      expect(result).toMatchObject({
        status: "accepted",
        waiting: streamWait,
        note: expect.stringContaining(streamWait.message),
      });
    });

    it("cleans up a server-written row when sessions.patch times out on the client", async () => {
      let createdKey = "";
      hoisted.callGatewayMock.mockImplementation(async (argsUnknown: unknown) => {
        const args = argsUnknown as { method?: string; params?: Record<string, unknown> };
        if (args.method === "sessions.patch") {
          createdKey = typeof args.params?.key === "string" ? args.params.key : "";
          // Simulate the gateway writing the row before the 10 s client timeout fired.
          sessionStoreGetSpy.mockImplementation((pathArg, keyArg) =>
            keyArg === createdKey
              ? {
                  sessionId: "sess-orphan",
                  updatedAt: Date.now(),
                  spawnedBy: STARTER,
                  label: "admin-visual-check-harnesses",
                }
              : realSessionStoreGet(pathArg, keyArg),
          );
          throw new Error("gateway timeout after 10000ms");
        }
        if (args.method === "sessions.delete") {
          return { ok: true };
        }
        return {};
      });

      const result = await spawnAcpDirect(
        createSpawnRequest({ label: "admin-visual-check-harnesses" }),
        createRequesterContext(),
      );

      expect(result).toMatchObject({ status: "error", error: "gateway timeout after 10000ms" });
      expect(createdKey).toMatch(/^agent:codex:acp:/);
      const deleteCall = gatewayRequests().find((request) => request.method === "sessions.delete");
      expect(deleteCall?.params).toMatchObject({
        key: createdKey,
        internalDeleteKind: "ephemeral",
        deleteTranscript: true,
      });
    });

    it("removes an orphan row via the locked SessionStore fallback when sessions.delete also fails", async () => {
      const os = await import("node:os");
      const fs = await import("node:fs");
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-spawn-fallback-"));
      const storePath = path.join(tmpDir, "sessions.json");
      resolveStorePathSpy.mockReturnValue(storePath);
      isLabelTakenSpy.mockImplementation((p, label) => sessionConfig.SessionStore.isLabelTaken.call(null, p, label));
      // Use real SessionStore reads/deletes backed by SQLite for this storePath.
      sessionStoreGetSpy.mockImplementation((p, key) => realSessionStoreGet(p, key));
      isLabelTakenSpy.mockRestore();

      let createdKey = "";
      hoisted.callGatewayMock.mockImplementation(async (argsUnknown: unknown) => {
        const args = argsUnknown as { method?: string; params?: Record<string, unknown> };
        if (args.method === "sessions.patch" && args.params?.failIfExists) {
          createdKey = typeof args.params?.key === "string" ? args.params.key : "";
          await sessionConfig.SessionStore.upsert(storePath, createdKey, {
            sessionId: "sess-fallback-real",
            updatedAt: Date.now(),
            spawnedBy: STARTER,
            label: "fallback-label",
          });
          throw new Error("gateway timeout after 10000ms");
        }
        if (args.method === "sessions.delete") {
          throw new Error("gateway timeout after 30000ms");
        }
        return {};
      });

      try {
        const result = await spawnAcpDirect(createSpawnRequest({ label: "fallback-label" }), createRequesterContext());
        expect(result.status).toBe("error");
        expect(realSessionStoreGet(storePath, createdKey)).toBeUndefined();
        expect(sessionConfig.SessionStore.isLabelTaken(storePath, "fallback-label")).toBe(false);
        // No sessions.patch label=null needed because the row was deleted in-process.
        expect(
          gatewayRequests().some((request) => request.method === "sessions.patch" && request.params?.label === null),
        ).toBe(false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("answers true from the locked SessionStore fallback only when it removed the row", async () => {
      const os = await import("node:os");
      const fs = await import("node:fs");
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-spawn-fallback-result-"));
      const storePath = path.join(tmpDir, "sessions.json");
      const sessionKey = "agent:codex:acp:fallback-result";
      const fallback = (why: string) =>
        deleteFailedSpawnRowInProcessFallbackForTests({
          storePath,
          agentId: "codex",
          sessionKey,
          sessionCreated: true,
          expectedSpawnedBy: STARTER,
          why,
          requireSessionId: true,
        });
      const seed = async () =>
        await sessionConfig.SessionStore.upsert(storePath, sessionKey, {
          sessionId: "sess-fallback-result",
          updatedAt: Date.now(),
          spawnedBy: STARTER,
        });
      try {
        await seed();
        expect(await fallback("removed")).toBe(true);
        expect(realSessionStoreGet(storePath, sessionKey)).toBeUndefined();

        // The row is read, but the locked compare-and-delete then finds it gone or replaced.
        for (const outcome of ["missing", "conflict"] as const) {
          await seed();
          const deleteSpy = vi.spyOn(sessionConfig.SessionStore, "deleteIfSessionId").mockResolvedValueOnce(outcome);
          try {
            expect(await fallback(outcome)).toBe(false);
            expect(deleteSpy).toHaveBeenCalledTimes(1);
          } finally {
            deleteSpy.mockRestore();
          }
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("removes a row that lands after the first check once the delayed re-check runs", async () => {
      const os = await import("node:os");
      const fs = await import("node:fs");
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-spawn-late-row-"));
      const storePath = path.join(tmpDir, "sessions.json");
      resolveStorePathSpy.mockReturnValue(storePath);
      isLabelTakenSpy.mockRestore();

      const patchedKeys: string[] = [];
      hoisted.callGatewayMock.mockImplementation(async (argsUnknown: unknown) => {
        const args = argsUnknown as { method?: string; params?: Record<string, unknown> };
        if (args.method === "sessions.patch" && args.params?.failIfExists) {
          // The client gives up; the server's write is still queued.
          patchedKeys.push(typeof args.params?.key === "string" ? args.params.key : "");
          throw new Error("gateway timeout after 10000ms");
        }
        if (args.method === "sessions.delete") {
          throw new Error("unexpected sessions.delete");
        }
        return {};
      });

      try {
        const ours = await spawnAcpDirect(createSpawnRequest({ label: "late-ours" }), createRequesterContext());
        const theirs = await spawnAcpDirect(createSpawnRequest({ label: "late-theirs" }), createRequesterContext());
        expect(ours.status).toBe("error");
        expect(theirs.status).toBe("error");
        const [oursKey, theirsKey] = patchedKeys;
        // The first look found nothing, so nothing was deleted yet.
        expect(gatewayRequests().some((request) => request.method === "sessions.delete")).toBe(false);
        const timers = pendingLateOrphanRecheckTimersForTests();
        expect(timers).toHaveLength(2);
        // One pending look never holds the process open.
        expect(timers.every((timer) => !timer.hasRef())).toBe(true);

        // The queued writes land after the first look: one is this start's
        // row, the other has since been taken by another starter.
        await sessionConfig.SessionStore.upsert(storePath, oursKey, {
          sessionId: "sess-late-ours",
          updatedAt: Date.now(),
          spawnedBy: STARTER,
          label: "late-ours",
        });
        await sessionConfig.SessionStore.upsert(storePath, theirsKey, {
          sessionId: "sess-late-theirs",
          updatedAt: Date.now(),
          spawnedBy: "agent:other:main",
          label: "late-theirs",
        });
        expect(realSessionStoreGet(storePath, oursKey)).toBeDefined();

        await runLateOrphanRechecksForTests();

        expect(realSessionStoreGet(storePath, oursKey)).toBeUndefined();
        expect(sessionConfig.SessionStore.isLabelTaken(storePath, "late-ours")).toBe(false);
        expect(realSessionStoreGet(storePath, theirsKey)?.sessionId).toBe("sess-late-theirs");
        expect(pendingLateOrphanRecheckTimersForTests()).toHaveLength(0);
        // Still the store path only: sessions.delete was never called.
        expect(gatewayRequests().some((request) => request.method === "sessions.delete")).toBe(false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("leaves pre-existing rows untouched when sessions.patch is refused for an existing key or label", async () => {
      const os = await import("node:os");
      const fs = await import("node:fs");
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-spawn-refused-"));
      const storePath = path.join(tmpDir, "sessions.json");
      resolveStorePathSpy.mockReturnValue(storePath);

      try {
        // Case 1: label clash on a different key — nothing exists under the generated key.
        hoisted.callGatewayMock.mockImplementationOnce(async () => {
          throw new Error("label already in use: taken-elsewhere");
        });
        const labelClash = await spawnAcpDirect(
          createSpawnRequest({ label: "taken-elsewhere" }),
          createRequesterContext(),
        );
        expect(labelClash.status).toBe("error");
        expect(gatewayRequests().some((request) => request.method === "sessions.delete")).toBe(false);

        // Case 2: failIfExists where the row belongs to another starter, has entry.acp, or has assistant replies.
        const transcriptPath = path.join(tmpDir, "sess-replied.jsonl");
        fs.writeFileSync(
          transcriptPath,
          `${JSON.stringify({ type: "message", message: { role: "assistant", content: "hi" } })}\n`,
          "utf-8",
        );
        for (const existingRow of [
          { sessionId: "sess-other", updatedAt: Date.now(), spawnedBy: "agent:other:main" },
          {
            sessionId: "sess-acp",
            updatedAt: Date.now(),
            spawnedBy: STARTER,
            acp: {
              backend: "acpx",
              agent: "codex",
              runtimeSessionName: "existing",
              mode: "persistent" as const,
              state: "idle" as const,
              lastActivityAt: Date.now(),
            },
          },
          {
            sessionId: "sess-replied",
            sessionFile: transcriptPath,
            updatedAt: Date.now(),
            spawnedBy: STARTER,
          },
        ]) {
          hoisted.callGatewayMock.mockClear();
          sessionStoreGetSpy.mockImplementation((p, key) =>
            key.startsWith("agent:codex:acp:") ? existingRow : realSessionStoreGet(p, key),
          );
          hoisted.callGatewayMock.mockImplementationOnce(async () => {
            throw new Error("session already exists");
          });
          const refused = await spawnAcpDirect(createSpawnRequest(), createRequesterContext());
          expect(refused.status).toBe("error");
          expect(gatewayRequests().some((request) => request.method === "sessions.delete")).toBe(false);
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("closes runtimeCloseHandle and deletes the session when the gateway refuses the first agent dispatch", async () => {
      const closeRuntime = vi.fn(async () => {});
      hoisted.initializeSessionMock.mockResolvedValueOnce({
        runtime: { close: closeRuntime },
        handle: {
          sessionKey: "agent:codex:acp:agent-fail",
          backend: "acpx",
          runtimeSessionName: "agent:codex:acp:agent-fail:runtime",
        },
        meta: {
          backend: "acpx",
          agent: "codex",
          runtimeSessionName: "agent:codex:acp:agent-fail:runtime",
          mode: "persistent",
          state: "idle",
          lastActivityAt: Date.now(),
        },
      });
      hoisted.callGatewayMock.mockImplementation(async (argsUnknown: unknown) => {
        const args = argsUnknown as { method?: string };
        if (args.method === "agent") {
          throw gatewayRefusal("agent refused");
        }
        return { ok: true };
      });
      const deleteProjectRowsSpy = vi.spyOn(projectsStore, "deleteSessionProjectIds").mockReturnValue(1);

      try {
        const result = await spawnAcpDirect(createSpawnRequest({ label: "agent-fail" }), createRequesterContext());

        expect(result).toMatchObject({ status: "error", error: "agent refused" });
        expect(closeRuntime).toHaveBeenCalledTimes(1);
        expect(gatewayRequests().some((request) => request.method === "sessions.delete")).toBe(true);
        expect(deleteProjectRowsSpy).toHaveBeenCalledTimes(1);
        expect(deleteProjectRowsSpy).toHaveBeenCalledWith([result.childSessionKey]);
      } finally {
        deleteProjectRowsSpy.mockRestore();
      }
    });

    describe("a first agent dispatch the gateway never answered", () => {
      type TimedOutStart = {
        storePath: string;
        tmpDir: string;
        closeRuntime: ReturnType<typeof vi.fn>;
        relay: ReturnType<typeof createRelayHandle>;
        created: { key: string; idem: string };
      };

      // The child's project row goes only with a dispatch the gateway refused.
      // Made per test: other tests restore the same function, which would detach a shared spy.
      let deleteProjectRowsSpy: MockInstance<typeof projectsStore.deleteSessionProjectIds>;
      beforeEach(() => {
        deleteProjectRowsSpy = vi.spyOn(projectsStore, "deleteSessionProjectIds").mockReturnValue(1);
      });
      afterEach(() => {
        deleteProjectRowsSpy.mockRestore();
      });

      // A real store row for the new session, a runtime with a close to watch,
      // and a dispatch that times out on the client after `onAgent` ran.
      async function startTimingOut(onAgent: (key: string, idem: string, dir: string) => void | Promise<void>) {
        const os = await import("node:os");
        const fs = await import("node:fs");
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-spawn-dispatch-timeout-"));
        const storePath = path.join(tmpDir, "sessions.json");
        resolveStorePathSpy.mockReturnValue(storePath);
        isLabelTakenSpy.mockReturnValue(false);
        const closeRuntime = vi.fn(async () => {});
        hoisted.initializeSessionMock.mockImplementationOnce(async (input: AcpInitializeSessionInput) => ({
          runtime: { close: closeRuntime },
          handle: { sessionKey: input.sessionKey, backend: "acpx", runtimeSessionName: `${input.sessionKey}:runtime` },
          meta: {
            backend: "acpx",
            agent: "codex",
            runtimeSessionName: `${input.sessionKey}:runtime`,
            mode: "persistent",
            state: "idle",
            lastActivityAt: Date.now(),
          },
        }));
        const relay = createRelayHandle();
        hoisted.startAcpSpawnParentStreamRelayMock.mockReturnValueOnce(relay);
        const created = { key: "", idem: "" };
        hoisted.callGatewayMock.mockImplementation(async (argsUnknown: unknown) => {
          const args = argsUnknown as { method?: string; params?: Record<string, unknown> };
          if (args.method === "sessions.patch" && args.params?.failIfExists) {
            created.key = String(args.params.key);
            await sessionConfig.SessionStore.upsert(storePath, created.key, {
              sessionId: "sess-dispatch",
              sessionFile: path.join(tmpDir, "sess-dispatch.jsonl"),
              updatedAt: Date.now(),
              spawnedBy: STARTER,
            });
            return { ok: true };
          }
          if (args.method === "agent") {
            created.idem = String(args.params?.idempotencyKey);
            await onAgent(created.key, created.idem, tmpDir);
            throw new Error("gateway timeout after 10000ms");
          }
          if (args.method === "sessions.delete") {
            throw new Error("unexpected sessions.delete");
          }
          return { ok: true };
        });
        const result = await spawnAcpDirect(createSpawnRequest(), createRequesterContext());
        const start: TimedOutStart = { storePath, tmpDir, closeRuntime, relay, created };
        return { result, start };
      }

      async function removeTmp(start: TimedOutStart) {
        const fs = await import("node:fs");
        fs.rmSync(start.tmpDir, { recursive: true, force: true });
      }

      const takeRun = (key: string, idem: string) => {
        // What `agent` writes before it answers "accepted".
        sessionInputStore.recordSessionInputReceiptIfAbsent(getPlayerOneDb(), {
          sessionKey: key,
          idempotencyKey: idem,
        });
      };

      it("keeps a session whose run the gateway took, and says it started", async () => {
        const { result, start } = await startTimingOut(takeRun);
        try {
          expect(result).toMatchObject({
            status: "accepted",
            childSessionKey: start.created.key,
            runId: start.created.idem,
          });
          expect(result.note).toContain(ACP_SPAWN_SLOW_CONFIRM_NOTE);
          expect(result.error).toBeUndefined();
          expect(start.closeRuntime).not.toHaveBeenCalled();
          expect(hoisted.closeSessionMock).not.toHaveBeenCalled();
          expect(start.relay.dispose).not.toHaveBeenCalled();
          expect(pendingLateOrphanRecheckTimersForTests()).toHaveLength(0);
          expect(realSessionStoreGet(start.storePath, start.created.key)?.sessionId).toBe("sess-dispatch");
          expect(gatewayRequests().some((request) => request.method === "sessions.delete")).toBe(false);
          expect(deleteProjectRowsSpy).not.toHaveBeenCalled();
          await runLateOrphanRechecksForTests();
          expect(deleteProjectRowsSpy).not.toHaveBeenCalled();
        } finally {
          await removeTmp(start);
        }
      });

      it("keeps a session whose transcript holds the dispatch, without calling it accepted", async () => {
        const fs = await import("node:fs");
        const { result, start } = await startTimingOut((_key, idem, dir) => {
          fs.writeFileSync(
            path.join(dir, "sess-dispatch.jsonl"),
            `${JSON.stringify({ type: "message", message: { role: "user", content: "task", idempotencyKey: idem } })}\n`,
          );
        });
        try {
          // No receipt, so never "accepted"; but the session is not removed.
          expect(result.status).toBe("error");
          expect(result.error).toContain("is kept");
          expect(start.closeRuntime).not.toHaveBeenCalled();
          expect(pendingLateOrphanRecheckTimersForTests()).toHaveLength(0);
          expect(realSessionStoreGet(start.storePath, start.created.key)?.sessionId).toBe("sess-dispatch");
          expect(deleteProjectRowsSpy).not.toHaveBeenCalled();
          await runLateOrphanRechecksForTests();
          expect(deleteProjectRowsSpy).not.toHaveBeenCalled();
        } finally {
          await removeTmp(start);
        }
      });

      it("removes a session whose run never started, only once the delayed re-check finds nothing", async () => {
        const { result, start } = await startTimingOut(() => {});
        try {
          expect(result.status).toBe("error");
          expect(result.error).toContain("gateway timeout after 10000ms");
          // Nothing removed or closed on the first look.
          expect(start.closeRuntime).not.toHaveBeenCalled();
          expect(realSessionStoreGet(start.storePath, start.created.key)).toBeDefined();
          expect(start.relay.dispose).toHaveBeenCalledTimes(1);
          const timers = pendingLateOrphanRecheckTimersForTests();
          expect(timers).toHaveLength(1);
          expect(timers.every((timer) => !timer.hasRef())).toBe(true);
          expect(deleteProjectRowsSpy).not.toHaveBeenCalled();

          await runLateOrphanRechecksForTests();

          expect(deleteProjectRowsSpy).not.toHaveBeenCalled();
          expect(realSessionStoreGet(start.storePath, start.created.key)).toBeUndefined();
          expect(start.closeRuntime).toHaveBeenCalledTimes(1);
          expect(hoisted.closeSessionMock).toHaveBeenCalledWith(
            expect.objectContaining({ sessionKey: start.created.key, reason: "spawn-failed" }),
          );
          // Only the locked store delete, never sessions.delete.
          expect(gatewayRequests().some((request) => request.method === "sessions.delete")).toBe(false);
        } finally {
          await removeTmp(start);
        }
      });

      it("removes the row before closing the runtime, so a slow close never outlasts the look", async () => {
        const { start } = await startTimingOut(() => {});
        try {
          const rowAtClose: unknown[] = [];
          start.closeRuntime.mockImplementation(async () => {
            rowAtClose.push(realSessionStoreGet(start.storePath, start.created.key));
          });

          await runLateOrphanRechecksForTests();

          expect(start.closeRuntime).toHaveBeenCalledTimes(1);
          expect(rowAtClose).toEqual([undefined]);
        } finally {
          await removeTmp(start);
        }
      });

      it("closes nothing when the locked delete answers missing or conflict", async () => {
        for (const outcome of ["missing", "conflict"] as const) {
          hoisted.closeSessionMock.mockClear();
          const { start } = await startTimingOut(() => {});
          const deleteIfSessionIdSpy = vi
            .spyOn(sessionConfig.SessionStore, "deleteIfSessionId")
            .mockResolvedValueOnce(outcome);
          try {
            await runLateOrphanRechecksForTests();

            expect(deleteIfSessionIdSpy).toHaveBeenCalledTimes(1);
            expect(realSessionStoreGet(start.storePath, start.created.key)?.sessionId).toBe("sess-dispatch");
            expect(start.closeRuntime).not.toHaveBeenCalled();
            expect(hoisted.closeSessionMock).not.toHaveBeenCalled();
          } finally {
            deleteIfSessionIdSpy.mockRestore();
            await removeTmp(start);
          }
        }
      });

      it("keeps a session whose run the gateway took between the first look and the re-check", async () => {
        const { result, start } = await startTimingOut(() => {});
        try {
          expect(result.status).toBe("error");
          expect(pendingLateOrphanRecheckTimersForTests()).toHaveLength(1);

          expect(deleteProjectRowsSpy).not.toHaveBeenCalled();

          takeRun(start.created.key, start.created.idem);
          await runLateOrphanRechecksForTests();

          expect(deleteProjectRowsSpy).not.toHaveBeenCalled();
          expect(realSessionStoreGet(start.storePath, start.created.key)?.sessionId).toBe("sess-dispatch");
          expect(start.closeRuntime).not.toHaveBeenCalled();
          expect(hoisted.closeSessionMock).not.toHaveBeenCalled();
          expect(pendingLateOrphanRecheckTimersForTests()).toHaveLength(0);
        } finally {
          await removeTmp(start);
        }
      });

      it("keeps the session and its project row when the receipt store can't be read", async () => {
        const findOutcomeSpy = vi.spyOn(sessionInputStore, "findRecordedSessionInputOutcome").mockImplementation(() => {
          throw new Error("receipt store locked");
        });
        const { result, start } = await startTimingOut(() => {});
        try {
          expect(result.status).toBe("error");
          expect(result.error).toContain("could not check whether its run started");
          expect(pendingLateOrphanRecheckTimersForTests()).toHaveLength(1);

          await runLateOrphanRechecksForTests();

          expect(findOutcomeSpy).toHaveBeenCalledTimes(2);
          expect(realSessionStoreGet(start.storePath, start.created.key)?.sessionId).toBe("sess-dispatch");
          expect(start.closeRuntime).not.toHaveBeenCalled();
          expect(deleteProjectRowsSpy).not.toHaveBeenCalled();
        } finally {
          findOutcomeSpy.mockRestore();
          await removeTmp(start);
        }
      });
    });

    it("leaves a seat-queued (waiting) start accepted without rolling it back", async () => {
      const closeRuntime = vi.fn(async () => {});
      const seatWait = {
        seat: "agy-pc",
        position: 1,
        message: "Queued for seat agy-pc (position 1)",
      };
      hoisted.initializeSessionMock.mockResolvedValueOnce({
        runtime: { close: closeRuntime },
        handle: {
          sessionKey: "agent:codex:acp:queued",
          backend: "acpx",
          runtimeSessionName: "agent:codex:acp:queued:runtime",
        },
        meta: {
          backend: "acpx",
          agent: "codex",
          runtimeSessionName: "agent:codex:acp:queued:runtime",
          mode: "persistent",
          state: "idle",
          lastActivityAt: Date.now(),
        },
        seatWait,
      });

      const result = await spawnAcpDirect(createSpawnRequest({ label: "seat-queued" }), createRequesterContext());

      expect(result).toMatchObject({
        status: "accepted",
        waiting: seatWait,
      });
      expect(closeRuntime).not.toHaveBeenCalled();
      expect(gatewayRequests().some((request) => request.method === "sessions.delete")).toBe(false);
    });
  });
});
