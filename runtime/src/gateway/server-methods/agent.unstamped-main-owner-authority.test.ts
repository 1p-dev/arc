import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateAgentLocalResourcePrincipalCache } from "../../agents/policy/local-resource-principal.js";
import { isTurnBatchRow } from "../../agents/session-input/service.js";
import { systemInputProvenance } from "../../agents/session-input/system-input-provenance.js";
import { type QueuedSessionInput, toInputSystemEntry } from "../../agents/session-input/types.js";
import { teammateOwnerTurnRefusal } from "../../agents/steering.js";
import { applyOwnerOnlyToolPolicy } from "../../agents/tool-policy.js";
import type { AnyAgentTool } from "../../agents/tools/common.js";
import { isUnrecordedOperatorDashboardSession, readTurnOrigin } from "../../agents/turn-origin.js";
import { clearConfigCache, clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { clearSessionStoreCacheForTest, updateSessionStore } from "../../config/sessions/store.js";
import { buildJobCancellationTurn, buildJobCompletionTurn } from "../../jobs/orchestrator/completion-turn.js";
import { saveJob } from "../../jobs/store/jobs.js";
import { mkJob } from "../../jobs/store/store-test-support.js";
import { setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { turnProvenanceStamp } from "../../sessions/message-origin.js";
import { loadSessionEntry } from "../session-utils.js";
import type { GatewayRequestContext } from "./types.js";

const agentCommandFromIngressMock = vi.hoisted(() =>
  vi.fn(async (_opts?: Record<string, unknown>) => ({ payloads: [], meta: { durationMs: 1 } })),
);

vi.mock("../../chat-catalog/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../chat-catalog/store.js")>()),
  recordExternalUserActivity: vi.fn(),
}));

vi.mock("../../commands/agent.js", () => ({
  agentCommand: vi.fn(async () => ({ payloads: [], meta: { durationMs: 1 } })),
  agentCommandFromIngress: agentCommandFromIngressMock,
}));

const { agentHandlers } = await import("./agent.js");

const PREV_STATE_DIR = process.env.PLAYER_ONE_STATE_DIR;
const PREV_CONFIG_PATH = process.env.PLAYER_ONE_CONFIG_PATH;

const OWNER_ONLY_SAMPLE_TOOLS: AnyAgentTool[] = ["cron", "nodes", "memory_accounts", "harness_pools"].map(
  (name) =>
    ({
      name,
      label: name,
      description: name,
      parameters: { type: "object", properties: {} },
      ownerOnly: true,
      execute: async () => ({ content: [], details: {} }),
    }) as unknown as AnyAgentTool,
);

function createContext(): GatewayRequestContext {
  return {
    broadcast: vi.fn(),
    broadcastToConnIds: vi.fn(),
    getSessionEventSubscriberConnIds: () => new Set(),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map(),
    chatAbortControllers: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatAbortedRuns: new Map(),
    addChatRun: vi.fn(),
    removeChatRun: vi.fn(),
    dedupe: new Map(),
    deps: {} as never,
    registerToolEventRecipient: vi.fn(),
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() },
  } as unknown as GatewayRequestContext;
}

function runtimeDispatchClient(internalOverrides?: Record<string, unknown>) {
  return {
    connect: {
      minProtocol: 3,
      maxProtocol: 3,
      role: "operator",
      scopes: ["operator.write"],
      client: { id: "gateway-client", mode: "backend", version: "1", platform: "linux" },
    },
    connId: "runtime-dispatch-conn",
    internal: {
      allowMessageOrigin: true,
      allowInternalSystemEntry: true,
      ...internalOverrides,
    },
  };
}

