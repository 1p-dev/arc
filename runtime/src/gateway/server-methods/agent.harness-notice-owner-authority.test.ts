/**
 * End-to-end checks for harness-notice owner-authority withholding on the agent method (the real durable session-input
 * queue and the `agent` RPC), timer/cron authority propagation, mid-turn steering, next-turn owner restoration, and
 * harness-chat failure persistence.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tellOfHeldHarnessTurn } from "../../acp/harness-held-notice.js";
import { resumeHeldMessage } from "../../acp/runtime/resume-held.js";
import { startAcpSpawnParentStreamRelay } from "../../agents/acp-spawn-parent-stream.js";
import { harnessTargetRefusal } from "../../agents/harness-permissions/index.js";
import { helperInheritsOwnerAuthority } from "../../agents/helper-owner-authority.js";
import { __testing as activeRunsTesting, setActiveEmbeddedRun } from "../../agents/pi-embedded-runner/runs.js";
import { createSessionInputDeliveryService } from "../../agents/session-input/service.js";
import { createSessionInputQueueStore } from "../../agents/session-input/store.js";
import { systemInputProvenance } from "../../agents/session-input/system-input-provenance.js";
import type { SessionOwnerAuthoritySource } from "../../agents/session-owner-authority.js";
import { __testingPendingSteers } from "../../agents/steering-pending.js";
import { steerIntoActiveRun } from "../../agents/steering.js";
import { applyOwnerOnlyToolPolicy } from "../../agents/tool-policy.js";
import { createAppsTool } from "../../agents/tools/apps-tool.js";
import { type AnyAgentTool, ToolAuthorizationError } from "../../agents/tools/common.js";
import { createCronTool } from "../../agents/tools/cron-tool.js";
import { createLockTool } from "../../agents/tools/lock-tool.js";
import { createOperatorAnswerTool } from "../../agents/tools/operator/answer.js";
import { createPhoneLineTool } from "../../agents/tools/phone-line-tool.js";
import { checkOutsideTurnToolCall } from "../../agents/tools/policy/outside-turn-gate.js";
import { createTimerTool } from "../../agents/tools/timer-tool.js";
import { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest } from "../../agents/turn-origin.js";
import type { AppsService } from "../../apps/service.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { createCronServiceState } from "../../cron/service/state.js";
import { executeJobCore } from "../../cron/service/timer.js";
import type { CronJob } from "../../cron/types.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { setLockServiceDepsForTests } from "../../locks/service-state.js";
import { stopLockService } from "../../locks/sweeper.js";
import {
  AUDIO_TRANSCRIPT_INLINE_MAX_BYTES,
  prepareWorkspaceAttachmentInput,
  type WorkspaceAttachmentReference,
} from "../../media-understanding/workspace-attachment-preprocessor.js";
import { setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { type MessageOrigin, turnIsInside } from "../../sessions/message-origin.js";
import type { InputSystemEntry } from "../../sessions/system-entry.js";
import {
  clearGatewayComposerQueueService,
  setGatewayComposerQueueService,
  type GatewayComposerQueueService,
} from "../composer-queue-runtime.js";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "../method-scopes.js";
import { checkOpenWaitsAtRunEnd } from "../open-wait-check.js";
import { sweepStaleJournalWaits } from "../stale-wait-sweep.js";
import { wakeSessionEndWaiters } from "../wait-wakes.js";
import { agentHandlers } from "./agent.js";
import { chatQueueHandlers } from "./chat-queue.js";
import { cronHandlers } from "./cron.js";
import type { GatewayRequestContext } from "./types.js";

const LEAD = "agent:main:main";
const HARNESS = "agent:claude:acp:22222222-2222-4222-8222-222222222222";

const mocks = vi.hoisted(() => ({
  loadSessionEntry: vi.fn(),
  loadGatewaySessionRow: vi.fn(),
  updateSessionStoreKeys: vi.fn(),
  agentCommand: vi.fn(),
  recordExternalUserActivity: vi.fn(),
  registerAgentRunContext: vi.fn(),
  emitAgentEvent: vi.fn(),
  onAgentEvent: vi.fn(),
  sessionOrigins: new Map<string, MessageOrigin>(),
}));

vi.mock("../../chat-catalog/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../chat-catalog/store.js")>()),
  getChat: () => null,
  recordExternalUserActivity: mocks.recordExternalUserActivity,
}));

vi.mock("../session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-utils.js")>()),
  loadSessionEntry: (...args: unknown[]) => mocks.loadSessionEntry(...args),
  loadGatewaySessionRow: (...args: unknown[]) => mocks.loadGatewaySessionRow(...args),
}));

vi.mock("../session-utils.lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-utils.lookup.js")>()),
  loadSessionEntry: (sessionKey: string) => ({ cfg: {}, canonicalKey: sessionKey.trim().toLowerCase() }),
}));

vi.mock("../../sessions/arc-team-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/arc-team-store.js")>()),
  readArcTeamEntryFromStore: () => ({ label: "main" }),
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({ agents: { list: [{ id: "main", default: true }] } }),
}));

vi.mock("../../config/sessions.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/sessions.js")>();
  return {
    ...actual,
    updateSessionStoreKeys: (...args: unknown[]) => mocks.updateSessionStoreKeys(...args),
  };
});

vi.mock("../../commands/agent.js", () => ({
  agentCommand: (...args: unknown[]) => mocks.agentCommand(...args),
  agentCommandFromIngress: (...args: unknown[]) => mocks.agentCommand(...args),
}));

vi.mock("../../infra/agent-events.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../infra/agent-events.js")>();
  return {
    ...actual,
    registerAgentRunContext: (...args: unknown[]) => mocks.registerAgentRunContext(...args),
    emitAgentEvent: (...args: Parameters<typeof actual.emitAgentEvent>) => {
      mocks.emitAgentEvent(...args);
      return actual.emitAgentEvent(...args);
    },
    onAgentEvent: (...args: Parameters<typeof actual.onAgentEvent>) => {
      mocks.onAgentEvent(...args);
      return actual.onAgentEvent(...args);
    },
  };
});

vi.mock("../../sessions/chat-attachment-manifest.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/chat-attachment-manifest.js")>()),
  ensureAppendableSession: async () => ({
    agentId: "main",
    sessionId: "lead-session-id",
    filePath: "/tmp/nonexistent-transcript-small-pr.jsonl",
    created: false,
    playerOneSessionVersion: 4,
  }),
  requireChatAttachmentRefsAccess: async () => undefined,
}));

vi.mock("../../sessions/session-origin.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../sessions/session-origin.js")>();
  const readOrigin = (sessionKey: string | undefined) =>
    sessionKey ? mocks.sessionOrigins.get(sessionKey) : undefined;
  return {
    ...actual,
    readSessionOrigin: readOrigin,
    noticeOriginForSession: readOrigin,
    readSessionNoticeOrigin: readOrigin,
    readSessionLastTurnOrigin: () => undefined,
    readSessionLastTurnRecorded: () => false,
    readSessionScheduledJobs: () => ({}),
    readSessionLastTurnScheduledJobs: () => ({}),
    readSessionCreatorOrigin: readOrigin,
    readSessionStartedBy: () => undefined,
    readSessionAgentCreated: (sessionKey: string) => sessionKey.includes(":subagent:") || sessionKey.includes(":acp:"),
  };
});

vi.mock("../../sessions/turn-start-transcript.js", () => ({
  readSessionTurnStartIsLatest: () => true,
  readSessionTurnStartCheck: () => ({ status: "matched" as const }),
}));

vi.mock("../../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => ({}),
}));

vi.mock("../../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: () => null,
}));

vi.mock("../../sessions/root-session-key.js", () => ({
  resolveRootSessionKey: (sessionKey: string) => sessionKey,
}));

vi.mock("../../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/policy/local-resource-principal.js")>()),
  resolveAgentLocalResourcePrincipal: () => "local",
}));

vi.mock("../../agents/session-agent-authority.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/session-agent-authority.js")>()),
  isAuthorizedSessionAgent: () => true,
}));

vi.mock("../../sessions/send-policy.js", () => ({
  resolveSendPolicy: () => "allow",
}));

vi.mock("../../utils/delivery-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/delivery-context.js")>()),
  normalizeSessionDeliveryFields: () => ({}),
}));

type AgentCallOpts = {
  senderIsOwner?: boolean;
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
  inputSystemEntry?: InputSystemEntry;
  inputProvenance?: { kind?: string; sourceTool?: string; origin?: MessageOrigin };
};

const makeContext = (): GatewayRequestContext =>
  ({
    dedupe: new Map(),
    chatAbortControllers: new Map(),
    addChatRun: vi.fn(),
    logGateway: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    broadcastToConnIds: vi.fn(),
    getSessionEventSubscriberConnIds: () => new Set(),
  }) as unknown as GatewayRequestContext;

function mockOwnerOnlyTool(name: string): AnyAgentTool {
  return {
    name,
    label: name,
    description: name,
    parameters: { type: "object", properties: {} },
    ownerOnly: true,
    execute: async () => ({ content: [], details: {} }),
  } as unknown as AnyAgentTool;
}

describe("agent method harness-notice owner-authority withholding", () => {
  let scratchDir = "";
  let leadEntry: SessionEntry;
  let capturedAgentCalls: AgentCallOpts[] = [];
  const dbsToClose: Array<{ close(): void }> = [];

  beforeEach(() => {
    scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "notice-owner-auth-"));
    setPlayerOneDbPathForTests(path.join(scratchDir, "1p.db"));
    setLockServiceDepsForTests({
      deliver: async () => ({ deliveryId: "d-lock", status: "queued" }),
    });
    resetRunTurnOriginsForTest();
    mocks.sessionOrigins.clear();
    mocks.sessionOrigins.set(LEAD, "operator");
    mocks.sessionOrigins.set(HARNESS, "operator");
    capturedAgentCalls = [];

    leadEntry = {
      sessionId: "lead-session-id",
      updatedAt: Date.now(),
      ownerAuthority: true,
    };

    mocks.loadSessionEntry.mockImplementation((sessionKey: string) => ({
      cfg: { agents: { list: [{ id: "main", default: true }] } } as PlayerOneConfig,
      storePath: path.join(scratchDir, "sessions.json"),
      entry: sessionKey === LEAD ? leadEntry : undefined,
      canonicalKey: sessionKey,
    }));
    mocks.loadGatewaySessionRow.mockImplementation((sessionKey: string) =>
      sessionKey === LEAD ? { entry: leadEntry } : { entry: undefined },
    );
    mocks.updateSessionStoreKeys.mockImplementation(
      async (params: { mutate: (store: Record<string, SessionEntry>) => Promise<void> | void }) => {
        const store: Record<string, SessionEntry> = { [LEAD]: { ...leadEntry } };
        await params.mutate(store);
        if (store[LEAD]) {
          leadEntry = store[LEAD];
        }
      },
    );
    mocks.agentCommand.mockImplementation(async (opts: AgentCallOpts) => {
      capturedAgentCalls.push(opts);
      return { payloads: [] };
    });
  });

  afterEach(() => {
    stopLockService();
    setLockServiceDepsForTests(null);
    setPlayerOneDbPathForTests(null);
    resetRunTurnOriginsForTest();
    for (const db of dbsToClose.splice(0)) {
      db.close();
    }
    fs.rmSync(scratchDir, { recursive: true, force: true });
  });

  /** Delivers a system entry through the real durable SQLite queue into the real `agent` RPC handler. */
  async function deliverSystemViaRealQueue(params: {
    sessionKey: string;
    idempotencyKey: string;
    input: {
      kind: "system";
      type: "acp-progress" | "session-end" | "timer-callback" | "wait-ended" | "open-wait";
      text: string;
      origin?: MessageOrigin;
      data?: Record<string, unknown>;
    };
  }): Promise<AgentCallOpts> {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    dbsToClose.push(db);
    const store = createSessionInputQueueStore(db);
    const ctx = makeContext();
    const startIdx = capturedAgentCalls.length;

    let runError: unknown;
    const service = createSessionInputDeliveryService({
      store,
      logger: { warn: vi.fn(), info: vi.fn() },
      hasPersisted: () => false,
      trySteer: () => false,
      appendFailureNotice: vi.fn(async () => {}),
      pollMs: 15,
      runTurn: async (item) => {
        if (item.payload.input.kind !== "system") {
          throw new Error("expected system input");
        }
        const sysInput = item.payload.input;
        const inputSystemEntry: InputSystemEntry = {
          type: sysInput.type,
          text: sysInput.text,
          ...(sysInput.data ? { data: sysInput.data } : {}),
          idempotencyKey: item.idempotencyKey,
        };
        const { inputProvenance } = systemInputProvenance(sysInput);
        await new Promise<void>((resolve, reject) => {
          void agentHandlers.agent({
            params: {
              message: sysInput.text,
              sessionKey: item.sessionKey,
              idempotencyKey: item.idempotencyKey,
              inputSystemEntry,
              ...(inputProvenance ? { inputProvenance } : {}),
            },
            respond: (ok, payload, error) => {
              if (!ok) {
                const err = new Error(error?.message ?? "agent RPC rejected");
                runError = err;
                reject(err);
                return;
              }
              if ((payload as { status?: string } | undefined)?.status === "accepted") {
                return;
              }
              resolve();
            },
            context: ctx,
            client: {
              connect: { scopes: ["operator.write"], client: { id: "gateway-client", mode: "backend" } },
              internal: { allowRemoteAuthorAttribution: true, allowInternalSystemEntry: true },
            } as never,
            req: { type: "req", id: item.idempotencyKey, method: "agent" },
            isWebchatConnect: () => false,
          });
        });
      },
    });

    service.start();
    try {
      service.deliver({
        sessionKey: params.sessionKey,
        idempotencyKey: params.idempotencyKey,
        input: params.input,
      });
      await vi.waitFor(() => {
        if (runError) {
          throw runError;
        }
        expect(capturedAgentCalls.length).toBeGreaterThan(startIdx);
      });
    } finally {
      service.stop();
    }

    const call = capturedAgentCalls[startIdx];
    if (!call) {
      throw new Error("agentCommand was not called");
    }
    return call;
  }

  it("withholds owner authority through the real queue and agent RPC while keeping inside tools and restoring owner rights on the next ordinary turn", async () => {
    const noticeCall = await deliverSystemViaRealQueue({
      sessionKey: LEAD,
      idempotencyKey: "notice-r1-1",
      input: {
        kind: "system",
        type: "acp-progress",
        origin: "operator",
        text: `coder-1 run failed. Check its chat (${HARNESS}) for the error.`,
        data: { event: "error", childSessionKey: HARNESS },
      },
    });

    // 1. Shared resolver withheld owner authority for this turn, leaving the session's own stamp intact.
    expect(noticeCall.senderIsOwner).toBe(false);
    expect(noticeCall.ownerAuthoritySource).toBe("none");
    expect(leadEntry.ownerAuthority).toBe(true);

    const turn = readTurnOrigin({
      sessionKey: LEAD,
      inputProvenance: noticeCall.inputProvenance as never,
      inputSystemEntry: noticeCall.inputSystemEntry,
    });
    expect(turn.origin).toBe("operator");
    expect(turn.passedOn).toBe(true);
    expect(turn.ownerAuthorityWithheld).toBe(true);
    expect(turnIsInside(turn)).toBe(true);

    const runId = "run-r1-notice";
    const release = holdRunTurnOrigin(runId, turn, LEAD, undefined, { senderIsOwner: noticeCall.senderIsOwner });
    try {
      // Owner-only tools stripped.
      const ownerTools = ["cron", "gateway", "nodes", "harness_setup", "trash"].map(mockOwnerOnlyTool);
      expect(applyOwnerOnlyToolPolicy(ownerTools, noticeCall.senderIsOwner === true)).toEqual([]);

      // operator_answer refused.
      const opAnswer = createOperatorAnswerTool(LEAD, { senderIsOwner: noticeCall.senderIsOwner });
      const opAnswerRes = await opAnswer.execute("call-1", { requestId: "req-1", answer: "yes" });
      expect(JSON.stringify(opAnswerRes)).toContain("owner_only");

      // lock break refused, while claim and release succeed.
      const lockTool = createLockTool({
        sessionKey: LEAD,
        sandboxed: false,
        senderIsOwner: noticeCall.senderIsOwner,
      });
      const claimRes = await lockTool.execute("call-claim", {
        action: "claim",
        resource: "pc-tests-1p",
        reason: "verify notice turn lock",
        ttl_minutes: 5,
      });
      expect((claimRes.details as { status?: string }).status).toBe("held");
      const breakRes = await lockTool.execute("call-break", {
        action: "break",
        resource: "pc-tests-1p",
        reason: "should refuse",
      });
      expect(JSON.stringify(breakRes)).toContain("operator_only");
      const releaseRes = await lockTool.execute("call-release", {
        action: "release",
        resource: "pc-tests-1p",
      });
      expect((releaseRes.details as { status?: string }).status).toBe("released");

      // phone_line owner-only action refused.
      const phoneLine = createPhoneLineTool({
        agentId: "main",
        sessionKey: LEAD,
        senderIsOwner: noticeCall.senderIsOwner,
      });
      await expect(phoneLine.execute("call-phone", { action: "register", provider: "vapi" })).rejects.toThrow(
        ToolAuthorizationError,
      );

      // Site-wide app page change asks for the operator's approval card (does not take ownerDirect).
      const cardAsks: string[] = [];
      const createPageSpy = vi.fn();
      const appsTool = createAppsTool(
        {
          sessionKey: LEAD,
          agentId: "main",
          sandboxed: false,
          runId,
          senderIsOwner: noticeCall.senderIsOwner,
          ownerAuthoritySource: noticeCall.ownerAuthoritySource,
          operatorDeviceTurn: { sessionKey: LEAD, runId, origin: turn },
        },
        {
          service: () => ({ createPage: createPageSpy }) as unknown as AppsService,
          projectOf: () => "proj-1",
          profileOf: () => "main",
          agentName: () => "Main",
          takeOnCard: {
            askOperator: async (ask) => {
              cardAsks.push(ask.line);
              return false;
            },
          },
        },
      );
      const pageRes = await appsTool.execute("call-apps", {
        action: "page_create",
        title: "Ops",
        items: [{ what: { kind: "arc", page: "dashboard" }, scope: "site" }],
      });
      expect(cardAsks).toHaveLength(1);
      expect(createPageSpy).not.toHaveBeenCalled();
      expect(JSON.stringify(pageRes)).toContain("approval_denied");

      // Helper started from this turn inherits NO owner stamp.
      expect(
        helperInheritsOwnerAuthority({
          senderIsOwner: noticeCall.senderIsOwner,
          ownerAuthoritySource: noticeCall.ownerAuthoritySource,
          origin: turn,
        }),
      ).toBe(false);

      // Ordinary inside tools keep working: teammate to coder, journal, oc_subagents, exec.
      const refusal = await harnessTargetRefusal(
        {
          cfg: {},
          targetSessionKey: HARNESS,
          sender: { sessionKey: LEAD, sandboxed: false, origin: turn },
        },
        {
          readTarget: () => ({ origin: "operator" }),
          agentUse: { readFacts: async () => ({ kind: "untouched" }) },
        },
      );
      expect(refusal).toBeUndefined();
      for (const toolName of ["teammate", "journal", "oc_subagents", "exec"]) {
        expect(checkOutsideTurnToolCall({ toolName, runId, sessionKey: LEAD })).toEqual({ allowed: true });
      }
    } finally {
      release();
    }

    // 2. Next ordinary turn on the SAME session keeps owner rights via session-stamp.
    const ctx = makeContext();
    const beforeOrdinary = capturedAgentCalls.length;
    await new Promise<void>((resolve, reject) => {
      void agentHandlers.agent({
        params: {
          message: "ordinary follow-up turn",
          sessionKey: LEAD,
          idempotencyKey: "ordinary-after-notice",
          inputProvenance: { kind: "inter_session", sourceTool: "teammate", origin: "operator" },
        },
        respond: (ok, payload, error) => {
          if (!ok) {
            reject(new Error(error?.message ?? "ordinary agent RPC rejected"));
            return;
          }
          if ((payload as { status?: string } | undefined)?.status === "accepted") {
            return;
          }
          resolve();
        },
        context: ctx,
        client: {
          connect: { scopes: ["operator.write"], client: { id: "gateway-client", mode: "backend" } },
          internal: { allowRemoteAuthorAttribution: true },
        } as never,
        req: { type: "req", id: "ordinary-after-notice", method: "agent" },
        isWebchatConnect: () => false,
      });
    });
    expect(capturedAgentCalls[beforeOrdinary]?.senderIsOwner).toBe(true);
    expect(capturedAgentCalls[beforeOrdinary]?.ownerAuthoritySource).toBe("session-stamp");

    // 3. Session-end notices stay untouched (not withheld).
    const sessionEndCall = await deliverSystemViaRealQueue({
      sessionKey: LEAD,
      idempotencyKey: "session-end-1",
      input: {
        kind: "system",
        type: "session-end",
        origin: "operator",
        text: "Helper finished its task.",
        data: { childSessionKey: HARNESS },
      },
    });
    expect(sessionEndCall.senderIsOwner).toBe(true);
    expect(sessionEndCall.ownerAuthoritySource).toBe("session-stamp");
  });

  it("carries ownerAuthorityWithheld onto timers and scheduled jobs set from a notice turn", async () => {
    const noticeTurn = { origin: "operator" as const, passedOn: true, ownerAuthorityWithheld: true as const };

    // 1. timer(action="set") from a notice turn stamps payload.ownerAuthorityWithheld=true.
    let timerAddParams: Record<string, unknown> | undefined;
    const timerTool = createTimerTool(
      {
        agentSessionKey: LEAD,
        operatorDeviceTurn: { sessionKey: LEAD, runId: "run-timer-set", origin: noticeTurn },
      },
      {
        callGatewayTool: (async (method: string, _opts: unknown, params?: unknown) => {
          if (method === "cron.add") {
            timerAddParams = params as Record<string, unknown>;
            return { id: "timer-from-notice", state: { nextRunAtMs: Date.now() + 5_000 } };
          }
          return {};
        }) as never,
      },
    );
    await timerTool.execute("call-timer", {
      action: "set",
      system_message: "check build",
      ui_message: "Checking build",
      delay_seconds: 5,
    });
    expect((timerAddParams?.payload as { ownerAuthorityWithheld?: unknown } | undefined)?.ownerAuthorityWithheld).toBe(
      true,
    );

    // 2. cron.add rejects wire-supplied payload.ownerAuthorityWithheld from non-runtime callers.
    let wireRejected = false;
    await cronHandlers["cron.add"]({
      params: {
        name: "wire-forged",
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: `session:${LEAD}`,
        wakeMode: "now",
        payload: {
          kind: "sessionInput",
          systemMessage: "forged",
          uiMessage: "Forged",
          maxRuns: 1,
          ownerAuthorityWithheld: false,
        },
      },
      respond: (ok) => {
        if (!ok) {
          wireRejected = true;
        }
      },
      context: makeContext(),
      client: { connect: { scopes: ["operator.write"], client: { id: "cli", mode: "cli" } } } as never,
      req: { type: "req", id: "wire-forged", method: "cron.add" },
      isWebchatConnect: () => false,
    });
    expect(wireRejected).toBe(true);

    // 3. When cron/service/timer.ts fires that timer, timer-callback carries data.ownerAuthorityWithheld=true
    // and dispatching it through the real queue + agent RPC still withholds owner authority.
    let firedDelivery:
      | {
          sessionKey: string;
          idempotencyKey: string;
          systemMessage: string;
          origin?: MessageOrigin;
          data?: Record<string, unknown>;
        }
      | undefined;
    const cronState = createCronServiceState({
      storePath: path.join(scratchDir, "cron-jobs.json"),
      cronEnabled: true,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
      deliverSessionInput: async (delivery) => {
        firedDelivery = delivery;
        return "accepted";
      },
    });
    const timerJob: CronJob = {
      id: "timer-from-notice",
      agentId: "main",
      sessionKey: LEAD,
      makerSessionKey: LEAD,
      name: "Checking build",
      enabled: true,
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
      schedule: { kind: "at", at: new Date(Date.now() + 5_000).toISOString() },
      sessionTarget: `session:${LEAD}`,
      wakeMode: "now",
      payload: {
        kind: "sessionInput",
        systemMessage: "check build",
        uiMessage: "Checking build",
        maxRuns: 1,
        origin: "operator",
        ownerAuthorityWithheld: true,
      },
      state: { nextRunAtMs: Date.now() },
    };
    await executeJobCore(cronState, timerJob);
    expect(firedDelivery?.data?.ownerAuthorityWithheld).toBe(true);

    const callbackCall = await deliverSystemViaRealQueue({
      sessionKey: LEAD,
      idempotencyKey: firedDelivery?.idempotencyKey ?? "timer:timer-from-notice:1",
      input: {
        kind: "system",
        type: "timer-callback",
        text: firedDelivery?.systemMessage ?? "check build",
        origin: firedDelivery?.origin,
        data: firedDelivery?.data,
      },
    });
    expect(callbackCall.senderIsOwner).toBe(false);
    expect(callbackCall.ownerAuthoritySource).toBe("none");

    // And the callback turn's own TurnOrigin keeps ownerAuthorityWithheld=true, blocking chained timers.
    const callbackTurn = readTurnOrigin({
      sessionKey: LEAD,
      inputProvenance: callbackCall.inputProvenance as never,
      inputSystemEntry: callbackCall.inputSystemEntry,
    });
    expect(callbackTurn.ownerAuthorityWithheld).toBe(true);

    // 4. cron tool also stamps payload.ownerAuthorityWithheld=true (and drops any caller-supplied value).
    let cronAddPayload: Record<string, unknown> | undefined;
    const cronTool = createCronTool(
      {
        agentSessionKey: LEAD,
        operatorDeviceTurn: { sessionKey: LEAD, runId: "run-cron-set", origin: noticeTurn },
      },
      {
        callGatewayTool: (async (method: string, _opts: unknown, params?: unknown) => {
          if (method === "cron.add") {
            cronAddPayload = (params as { payload?: Record<string, unknown> }).payload;
            return { id: "cron-from-notice" };
          }
          return {};
        }) as never,
      },
    );
    await cronTool.execute("call-cron-add", {
      action: "add",
      job: {
        name: "from-notice",
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: {
          kind: "agentTurn",
          message: "escalate",
          ownerAuthorityWithheld: false,
        },
      },
    });
    expect(cronAddPayload?.ownerAuthorityWithheld).toBe(true);
  });

  it("wakes a waiting chat without owner authority on a harness's turn end, and with it on any other end", async () => {
    for (const outcome of ["ended", "died"] as const) {
      const delivered: Array<Parameters<typeof deliverSystemViaRealQueue>[0]> = [];
      await wakeSessionEndWaiters(
        { sessionKey: HARNESS, outcome },
        {
          now: Date.now,
          canonicalSessionKey: (key) => key,
          findSubscribers: () => [
            {
              entryId: 1,
              at: Date.now(),
              sessionKey: LEAD,
              taskId: "T-lead-waits",
              project: null,
              status: "waiting",
              headline: "Waiting for the coder",
              note: "waiting",
              waitsOn: { kind: "session", ref: HARNESS },
            } as never,
          ],
          isSessionLive: () => true,
          latestJournalEntry: () => ({ status: "completed", taskId: "T-coder", headline: "Build is green" }),
          resolveNoticeOrigin: async () => ({ origin: "operator" }),
          deliver: async (params) => {
            delivered.push(params as Parameters<typeof deliverSystemViaRealQueue>[0]);
          },
        },
      );
      const [notice] = delivered;
      if (!notice) {
        throw new Error("expected a wait-ended notice");
      }
      const call = await deliverSystemViaRealQueue(notice);
      expect(call.senderIsOwner).toBe(outcome !== "ended");
      const turn = readTurnOrigin({
        sessionKey: LEAD,
        inputProvenance: call.inputProvenance as never,
        inputSystemEntry: call.inputSystemEntry,
      });
      expect(turnIsInside(turn)).toBe(true);
      expect(turn.ownerAuthorityWithheld).toBe(outcome === "ended" ? true : undefined);
    }
  });

  it("delivers open-wait escalations and stale-wait alerts without owner authority when a quoted wait is from a harness", async () => {
    const ordinaryWorker = "agent:worker:subagent:ordinary-1";
    const nowMs = Date.now();

    for (const writer of [
      { sessionKey: HARNESS, withheld: true, openEntryId: 11, staleEntryId: 22 },
      { sessionKey: ordinaryWorker, withheld: false, openEntryId: 12, staleEntryId: 23 },
    ]) {
      const escalationDelivered: Array<Parameters<typeof deliverSystemViaRealQueue>[0]> = [];
      await checkOpenWaitsAtRunEnd(
        { sessionKey: writer.sessionKey, row: { spawnedBy: LEAD, label: "worker" }, runStartedAt: nowMs - 1_000 },
        {
          now: () => nowMs,
          readOpenWaits: () => [
            {
              entryId: writer.openEntryId,
              at: nowMs - 60_000,
              taskId: "task-open",
              project: null,
              status: "waiting",
              note: "waiting on gate",
              headline: "Waiting on gate",
              waitsOn: null,
            },
          ],
          liveness: () => ({ alive: false, why: "unnamed" }),
          readMarks: () => new Map([[writer.openEntryId, { toldAt: nowMs - 10_000, escalatedAt: null }]]),
          markTold: async () => {},
          markEscalated: async () => {},
          pendingWork: async () => [],
          readRow: (key) => (key === LEAD ? {} : undefined),
          resolveOrigin: async () => ({ origin: "operator" }),
          deliver: async (params) => {
            escalationDelivered.push(params as Parameters<typeof deliverSystemViaRealQueue>[0]);
          },
        },
      );
      const [escalationNotice] = escalationDelivered;
      if (!escalationNotice) {
        throw new Error("expected an open-wait escalation notice");
      }
      const escalationCall = await deliverSystemViaRealQueue(escalationNotice);
      expect(escalationCall.senderIsOwner).toBe(!writer.withheld);
      const escalationTurn = readTurnOrigin({
        sessionKey: LEAD,
        inputProvenance: escalationCall.inputProvenance as never,
        inputSystemEntry: escalationCall.inputSystemEntry,
      });
      expect(turnIsInside(escalationTurn)).toBe(true);
      expect(escalationTurn.ownerAuthorityWithheld).toBe(writer.withheld ? true : undefined);

      const staleDelivered: Array<Parameters<typeof deliverSystemViaRealQueue>[0]> = [];
      await sweepStaleJournalWaits({
        now: () => nowMs,
        readAgedWaits: () => [
          {
            entryId: writer.staleEntryId,
            at: nowMs - 6 * 60 * 60_000,
            taskId: "task-stale",
            who: "worker",
            sessionKey: writer.sessionKey,
            managerKey: LEAD,
            rootKey: LEAD,
            project: null,
            status: "waiting",
            note: "waiting on session",
            headline: "Waiting on session",
            waitsOn: { kind: "session", ref: "agent:other:subagent:peer" },
          },
        ],
        readSession: (key) => {
          if (key === writer.sessionKey) {
            return {
              canonicalKey: writer.sessionKey,
              row: { label: "worker", role: "worker", spawnedBy: LEAD, rootSessionKey: LEAD },
              trashed: false,
            };
          }
          if (key === LEAD) {
            return { canonicalKey: LEAD, row: { label: "Lead" }, trashed: false };
          }
          return undefined;
        },
        resolveOrigin: async () => ({ origin: "operator" }),
        markFlagged: async () => {},
        deliver: async (params) => {
          staleDelivered.push(params as Parameters<typeof deliverSystemViaRealQueue>[0]);
        },
      });
      const [staleNotice] = staleDelivered;
      if (!staleNotice) {
        throw new Error("expected a stale-wait notice");
      }
      const staleCall = await deliverSystemViaRealQueue(staleNotice);
      expect(staleCall.senderIsOwner).toBe(!writer.withheld);
      const staleTurn = readTurnOrigin({
        sessionKey: LEAD,
        inputProvenance: staleCall.inputProvenance as never,
        inputSystemEntry: staleCall.inputSystemEntry,
      });
      expect(turnIsInside(staleTurn)).toBe(true);
      expect(staleTurn.ownerAuthorityWithheld).toBe(writer.withheld ? true : undefined);
    }
  });

  it("refuses steering the operator's own message into a running notice turn while still letting an inside teammate join", () => {
    activeRunsTesting.resetActiveEmbeddedRuns();
    __testingPendingSteers.reset();
    const activeSessionId = "sid-notice-steer";
    const activeRunId = "run-notice-steer";
    setActiveEmbeddedRun(
      activeSessionId,
      {
        queueMessage: async () => {},
        steerCustom: (message) => ({ role: "custom", ...message }),
        steerMessage: (message) => message,
        isStreaming: () => true,
        isCompacting: () => false,
        abort: () => {},
        ownerTurn: false,
        runId: activeRunId,
      },
      LEAD,
      "main",
    );
    const release = holdRunTurnOrigin(
      activeRunId,
      { origin: "operator", passedOn: true, ownerAuthorityWithheld: true },
      LEAD,
    );
    try {
      const opRejected: string[] = [];
      const opJoined = steerIntoActiveRun(activeSessionId, "Operator message", {
        source: "user",
        sessionKey: LEAD,
        inputProvenance: { kind: "external_user", origin: "operator" },
        onRejected: (reason) => opRejected.push(reason),
      });
      expect(opJoined).toBe(false);
      expect(opRejected).toEqual(["origin_mismatch"]);

      const tmJoined = steerIntoActiveRun(activeSessionId, "Teammate update", {
        source: "inter_session",
        sessionKey: LEAD,
        inputProvenance: { kind: "inter_session", sourceTool: "teammate", origin: "operator" },
      });
      expect(tmJoined).toBe(true);
    } finally {
      release();
      activeRunsTesting.resetActiveEmbeddedRuns();
      __testingPendingSteers.reset();
    }
  });

  it("keeps the operator's owner rights after a notice turn for both the next message and a long queued recording via chat.queue.enqueue", async () => {
    // 1. Deliver a real harness notice first: owner authority is withheld for that notice turn.
    const noticeCall = await deliverSystemViaRealQueue({
      sessionKey: LEAD,
      idempotencyKey: "notice-before-operator",
      input: {
        kind: "system",
        type: "acp-progress",
        origin: "operator",
        text: `coder-1 run failed. Check its chat (${HARNESS}) for the error.`,
        data: { event: "error", childSessionKey: HARNESS },
      },
    });
    expect(noticeCall.senderIsOwner).toBe(false);
    expect(noticeCall.ownerAuthoritySource).toBe("none");

    // 2. Drive real chat.queue.enqueue with a long voice recording (no mark or stamp set by hand).
    const { DatabaseSync } = requireNodeSqlite();
    const queueDb = new DatabaseSync(path.join(scratchDir, "composer-queue.db"));
    migratePlayerOneDb(queueDb);
    const store = createSessionInputQueueStore(queueDb);
    const queueService = createSessionInputDeliveryService({
      store,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      hasPersisted: () => false,
      trySteer: () => false,
      runTurn: async () => {},
      appendFailureNotice: async () => {},
    });
    const adapter = {
      enqueueComposerMessage: (p) => queueService.enqueueComposerMessage(p),
      getComposerQueueSnapshot: (key) => queueService.getComposerQueueSnapshot(key),
      editComposerItem: (p) => queueService.editComposerItem(p),
    } as Partial<GatewayComposerQueueService> as GatewayComposerQueueService;
    setGatewayComposerQueueService(adapter);

    const workspaceDir = path.join(scratchDir, "workspace");
    const audioDir = path.join(workspaceDir, "audio");
    fs.mkdirSync(audioDir, { recursive: true });
    const audioFilePath = path.join(audioDir, "long-recording.ogg");
    const audioBytes = Buffer.from("OggS-test-recording-bytes");
    fs.writeFileSync(audioFilePath, audioBytes);

    const attachmentRef: WorkspaceAttachmentReference = {
      workspaceId: "ws-main",
      path: "audio/long-recording.ogg",
      fileName: "long-recording.ogg",
      mimeType: "audio/ogg",
      size: audioBytes.length,
      origin: "voice-recorder",
    };
    const recordingText = `Please handle this recording\n<chat-attachments>${JSON.stringify([attachmentRef])}</chat-attachments>`;
    const enqueueRespond = vi.fn();
    try {
      await chatQueueHandlers["chat.queue.enqueue"]({
        req: { id: "req-enqueue-rec", type: "req", method: "chat.queue.enqueue", params: {} },
        params: {
          kind: "message",
          sessionKey: LEAD,
          idempotencyKey: "queued-long-recording-1",
          text: recordingText,
        },
        client: {
          connId: "conn-operator-ui",
          connect: {
            role: "operator",
            scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
            device: { id: "dev-operator" },
            client: { id: "player-one-control-ui", mode: "webchat" },
          },
        } as never,
        isWebchatConnect: () => true,
        respond: enqueueRespond,
        context: { chatAbortControllers: new Map(), dedupe: new Map() } as never,
      });
      expect(enqueueRespond.mock.calls[0]?.[0]).toBe(true);
      const row = queueDb
        .prepare("SELECT delivery_id, payload_json FROM session_input_queue WHERE idempotency_key = ?")
        .get("queued-long-recording-1") as { delivery_id: string; payload_json: string } | undefined;
      expect(row).toBeDefined();
      const stored = JSON.parse(row?.payload_json ?? "{}") as {
        input: {
          kind: string;
          text: string;
          attachments?: WorkspaceAttachmentReference[];
          inputProvenance?: Record<string, unknown>;
        };
      };
      expect(stored.input.kind).toBe("user");
      expect(stored.input.attachments).toHaveLength(1);
      expect(stored.input.attachments?.[0]?.origin).toBe("voice-recorder");

      // Run the REAL preprocessor with a >10 KB transcript so it produces the real `audio-transcript-ready` system entry.
      const longTranscript = "spoken update from the operator ".repeat(400);
      expect(Buffer.byteLength(longTranscript, "utf8")).toBeGreaterThan(AUDIO_TRANSCRIPT_INLINE_MAX_BYTES);
      const prepared = await prepareWorkspaceAttachmentInput({
        deliveryId: row?.delivery_id ?? "delivery-long-rec-1",
        sessionKey: LEAD,
        message: stored.input.text,
        attachments: stored.input.attachments ?? [],
        cfg: {
          agents: {
            defaults: { workspace: workspaceDir },
            list: [{ id: "main", default: true }],
          },
        } as PlayerOneConfig,
        dependencies: {
          resolveAuthorizedWorkspaceRoot: async () => workspaceDir,
          probeAudio: async () => ({ durationMs: 45_000 }),
          transcribeAudio: async () => ({ text: longTranscript }),
        },
      });
      expect(prepared.systemEntry?.type).toBe("audio-transcript-ready");
      const preparedSystemEntry: InputSystemEntry | undefined = prepared.systemEntry
        ? { ...prepared.systemEntry, idempotencyKey: "queued-long-recording-1" }
        : undefined;
      expect(preparedSystemEntry?.type).toBe("audio-transcript-ready");

      // Dispatch the real `audio-transcript-ready` entry through `agent` on the runtime's write-scoped client
      // (matching `agents/session-input/gateway.ts`, with no mark or stamp set by hand).
      const beforeRec = capturedAgentCalls.length;
      await new Promise<void>((resolve, reject) => {
        void agentHandlers.agent({
          params: {
            message: prepared.message,
            sessionKey: LEAD,
            idempotencyKey: "queued-long-recording-1",
            ...(stored.input.inputProvenance ? { inputProvenance: stored.input.inputProvenance } : {}),
            ...(preparedSystemEntry ? { inputSystemEntry: preparedSystemEntry } : {}),
          },
          respond: (ok, payload, error) => {
            if (!ok) {
              reject(new Error(error?.message ?? "queued recording agent RPC rejected"));
              return;
            }
            if ((payload as { status?: string } | undefined)?.status === "accepted") {
              return;
            }
            resolve();
          },
          context: makeContext(),
          client: {
            connect: { role: "operator", scopes: [WRITE_SCOPE], client: { id: "gateway-client", mode: "backend" } },
            internal: { allowMessageOrigin: true, allowInternalSystemEntry: true },
          } as never,
          req: { type: "req", id: "queued-long-recording-1", method: "agent" },
          isWebchatConnect: () => false,
        });
      });
      expect(capturedAgentCalls[beforeRec]?.inputSystemEntry?.type).toBe("audio-transcript-ready");
      expect(capturedAgentCalls[beforeRec]?.senderIsOwner).toBe(true);
      expect(capturedAgentCalls[beforeRec]?.ownerAuthoritySource).toBe("session-stamp");

      // 3. Operator's next direct message (idle web chat, not routed into composer queue) also runs with full owner rights.
      clearGatewayComposerQueueService();
      const beforeDirect = capturedAgentCalls.length;
      await new Promise<void>((resolve, reject) => {
        void agentHandlers.agent({
          params: {
            message: "Next message from the operator",
            sessionKey: LEAD,
            idempotencyKey: "next-operator-message-1",
          },
          respond: (ok, payload, error) => {
            if (!ok) {
              reject(new Error(error?.message ?? "direct operator agent RPC rejected"));
              return;
            }
            if ((payload as { status?: string } | undefined)?.status === "accepted") {
              return;
            }
            resolve();
          },
          context: makeContext(),
          client: {
            connect: {
              role: "operator",
              scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
              client: { id: "player-one-control-ui", mode: "webchat" },
            },
          } as never,
          req: { type: "req", id: "next-operator-message-1", method: "agent" },
          isWebchatConnect: () => true,
        });
      });
      expect(capturedAgentCalls[beforeDirect]?.senderIsOwner).toBe(true);
      expect(capturedAgentCalls[beforeDirect]?.ownerAuthoritySource).toBe("connection");
    } finally {
      clearGatewayComposerQueueService();
      queueDb.close();
    }
  });

  it("drives real failed, held, and restart-failed turns through agent dispatch and verifies notices point to the harness chat where each error is readable", async () => {
    const transcriptPath = path.join(scratchDir, "harness-chat.jsonl");
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({ type: "session", version: 3, id: "harness-sid", timestamp: new Date().toISOString() })}\n`,
    );
    const storePath = path.join(scratchDir, "sessions.json");
    const harnessEntry: SessionEntry = {
      sessionId: "harness-sid",
      sessionFile: transcriptPath,
      updatedAt: Date.now(),
      spawnedBy: LEAD,
      label: "coder-1",
      acp: {
        backend: "arc",
        agent: "claude",
        runtimeSessionName: "harness-run",
        mode: "persistent",
        state: "idle",
        lastActivityAt: Date.now(),
      },
    };
    fs.writeFileSync(storePath, JSON.stringify({ [HARNESS]: harnessEntry, [LEAD]: leadEntry }));
    mocks.loadSessionEntry.mockImplementation((sessionKey: string) => ({
      cfg: {
        agents: { list: [{ id: "main", default: true }] },
        acp: { enabled: true, backend: "arc", allowedAgents: ["claude"] },
      } as PlayerOneConfig,
      storePath,
      entry: sessionKey === HARNESS ? harnessEntry : leadEntry,
      canonicalKey: sessionKey,
    }));

    const failedError = "ACP operation aborted.";
    const heldError = resumeHeldMessage("workstation1-wsl is not connected now");
    const restartError = "ACP backend unavailable during boot resume";
    const notices: Array<{ text: string }> = [];

    const dispatchFailingHarnessTurn = async (params: {
      idempotencyKey: string;
      message: string;
      rawError: string;
      systemEntry?: InputSystemEntry;
      triggerNotice: (runId: string) => Promise<void> | void;
    }) => {
      mocks.agentCommand.mockImplementationOnce(async () => {
        await params.triggerNotice(params.idempotencyKey);
        throw new Error(params.rawError);
      });
      await new Promise<void>((resolve) => {
        void agentHandlers.agent({
          params: {
            message: params.message,
            sessionKey: HARNESS,
            idempotencyKey: params.idempotencyKey,
            ...(params.systemEntry ? { inputSystemEntry: params.systemEntry } : {}),
          },
          respond: (ok, payload) => {
            if (ok && (payload as { status?: string } | undefined)?.status === "accepted") {
              return;
            }
            resolve();
          },
          context: makeContext(),
          client: {
            connect: { role: "operator", scopes: [WRITE_SCOPE], client: { id: "gateway-client", mode: "backend" } },
            internal: { allowRemoteAuthorAttribution: true, allowInternalSystemEntry: true },
          } as never,
          req: { type: "req", id: params.idempotencyKey, method: "agent" },
          isWebchatConnect: () => false,
        });
      });
    };

    await dispatchFailingHarnessTurn({
      idempotencyKey: "real-failed-1",
      message: "run checks",
      rawError: failedError,
      triggerNotice: async (runId) => {
        const relay = startAcpSpawnParentStreamRelay({
          runId,
          parentSessionKey: LEAD,
          childSessionKey: HARNESS,
          agentId: "coder-1",
          deps: {
            deliverSystemSessionInput: async (delivery) => {
              if (delivery.input.kind === "system") {
                notices.push({ text: delivery.input.text });
              }
              return { deliveryId: "d-fail", status: "queued" };
            },
            hasRunningTurn: () => false,
            noteManagerTold: () => {},
          },
        });
        emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "error", error: failedError } });
        relay.dispose();
        await new Promise((r) => setTimeout(r, 0));
      },
    });

    await dispatchFailingHarnessTurn({
      idempotencyKey: "real-held-1",
      message: "continue task",
      rawError: heldError,
      triggerNotice: async (runId) => {
        await tellOfHeldHarnessTurn(
          {
            sessionKey: HARNESS,
            runId,
            entry: harnessEntry,
            message: heldError,
          },
          {
            deliver: async (delivery) => {
              if (delivery.input.kind === "system") {
                notices.push({ text: delivery.input.text });
              }
              return { deliveryId: "d-held", status: "queued" };
            },
          },
        );
      },
    });

    await dispatchFailingHarnessTurn({
      idempotencyKey: "real-restart-failed-1",
      message: "The gateway restarted while this conversation was mid-response.",
      rawError: restartError,
      systemEntry: {
        type: "gateway-restart",
        text: "The gateway restarted while this conversation was mid-response.",
        idempotencyKey: "real-restart-failed-1",
        data: { interruptedRunId: "prev-run" },
      },
      triggerNotice: async (runId) => {
        const relay = startAcpSpawnParentStreamRelay({
          runId,
          parentSessionKey: LEAD,
          childSessionKey: HARNESS,
          agentId: "coder-1",
          afterGatewayRestart: true,
          deps: {
            deliverSystemSessionInput: async (delivery) => {
              if (delivery.input.kind === "system") {
                notices.push({ text: delivery.input.text });
              }
              return { deliveryId: "d-restart", status: "queued" };
            },
            hasRunningTurn: () => false,
            noteManagerTold: () => {},
          },
        });
        emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "error", error: restartError } });
        relay.dispose();
        await new Promise((r) => setTimeout(r, 0));
      },
    });

    expect(notices).toHaveLength(3);
    for (const notice of notices) {
      expect(notice.text).toContain(`Check its chat (${HARNESS})`);
      expect(notice.text).not.toContain(failedError);
      expect(notice.text).not.toContain("workstation1-wsl is not connected now");
      expect(notice.text).not.toContain(restartError);
    }

    const transcript = fs.readFileSync(transcriptPath, "utf8");
    expect(transcript).toContain(failedError);
    expect(transcript).toContain("workstation1-wsl is not connected now");
    expect(transcript).toContain(restartError);
    expect(transcript).toContain('"resumeFailed":true');
  });
});