describe("agent RPC owner authority on unstamped operator main sessions", () => {
  let tmpDir = "";
  let cfgPath = "";

  function writeTestConfig(cfg: Record<string, unknown>) {
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
    clearConfigCache();
    clearRuntimeConfigSnapshot();
    setRuntimeConfigSnapshot(cfg as never);
    invalidateAgentLocalResourcePrincipalCache();
  }

  async function dispatchAgentTurn(params: {
    sessionKey: string;
    idempotencyKey: string;
    message?: string;
    client?: Record<string, unknown>;
    extraParams?: Record<string, unknown>;
  }): Promise<Record<string, unknown>> {
    const beforeCalls = agentCommandFromIngressMock.mock.calls.length;
    const respond = vi.fn();
    await agentHandlers.agent({
      params: {
        message: params.message ?? "status update",
        sessionKey: params.sessionKey,
        idempotencyKey: params.idempotencyKey,
        ...params.extraParams,
      },
      respond: respond as never,
      req: { type: "req", id: `req-${params.idempotencyKey}`, method: "agent" } as never,
      client: (params.client ?? runtimeDispatchClient()) as never,
      isWebchatConnect: () => false,
      context: createContext(),
    });
    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ status: "accepted" }),
      undefined,
      expect.objectContaining({ runId: params.idempotencyKey }),
    );
    await vi.waitFor(() => {
      expect(agentCommandFromIngressMock.mock.calls.length).toBeGreaterThan(beforeCalls);
    });
    return agentCommandFromIngressMock.mock.calls.at(-1)?.[0] ?? {};
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-unstamped-main-owner-"));
    process.env.PLAYER_ONE_STATE_DIR = tmpDir;
    setPlayerOneDbPathForTests(":memory:");
    setSessionsDbPathForTests(path.join(tmpDir, "sessions.db"));
    cfgPath = path.join(tmpDir, "1p.json");
    process.env.PLAYER_ONE_CONFIG_PATH = cfgPath;
    writeTestConfig({
      agents: { list: [{ id: "main", default: true }, { id: "ops" }] },
      session: { dmScope: "per-channel-peer" },
    });
    clearSessionStoreCacheForTest();
    agentCommandFromIngressMock.mockClear();
  });

  afterEach(() => {
    clearSessionStoreCacheForTest();
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    clearConfigCache();
    clearRuntimeConfigSnapshot();
    invalidateAgentLocalResourcePrincipalCache();
    if (PREV_STATE_DIR === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = PREV_STATE_DIR;
    }
    if (PREV_CONFIG_PATH === undefined) {
      delete process.env.PLAYER_ONE_CONFIG_PATH;
    } else {
      process.env.PLAYER_ONE_CONFIG_PATH = PREV_CONFIG_PATH;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it("grants session-level owner authority without minting a sticky stamp for runtime-vouched operator inter-session and job callbacks into unstamped main", async () => {
    const mainKey = "agent:ops:main";

    const interSessionOpts = await dispatchAgentTurn({
      sessionKey: mainKey,
      idempotencyKey: "idem-inter-session-operator",
      extraParams: {
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:main:main",
          origin: "operator",
        },
      },
    });
    expect(interSessionOpts.senderIsOwner).toBe(true);
    expect(interSessionOpts.ownerAuthoritySource).toBe("session-stamp");
    expect(
      applyOwnerOnlyToolPolicy(OWNER_ONLY_SAMPLE_TOOLS, interSessionOpts.senderIsOwner === true).map(
        (tool) => tool.name,
      ),
    ).toEqual(OWNER_ONLY_SAMPLE_TOOLS.map((tool) => tool.name));
    expect(loadSessionEntry(mainKey).entry?.ownerAuthority).toBeUndefined();

    const jobCompletionOpts = await dispatchAgentTurn({
      sessionKey: mainKey,
      idempotencyKey: "idem-job-completion-operator",
      extraParams: {
        inputProvenance: {
          kind: "internal_system",
          sourceTool: "job-completion",
          origin: "operator",
        },
        inputSystemEntry: {
          type: "job-completion",
          text: "Delegated job finished.",
          idempotencyKey: "sys-job-completion-1",
        },
      },
    });
    expect(jobCompletionOpts.senderIsOwner).toBe(true);
    expect(jobCompletionOpts.ownerAuthoritySource).toBe("session-stamp");
    expect(loadSessionEntry(mainKey).entry?.ownerAuthority).toBeUndefined();

    const jobNoticeOpts = await dispatchAgentTurn({
      sessionKey: mainKey,
      idempotencyKey: "idem-job-notice-operator",
      extraParams: {
        inputProvenance: {
          kind: "internal_system",
          sourceTool: "job-notice",
          origin: "operator",
        },
      },
    });
    expect(jobNoticeOpts.senderIsOwner).toBe(true);
    expect(jobNoticeOpts.ownerAuthoritySource).toBe("session-stamp");
    expect(loadSessionEntry(mainKey).entry?.ownerAuthority).toBeUndefined();
  });

  it("denies outside origins, non-main keys, withheld callbacks, and plain write-scoped callers", async () => {
    const outsideOriginOpts = await dispatchAgentTurn({
      sessionKey: "agent:ops:main",
      idempotencyKey: "idem-outside-origin",
      extraParams: {
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:main:main",
          origin: "hook",
        },
      },
    });
    expect(outsideOriginOpts.senderIsOwner).toBe(false);
    expect(outsideOriginOpts.ownerAuthoritySource).toBe("none");

    const trustedOriginOpts = await dispatchAgentTurn({
      sessionKey: "agent:ops:main",
      idempotencyKey: "idem-trusted-origin",
      extraParams: {
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:main:main",
          origin: "trusted",
        },
      },
    });
    expect(trustedOriginOpts.senderIsOwner).toBe(false);
    expect(trustedOriginOpts.ownerAuthoritySource).toBe("none");

    const missingOriginOpts = await dispatchAgentTurn({
      sessionKey: "agent:ops:main",
      idempotencyKey: "idem-missing-origin",
      extraParams: {
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:main:main",
        },
      },
    });
    expect(missingOriginOpts.senderIsOwner).toBe(false);
    expect(missingOriginOpts.ownerAuthoritySource).toBe("none");

    const nonMainOpts = await dispatchAgentTurn({
      sessionKey: "agent:ops:dashboard:chat-1",
      idempotencyKey: "idem-non-main-dashboard",
      extraParams: {
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:main:main",
          origin: "operator",
        },
      },
    });
    expect(nonMainOpts.senderIsOwner).toBe(false);
    expect(nonMainOpts.ownerAuthoritySource).toBe("none");

    const withheldOpts = await dispatchAgentTurn({
      sessionKey: "agent:ops:main",
      idempotencyKey: "idem-withheld-callback",
      extraParams: {
        inputProvenance: {
          kind: "internal_system",
          sourceTool: "job-completion",
          origin: "operator",
        },
        inputSystemEntry: {
          type: "job-completion",
          text: "Completed from withheld turn.",
          idempotencyKey: "sys-withheld-1",
          data: { ownerAuthorityWithheld: true },
        },
      },
    });
    expect(withheldOpts.senderIsOwner).toBe(false);
    expect(withheldOpts.ownerAuthoritySource).toBe("none");

    const nonJobEntryOpts = await dispatchAgentTurn({
      sessionKey: "agent:ops:main",
      idempotencyKey: "idem-non-job-entry",
      extraParams: {
        inputProvenance: {
          kind: "internal_system",
          sourceTool: "acp-progress",
          origin: "operator",
        },
        inputSystemEntry: {
          type: "acp-progress",
          text: "Harness update.",
          idempotencyKey: "sys-acp-1",
        },
      },
    });
    expect(nonJobEntryOpts.senderIsOwner).toBe(false);
    expect(nonJobEntryOpts.ownerAuthoritySource).toBe("none");

    const plainWriteOpts = await dispatchAgentTurn({
      sessionKey: "agent:ops:main",
      idempotencyKey: "idem-plain-write",
      client: {
        connect: {
          minProtocol: 3,
          maxProtocol: 3,
          role: "operator",
          scopes: ["operator.write"],
          client: { id: "gateway-client", mode: "backend", version: "1", platform: "linux" },
        },
        connId: "plain-write-conn",
      },
    });
    expect(plainWriteOpts.senderIsOwner).toBe(false);
    expect(plainWriteOpts.ownerAuthoritySource).toBe("none");
  });

  it("fails closed for dmScope=main, jailed agents, non-owner apps, and outside-origin or external-starter main rows", async () => {
    const mainKey = "agent:ops:main";

    writeTestConfig({
      agents: { list: [{ id: "main", default: true }, { id: "ops" }] },
      session: { dmScope: "main" },
    });
    const sharedMainOpts = await dispatchAgentTurn({
      sessionKey: mainKey,
      idempotencyKey: "idem-shared-main",
      extraParams: {
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:main:main",
          origin: "operator",
        },
      },
    });
    expect(sharedMainOpts.senderIsOwner).toBe(false);
    expect(sharedMainOpts.ownerAuthoritySource).toBe("none");

    writeTestConfig({
      agents: {
        list: [
          { id: "main", default: true },
          { id: "ops", sandbox: { mode: "all" } },
        ],
      },
      session: { dmScope: "per-channel-peer" },
    });
    const jailedOpts = await dispatchAgentTurn({
      sessionKey: mainKey,
      idempotencyKey: "idem-jailed-main",
      extraParams: {
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:main:main",
          origin: "operator",
        },
      },
    });
    expect(jailedOpts.senderIsOwner).toBe(false);
    expect(jailedOpts.ownerAuthoritySource).toBe("none");

    writeTestConfig({
      agents: { list: [{ id: "main", default: true }, { id: "ops" }] },
      session: { dmScope: "per-channel-peer" },
    });

    const nonOwnerAppOpts = await dispatchAgentTurn({
      sessionKey: mainKey,
      idempotencyKey: "idem-non-owner-app-main",
      client: runtimeDispatchClient({
        app: { source: "workspace", name: "third-party-app", mintedByOwner: false },
      }),
      extraParams: {
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:main:main",
          origin: "operator",
        },
      },
    });
    expect(nonOwnerAppOpts.senderIsOwner).toBe(false);
    expect(nonOwnerAppOpts.ownerAuthoritySource).toBe("none");

    const loaded = loadSessionEntry(mainKey);
    await updateSessionStore(loaded.storePath, "test:seed-api-main", (store) => {
      store[mainKey] = {
        sessionId: "sid-api-main",
        updatedAt: Date.now(),
        messageOrigin: "api",
      };
    });
    const apiMainOpts = await dispatchAgentTurn({
      sessionKey: mainKey,
      idempotencyKey: "idem-api-origin-main",
      extraParams: {
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:main:main",
          origin: "operator",
        },
      },
    });
    expect(apiMainOpts.senderIsOwner).toBe(false);
    expect(apiMainOpts.ownerAuthoritySource).toBe("none");

    await updateSessionStore(loaded.storePath, "test:seed-started-by-main", (store) => {
      store[mainKey] = {
        sessionId: "sid-started-by-main",
        updatedAt: Date.now(),
        startedBy: "mcp:k1",
      };
    });
    const startedByOpts = await dispatchAgentTurn({
      sessionKey: mainKey,
      idempotencyKey: "idem-started-by-main",
      extraParams: {
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:main:main",
          origin: "operator",
        },
      },
    });
    expect(startedByOpts.senderIsOwner).toBe(false);
    expect(startedByOpts.ownerAuthoritySource).toBe("none");
  });

  it("denies non-owner devices, withheld-authority inter_session hops, and outside scheduledJobMakers", async () => {
    const mainKey = "agent:ops:main";

    // 1. Non-owner paired device never inherits session owner authority (stamped or unstamped).
    const nonOwnerDeviceClient = {
      connect: {
        minProtocol: 3,
        maxProtocol: 3,
        role: "operator",
        scopes: ["operator.read", "operator.write"],
        device: { id: "dev-write-only" },
        client: { id: "player-one-control-ui", mode: "ui", version: "1", platform: "web" },
      },
      connId: "non-owner-device-conn",
    };
    const nonOwnerUnstampedOpts = await dispatchAgentTurn({
      sessionKey: mainKey,
      idempotencyKey: "idem-non-owner-unstamped",
      client: nonOwnerDeviceClient,
    });
    expect(nonOwnerUnstampedOpts.senderIsOwner).toBe(false);
    expect(nonOwnerUnstampedOpts.ownerAuthoritySource).toBe("none");

    const loaded = loadSessionEntry(mainKey);
    await updateSessionStore(loaded.storePath, "test:seed-owner-stamped-main", (store) => {
      store[mainKey] = {
        sessionId: "sid-owner-stamped",
        updatedAt: Date.now(),
        ownerAuthority: true,
      };
    });
    const nonOwnerStampedOpts = await dispatchAgentTurn({
      sessionKey: mainKey,
      idempotencyKey: "idem-non-owner-stamped",
      client: nonOwnerDeviceClient,
    });
    expect(nonOwnerStampedOpts.senderIsOwner).toBe(false);
    expect(nonOwnerStampedOpts.ownerAuthoritySource).toBe("none");

    // 2. ownerAuthorityWithheld propagates through turnProvenanceStamp across inter_session
    // (blocking owner authority on both stamped and unstamped main while keeping inside origin,
    // refusing owner-turn steering, and excluding turn batching).
    const withheldStamp = turnProvenanceStamp({
      origin: "operator",
      passedOn: true,
      ownerAuthorityWithheld: true,
    });
    expect(withheldStamp).toEqual({ origin: "operator", ownerAuthorityWithheld: true });
    const withheldProvenance = {
      kind: "inter_session" as const,
      sourceSessionKey: "agent:main:main",
      sourceTool: "teammate",
      ...withheldStamp,
    };
    expect(teammateOwnerTurnRefusal(withheldProvenance)).toBe(true);
    const batchCandidate: QueuedSessionInput = {
      deliveryId: "del-withheld-1",
      sessionKey: mainKey,
      idempotencyKey: "idem-withheld-batch",
      inputKind: "user",
      payload: {
        version: 1,
        steerMode: "interrupt",
        input: { kind: "user", text: "status", inputProvenance: withheldProvenance },
      },
      attempts: 0,
      availableAt: 0,
      createdAt: 0,
      updatedAt: 0,
    };
    expect(isTurnBatchRow(batchCandidate)).toBe(false);
    expect(
      isTurnBatchRow({
        ...batchCandidate,
        payload: {
          version: 1,
          steerMode: "interrupt",
          input: {
            kind: "user",
            text: "status",
            inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:main", origin: "operator" },
          },
        },
      }),
    ).toBe(true);

    const withheldOnStampedOpts = await dispatchAgentTurn({
      sessionKey: mainKey,
      idempotencyKey: "idem-withheld-on-stamped",
      extraParams: { inputProvenance: withheldProvenance },
    });
    expect(withheldOnStampedOpts.senderIsOwner).toBe(false);
    expect(withheldOnStampedOpts.ownerAuthoritySource).toBe("none");

    const unstampedMainKey = "agent:main:main";
    const withheldOnUnstampedOpts = await dispatchAgentTurn({
      sessionKey: unstampedMainKey,
      idempotencyKey: "idem-withheld-on-unstamped",
      extraParams: { inputProvenance: withheldProvenance },
    });
    expect(withheldOnUnstampedOpts.senderIsOwner).toBe(false);
    expect(withheldOnUnstampedOpts.ownerAuthoritySource).toBe("none");

    const receivedTurn = readTurnOrigin({
      sessionKey: unstampedMainKey,
      inputProvenance: withheldProvenance,
    });
    expect(receivedTurn.origin).toBe("operator");
    expect(receivedTurn.ownerAuthorityWithheld).toBe(true);

    // 3. Outside scheduledJobMakers narrows inter_session and job-notice callbacks.
    const hookMakerKey = "agent:main:hook-maker";
    const hookMakerLoaded = loadSessionEntry(hookMakerKey);
    await updateSessionStore(hookMakerLoaded.storePath, "test:seed-hook-maker", (store) => {
      store[hookMakerKey] = {
        sessionId: "sid-hook-maker",
        updatedAt: Date.now(),
        messageOrigin: "hook",
      };
    });
    const hookMakerOpts = await dispatchAgentTurn({
      sessionKey: unstampedMainKey,
      idempotencyKey: "idem-hook-maker-inter-session",
      extraParams: {
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:ops:main",
          origin: "operator",
          scheduledJobs: ["job-hook"],
          scheduledJobMakers: { "job-hook": { makerSessionKey: hookMakerKey } },
        },
      },
    });
    expect(hookMakerOpts.senderIsOwner).toBe(false);
    expect(hookMakerOpts.ownerAuthoritySource).toBe("none");

    const groupMakerOpts = await dispatchAgentTurn({
      sessionKey: unstampedMainKey,
      idempotencyKey: "idem-group-maker-job-notice",
      extraParams: {
        inputProvenance: {
          kind: "internal_system",
          sourceTool: "job-notice",
          origin: "operator",
          scheduledJobs: ["job-group"],
          scheduledJobMakers: { "job-group": { makerSessionKey: "agent:main:telegram:group:777" } },
        },
      },
    });
    expect(groupMakerOpts.senderIsOwner).toBe(false);
    expect(groupMakerOpts.ownerAuthoritySource).toBe("none");

    const operatorMakerOpts = await dispatchAgentTurn({
      sessionKey: unstampedMainKey,
      idempotencyKey: "idem-operator-maker-inter-session",
      extraParams: {
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:ops:main",
          origin: "operator",
          scheduledJobs: ["job-op"],
          scheduledJobMakers: { "job-op": { makerSessionKey: "agent:ops:main" } },
        },
      },
    });
    expect(operatorMakerOpts.senderIsOwner).toBe(true);
    expect(operatorMakerOpts.ownerAuthoritySource).toBe("session-stamp");
  });

  it("aligns unrecorded operator dashboard checks with a custom session.mainKey and refuses dmScope=main or reserved mainKey", () => {
    writeTestConfig({
      agents: { list: [{ id: "main", default: true }, { id: "ops" }] },
      session: { dmScope: "per-channel-peer", mainKey: "primary" },
    });
    expect(isUnrecordedOperatorDashboardSession("agent:ops:primary")).toBe(true);

    writeTestConfig({
      agents: { list: [{ id: "main", default: true }, { id: "ops" }] },
      session: { dmScope: "main", mainKey: "primary" },
    });
    expect(isUnrecordedOperatorDashboardSession("agent:ops:primary")).toBe(false);

    writeTestConfig({
      agents: { list: [{ id: "main", default: true }, { id: "ops" }] },
      session: { dmScope: "per-channel-peer", mainKey: "hook:ingress" },
    });
    expect(isUnrecordedOperatorDashboardSession("agent:ops:hook:ingress")).toBe(false);

    writeTestConfig({
      agents: { list: [{ id: "main", default: true }, { id: "ops" }] },
      session: { dmScope: "per-channel-peer", mainKey: "telegram:direct:99999" },
    });
    expect(isUnrecordedOperatorDashboardSession("agent:ops:telegram:direct:99999")).toBe(false);
  });

  it("withholds owner authority on completion and cancellation callbacks for withheld jobs", async () => {
    const unstampedMain = "agent:ops:main";
    const stampedMain = "agent:main:main";
    const stampedLoaded = loadSessionEntry(stampedMain);
    await updateSessionStore(stampedLoaded.storePath, "test:seed-stamped-main-job-cb", (store) => {
      store[stampedMain] = {
        sessionId: "sid-stamped-job-cb",
        updatedAt: Date.now(),
        ownerAuthority: true,
      };
    });

    setOrchestrationDbPathForTests(path.join(tmpDir, "orchestration.db"));
    try {
      const withheldUnstamped = mkJob("job-withheld-unstamped", {
        origin: "operator",
        ownerAuthorityWithheld: true,
        createdBySession: unstampedMain,
        operatorSession: unstampedMain,
      });
      await saveJob(withheldUnstamped);

      // Even a snapshot without the in-memory field reads the persisted withholding bit from the open store.
      const completionFromSnapshot = buildJobCompletionTurn(
        mkJob("job-withheld-unstamped", {
          origin: "operator",
          createdBySession: unstampedMain,
          operatorSession: unstampedMain,
        }),
        "done",
      );
      expect(completionFromSnapshot?.input.origin).toBe("operator");
      expect(completionFromSnapshot?.input.ownerAuthorityWithheld).toBe(true);
      expect(completionFromSnapshot?.input.data.ownerAuthorityWithheld).toBe(true);
      const completionOpts = await dispatchAgentTurn({
        sessionKey: unstampedMain,
        idempotencyKey: "idem-job-withheld-completion",
        extraParams: {
          ...systemInputProvenance(completionFromSnapshot!.input),
          inputSystemEntry: toInputSystemEntry(completionFromSnapshot!.input, completionFromSnapshot!.idempotencyKey),
        },
      });
      expect(completionOpts.senderIsOwner).toBe(false);
      expect(completionOpts.ownerAuthoritySource).toBe("none");

      const withheldStamped = mkJob("job-withheld-stamped", {
        origin: "operator",
        ownerAuthorityWithheld: true,
        createdBySession: stampedMain,
        operatorSession: stampedMain,
      });
      await saveJob(withheldStamped);
      const cancelDelivery = buildJobCancellationTurn(withheldStamped, "stopped");
      expect(cancelDelivery?.input.origin).toBe("operator");
      expect(cancelDelivery?.input.ownerAuthorityWithheld).toBe(true);
      expect(cancelDelivery?.input.data.ownerAuthorityWithheld).toBe(true);
      const cancelOpts = await dispatchAgentTurn({
        sessionKey: stampedMain,
        idempotencyKey: "idem-job-withheld-cancel",
        extraParams: {
          ...systemInputProvenance(cancelDelivery!.input),
          inputSystemEntry: toInputSystemEntry(cancelDelivery!.input, cancelDelivery!.idempotencyKey),
        },
      });
      expect(cancelOpts.senderIsOwner).toBe(false);
      expect(cancelOpts.ownerAuthoritySource).toBe("none");

      // Control: an operator job without withholding still grants session-level owner authority on unstamped main.
      const plainJob = mkJob("job-plain-op", {
        origin: "operator",
        createdBySession: unstampedMain,
        operatorSession: unstampedMain,
      });
      await saveJob(plainJob);
      const plainCompletion = buildJobCompletionTurn(plainJob, "done");
      expect(plainCompletion?.input.origin).toBe("operator");
      expect(plainCompletion?.input.ownerAuthorityWithheld).toBeUndefined();
      const plainOpts = await dispatchAgentTurn({
        sessionKey: unstampedMain,
        idempotencyKey: "idem-job-plain-completion",
        extraParams: {
          ...systemInputProvenance(plainCompletion!.input),
          inputSystemEntry: toInputSystemEntry(plainCompletion!.input, plainCompletion!.idempotencyKey),
        },
      });
      expect(plainOpts.senderIsOwner).toBe(true);
      expect(plainOpts.ownerAuthoritySource).toBe("session-stamp");
    } finally {
      closeOrchestrationDb();
      setOrchestrationDbPathForTests(null);
    }
  });
});
