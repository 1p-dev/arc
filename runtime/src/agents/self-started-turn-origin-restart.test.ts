import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
  type PlayerOneConfig,
} from "../config/config.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { clearSessionStoreCacheForTest, updateSessionStore } from "../config/sessions/store.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { effectiveCronJobOrigin } from "../cron/creator-owner.js";
import { cronJobOrigin } from "../cron/origin-migration.js";
import { parentLineageOf } from "../cron/scheduled-lineage.js";
import { createCronServiceState } from "../cron/service/state.js";
import { executeJobCore } from "../cron/service/timer.js";
import { loadCronStore, saveCronStore } from "../cron/store.js";
import type { CronJob } from "../cron/types.js";
import {
  createJournalWaitWakeHandler,
  resetJournalWaitTimersForTests,
  scheduleJournalTimeWait,
} from "../gateway/journal-wait-wake.js";
import { checkOpenWaitsAtRunEnd, gatewayOpenWaitDeps, OPEN_WAIT_TYPE } from "../gateway/open-wait-check.js";
import { sweepStaleJournalWaits } from "../gateway/stale-wait-sweep.js";
import { gatewayJournalWriteWakeDeps, notifyJournalWriteWaiters } from "../gateway/wait-wakes.js";
import type { JournalServiceDeps } from "../journal/service.js";
import {
  isSelfOriginatingSystemEntry,
  originToRecord,
  turnProvenanceStamp,
  type MessageOrigin,
} from "../sessions/message-origin.js";
import { TURN_START_MESSAGE_FIELD } from "../sessions/turn-start-stamp.js";
import { resetDurableWakeLedgerForTests, setDurableWakeLedgerPathForTests } from "./durable-wake-ledger.js";
import { recordSessionLastTurn, resetSessionLastTurnsForTests } from "./pi-embedded-runner/run/session-last-turn.js";
import { systemInputProvenance } from "./session-input/system-input-provenance.js";
import type { DeliverSessionInputParams, SessionSystemInput } from "./session-input/types.js";
import { createJournalTool } from "./tools/journal-tool.js";
import { withSessionPassOnMark } from "./tools/policy/inside-session.js";
import {
  checkOutsideTurnToolCall,
  OUTSIDE_TURN_ERROR_CODE,
  OUTSIDE_TURN_REFUSAL_MESSAGE,
} from "./tools/policy/outside-turn-gate.js";
import {
  holdRunTurnOrigin,
  isUnrecordedOperatorDashboardSession,
  narrowNoticeOriginForSession,
  readRunTurnOrigin,
  readTurnOrigin,
  resetRunTurnOriginsForTest,
  runtimeNoticeOriginForSession,
  scheduledEventProvenance,
  sessionEndNoticeTurn,
} from "./turn-origin.js";

const PREV_STATE_DIR = process.env.PLAYER_ONE_STATE_DIR;
const PREV_CONFIG_PATH = process.env.PLAYER_ONE_CONFIG_PATH;

let tmpDir = "";
let runCounter = 0;

function nextRunId(prefix: string): string {
  runCounter += 1;
  return `${prefix}-${runCounter}`;
}

function writeConfig(cfg: PlayerOneConfig): void {
  const cfgPath = path.join(tmpDir, "1p.json");
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
  process.env.PLAYER_ONE_CONFIG_PATH = cfgPath;
  clearConfigCache();
  clearRuntimeConfigSnapshot();
  setRuntimeConfigSnapshot(cfg);
}

async function seedSessionRow(agentId: string, sessionKey: string, entry: Partial<SessionEntry>): Promise<string> {
  const storePath = resolveStorePath(undefined, { agentId });
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  const sessionId = entry.sessionId ?? `sess-${nextRunId("s")}`;
  const sessionFile = path.join(path.dirname(storePath), `${sessionId}.jsonl`);
  await updateSessionStore(storePath, "test:seed-session-row", (store) => {
    store[sessionKey] = {
      sessionId,
      updatedAt: Date.now(),
      sessionFile,
      ...entry,
    };
  });
  return sessionFile;
}

function writeTranscriptLines(transcriptPath: string, lines: readonly Record<string, unknown>[]): void {
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.writeFileSync(transcriptPath, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");
}

/** Simulates a gateway restart: drops all in-memory run origins, last-turn memory, timers, SQLite handle, and caches. */
function simulateGatewayRestart(): void {
  resetRunTurnOriginsForTest();
  resetSessionLastTurnsForTests();
  resetJournalWaitTimersForTests();
  clearSessionStoreCacheForTest();
  closeSessionsDb();
}

function assertToolsAllowed(runId: string, agentId = "main"): void {
  for (const toolName of ["exec", "journal", "timer", "whoami"]) {
    expect(checkOutsideTurnToolCall({ toolName, runId, agentId }), `${toolName} should be allowed`).toEqual({
      allowed: true,
    });
  }
}

function assertToolsRefused(runId: string, agentId = "main"): void {
  for (const toolName of ["exec", "journal", "timer", "whoami"]) {
    expect(checkOutsideTurnToolCall({ toolName, runId, agentId }), `${toolName} should be refused`).toEqual({
      allowed: false,
      code: OUTSIDE_TURN_ERROR_CODE,
      reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
    });
  }
}

function runSystemDeliveryTurn(delivery: DeliverSessionInputParams): {
  runId: string;
  origin: ReturnType<typeof readTurnOrigin>;
  release: () => void;
} {
  const input = delivery.input as SessionSystemInput;
  const prov = systemInputProvenance(input);
  const runId = nextRunId("sys");
  const resolved = withSessionPassOnMark(
    readTurnOrigin({
      sessionKey: delivery.sessionKey,
      inputSystemEntry: {
        type: input.type,
        text: input.text,
        idempotencyKey: delivery.idempotencyKey,
        ...(input.data ? { data: input.data } : {}),
      },
      ...prov,
      senderIsOwner: true,
      ownerAuthoritySource: "session-stamp",
    }),
    delivery.sessionKey,
  );
  const release = holdRunTurnOrigin(runId, resolved, delivery.sessionKey);
  return { runId, origin: resolved, release };
}

function makeTimerJob(params: {
  id: string;
  sessionKey: string;
  origin?: MessageOrigin;
  parentJobs?: string[];
  parentJobMakers?: CronJob["parentJobMakers"];
  writtenBy?: "operator";
  createdBy?: CronJob["createdBy"];
  makerSessionKey?: string;
}): CronJob {
  return {
    id: params.id,
    name: `Timer ${params.id}`,
    agentId: "main",
    sessionKey: params.sessionKey,
    ...(params.makerSessionKey !== undefined
      ? { makerSessionKey: params.makerSessionKey }
      : { makerSessionKey: params.sessionKey }),
    ...(params.parentJobs ? { parentJobs: params.parentJobs } : {}),
    ...(params.parentJobMakers ? { parentJobMakers: params.parentJobMakers } : {}),
    ...(params.writtenBy ? { writtenBy: params.writtenBy } : {}),
    ...(params.createdBy ? { createdBy: params.createdBy } : {}),
    enabled: true,
    deleteAfterRun: true,
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
    schedule: { kind: "at", at: "2026-12-09T17:59:20.303Z" },
    sessionTarget: `session:${params.sessionKey}`,
    wakeMode: "now",
    payload: {
      kind: "sessionInput",
      systemMessage: "Check status",
      uiMessage: "Checking status",
      maxRuns: 1,
      ...(params.origin ? { origin: params.origin } : {}),
    },
    state: {},
  };
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-self-started-origin-"));
  process.env.PLAYER_ONE_STATE_DIR = tmpDir;
  setSessionsDbPathForTests(path.join(tmpDir, "sessions.db"));
  setDurableWakeLedgerPathForTests(path.join(tmpDir, "wake-ledger.json"));
  writeConfig({
    agents: {
      list: [
        { id: "main", default: true },
        { id: "ops-manager" },
        { id: "arc-manager" },
        { id: "jailed-bot", sandbox: { mode: "all" } },
      ],
    },
    session: { dmScope: "per-channel-peer" },
  } as PlayerOneConfig);
  simulateGatewayRestart();
});

afterEach(() => {
  simulateGatewayRestart();
  resetDurableWakeLedgerForTests();
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  clearConfigCache();
  clearRuntimeConfigSnapshot();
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
});

describe("T-1209: timers, cron, and runtime notices keep owner origin across restarts", () => {
  it("keeps operator origin on a chained one-shot timer across a gateway restart and team-chats target as operator (aa:* and dashboard:*)", async () => {
    for (const operatorChat of [
      "agent:main:aa:1ce1465d-4afe-4501-a631-56dca4534db7",
      "agent:main:dashboard:8f73c2a1-1111-4444-8888-222233334444",
      "agent:main:main",
    ]) {
      const targetSubagent = "agent:ops-manager:subagent:a2a-f4b40d95-8b98-4e10-b26d-cc39f65dc59f";
      // Operator dashboard webchats do NOT store entry.messageOrigin on disk.
      await seedSessionRow("main", operatorChat, {});
      await seedSessionRow("ops-manager", targetSubagent, { messageOrigin: "operator" });

      const cronStorePath = path.join(tmpDir, `cron-${nextRunId("store")}.json`);
      const delivered: Array<{
        sessionKey: string;
        idempotencyKey: string;
        origin?: MessageOrigin;
        data?: Record<string, unknown>;
      }> = [];
      const makeCronState = () =>
        createCronServiceState({
          storePath: cronStorePath,
          cronEnabled: true,
          log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
          loadConfig: () => ({ session: { dmScope: "per-channel-peer" } }) as PlayerOneConfig,
          enqueueSystemEvent: () => {},
          requestSentryNow: () => {},
          runIsolatedAgentJob: async () => ({ status: "ok" }),
          deliverSessionInput: async (params) => {
            delivered.push({
              sessionKey: params.sessionKey,
              idempotencyKey: params.idempotencyKey,
              origin: params.origin,
              data: params.data,
            });
            return "accepted";
          },
        });

      // Step 1: operator turn sets Timer 1 and persists it.
      const opRunId = nextRunId("op");
      const opTurn = readTurnOrigin({
        sessionKey: operatorChat,
        inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
        senderIsOwner: true,
        ownerAuthoritySource: "admin-scope",
      });
      const releaseOp = holdRunTurnOrigin(opRunId, opTurn, operatorChat);
      const timer1 = makeTimerJob({
        id: "d2edc2a3-8ae7-44e2-80d0-6f41c642a2fe",
        sessionKey: operatorChat,
        origin: originToRecord(readRunTurnOrigin(opRunId)),
      });
      releaseOp();
      await saveCronStore(cronStorePath, { version: 1, jobs: [timer1] });

      // Step 2: Timer 1 fires and its callback turn schedules chained Timer 2 (exact shape of mai's 8c3f2212).
      await executeJobCore(makeCronState(), timer1);
      const t1Delivery = delivered.at(-1)!;
      expect(t1Delivery.origin).toBe("operator");

      const t1Turn = runSystemDeliveryTurn({
        sessionKey: operatorChat,
        idempotencyKey: t1Delivery.idempotencyKey,
        input: {
          kind: "system",
          type: "timer-callback",
          text: "Timer 1 fired",
          origin: t1Delivery.origin,
          data: t1Delivery.data,
        },
      });
      assertToolsAllowed(t1Turn.runId);
      const t1Held = readRunTurnOrigin(t1Turn.runId);
      const timer2 = makeTimerJob({
        id: "8c3f2212-acc8-4fe7-86e1-f00261cf2fd4",
        sessionKey: operatorChat,
        origin: originToRecord(t1Held),
        ...parentLineageOf(t1Held),
      });
      t1Turn.release();
      expect(timer2.payload.origin).toBe("operator");
      expect(timer2.parentJobMakers).toEqual({
        "d2edc2a3-8ae7-44e2-80d0-6f41c642a2fe": { makerSessionKey: operatorChat, timer: true },
      });
      await saveCronStore(cronStorePath, { version: 1, jobs: [timer2] });

      // Step 3: full gateway restart (in-memory origin/lastTurn cleared; cron reloaded from disk).
      simulateGatewayRestart();
      const reloaded = await loadCronStore(cronStorePath);
      const reloadedTimer2 = reloaded.jobs.find((job) => job.id === timer2.id)!;
      expect(reloadedTimer2).toBeDefined();

      // Step 4: Timer 2 fires after restart.
      await executeJobCore(makeCronState(), reloadedTimer2);
      const t2Delivery = delivered.at(-1)!;
      expect(t2Delivery.origin, `${operatorChat} chained timer must keep operator origin after restart`).toBe(
        "operator",
      );

      const t2Turn = runSystemDeliveryTurn({
        sessionKey: operatorChat,
        idempotencyKey: t2Delivery.idempotencyKey,
        input: {
          kind: "system",
          type: "timer-callback",
          text: "Timer 2 fired after restart",
          origin: t2Delivery.origin,
          data: t2Delivery.data,
        },
      });
      try {
        expect(t2Turn.origin.origin).toBe("operator");
        assertToolsAllowed(t2Turn.runId);

        // Step 5: team-chat sent from Timer 2's turn reaches its target as operator and keeps target's tools.
        const teamStamp = turnProvenanceStamp(readRunTurnOrigin(t2Turn.runId));
        expect(teamStamp.origin).toBe("operator");
        const targetRunId = nextRunId("target");
        const targetTurn = withSessionPassOnMark(
          readTurnOrigin({
            sessionKey: targetSubagent,
            inputProvenance: {
              kind: "inter_session",
              sourceSessionKey: operatorChat,
              sourceTool: "teammate",
              ...teamStamp,
            },
          }),
          targetSubagent,
        );
        const releaseTarget = holdRunTurnOrigin(targetRunId, targetTurn, targetSubagent);
        try {
          expect(targetTurn.origin).toBe("operator");
          assertToolsAllowed(targetRunId, "ops-manager");
        } finally {
          releaseTarget();
        }
      } finally {
        t2Turn.release();
      }
    }
  });

  it("keeps operator origin on isolated and main systemEvent cron jobs (chained from a timer) across a restart", async () => {
    const operatorChat = "agent:main:dashboard:cron-owner-chat";
    await seedSessionRow("main", operatorChat, {});

    const cronStorePath = path.join(tmpDir, "cron-jobs.json");
    const isolatedJob: CronJob = {
      id: "cron-isolated-1",
      name: "Chained isolated job",
      agentId: "main",
      sessionKey: operatorChat,
      makerSessionKey: operatorChat,
      parentJobs: ["timer-parent-1"],
      parentJobMakers: { "timer-parent-1": { makerSessionKey: operatorChat, timer: true } },
      enabled: true,
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_000_000,
      schedule: { kind: "every", everyMs: 60_000 },
      sessionTarget: "isolated",
      wakeMode: "now",
      payload: { kind: "agentTurn", message: "run daily check", origin: "operator" },
      state: {},
    };
    const mainEventJob: CronJob = {
      id: "cron-main-event-1",
      name: "Chained main event job",
      agentId: "main",
      sessionKey: operatorChat,
      makerSessionKey: operatorChat,
      parentJobs: ["timer-parent-1"],
      parentJobMakers: { "timer-parent-1": { makerSessionKey: operatorChat, timer: true } },
      enabled: true,
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_000_000,
      schedule: { kind: "every", everyMs: 60_000 },
      sessionTarget: "main",
      wakeMode: "now",
      payload: { kind: "systemEvent", text: "remind operator", origin: "operator" },
      state: {},
    };
    await saveCronStore(cronStorePath, { version: 1, jobs: [isolatedJob, mainEventJob] });

    simulateGatewayRestart();
    const reloaded = await loadCronStore(cronStorePath);

    // 1. Isolated cron job after restart
    const iso = reloaded.jobs.find((j) => j.id === isolatedJob.id)!;
    const isoOrigin = effectiveCronJobOrigin(iso);
    expect(isoOrigin).toBe("operator");
    const isoTurn = withSessionPassOnMark(
      readTurnOrigin({
        sessionKey: `agent:main:cron:${iso.id}`,
        trigger: "cron",
        messageOrigin: isoOrigin,
        inputProvenance: {
          kind: "internal_system",
          sourceChannel: "cron",
          sourceTool: "cron.isolated_agent",
          origin: isoOrigin,
        },
        senderIsOwner: true,
      }),
      `agent:main:cron:${iso.id}`,
    );
    const isoRunId = nextRunId("iso");
    const releaseIso = holdRunTurnOrigin(isoRunId, isoTurn, `agent:main:cron:${iso.id}`);
    try {
      expect(isoTurn.origin).toBe("operator");
      assertToolsAllowed(isoRunId);
    } finally {
      releaseIso();
    }

    // 2. Main systemEvent cron job after restart
    const mainJob = reloaded.jobs.find((j) => j.id === mainEventJob.id)!;
    const enqueued: Array<{
      origin?: MessageOrigin;
      contextKey?: string;
      scheduledJobs?: string[];
      scheduledJobMakers?: CronJob["parentJobMakers"];
    }> = [];
    const state = createCronServiceState({
      storePath: cronStorePath,
      cronEnabled: true,
      log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      enqueueSystemEvent: (_text, opts) => {
        enqueued.push({
          origin: opts?.origin,
          contextKey: opts?.contextKey,
          scheduledJobs: opts?.scheduledJobs,
          scheduledJobMakers: opts?.scheduledJobMakers,
        });
      },
      requestSentryNow: () => {},
      runSentryOnce: async () => ({ status: "ran", durationMs: 1 }),
      runIsolatedAgentJob: async () => ({ status: "ok" }),
    });
    await executeJobCore(state, mainJob);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.origin).toBe("operator");

    const prov = scheduledEventProvenance(enqueued);
    expect(prov.origin).toBe("operator");
    const eventTurn = withSessionPassOnMark(
      readTurnOrigin({
        sessionKey: operatorChat,
        inputProvenance: prov,
        senderIsOwner: true,
      }),
      operatorChat,
    );
    const eventRunId = nextRunId("sys-event");
    const releaseEvent = holdRunTurnOrigin(eventRunId, eventTurn, operatorChat);
    try {
      expect(eventTurn.origin).toBe("operator");
      assertToolsAllowed(eventRunId);
    } finally {
      releaseEvent();
    }
  });

  it("keeps owner tools on stale-wait, open-wait, session-end, journal-wait time wake, scheduled-task-alert, and context-notice in operator chats before and after restart", async () => {
    const dashboardLead = "agent:main:dashboard:op-lead-chat";
    const aaLead = "agent:main:aa:op-aa-chat";
    const opWorker = "agent:arc-manager:subagent:a2a-worker-1";

    await seedSessionRow("main", dashboardLead, {});
    await seedSessionRow("main", aaLead, {});
    const workerTurnStartId = "turn-start-worker-op-1";
    const workerTranscript = await seedSessionRow("arc-manager", opWorker, {
      messageOrigin: "operator",
      spawnedBy: dashboardLead,
      lastTurnStart: {
        sessionId: "sess-worker-1",
        turnStartId: workerTurnStartId,
        origin: "operator",
      } as unknown as SessionEntry["lastTurnStart"],
      sessionId: "sess-worker-1",
    });
    writeTranscriptLines(workerTranscript, [
      {
        type: "message",
        message: { role: "user", content: "Run check", [TURN_START_MESSAGE_FIELD]: workerTurnStartId },
      },
      // A passive context-notice entry appended after the user message must not break turn-start verification.
      {
        type: "custom",
        customType: "player-one:system-entry",
        data: { type: "context-notice", text: "[Context notice]\nYour context is at 60%." },
      },
    ]);

    const runChecks = async (phase: "before-restart" | "after-restart") => {
      // 1. stale-wait notice -> dashboard:* operator chat (fresh row, no lastTurnStart)
      const staleDeliveries: DeliverSessionInputParams[] = [];
      await sweepStaleJournalWaits({
        now: () => 20_000_000,
        readAgedWaits: () => [
          {
            entryId: phase === "before-restart" ? 10 : 11,
            who: "worker-1",
            sessionKey: opWorker,
            managerKey: dashboardLead,
            rootKey: dashboardLead,
            taskId: "T-stale",
            status: "waiting",
            headline: "Waiting on build",
            note: "Waiting on build",
            waitsOn: { kind: "task", ref: "T-other" },
            at: 1_000,
            project: null,
          },
        ],
        readSession: (key) => ({
          canonicalKey: key,
          row: key === opWorker ? { spawnedBy: dashboardLead, label: "worker-1" } : {},
          trashed: false,
        }),
        deliver: async (params) => {
          staleDeliveries.push(params);
        },
        markFlagged: async () => {},
        resolveOrigin: async ({ sessionKey, sourceSessionKeys }) =>
          runtimeNoticeOriginForSession({ sessionKey, sourceSessionKeys }),
      });
      expect(staleDeliveries.length).toBeGreaterThanOrEqual(1);
      for (const delivery of staleDeliveries) {
        const turn = runSystemDeliveryTurn(delivery);
        try {
          expect(turn.origin.origin, `stale-wait ${phase} -> ${delivery.sessionKey}`).toBe("operator");
          assertToolsAllowed(turn.runId);
        } finally {
          turn.release();
        }
      }

      // 2. open-wait notice (self + escalation to dashboardLead)
      const openWaitDeliveries: DeliverSessionInputParams[] = [];
      await checkOpenWaitsAtRunEnd(
        { sessionKey: opWorker, row: { spawnedBy: dashboardLead, label: "worker-1" }, runStartedAt: 5_000 },
        {
          now: () => 10_000,
          readOpenWaits: () => [
            {
              entryId: phase === "before-restart" ? 20 : 21,
              sessionKey: opWorker,
              taskId: "T-open",
              status: "waiting",
              headline: "Waiting",
              note: "Waiting",
              waitsOn: null,
              at: 2_000,
              project: null,
            },
          ],
          liveness: () => ({ alive: false, why: "unnamed" }),
          readMarks: () => new Map([[phase === "before-restart" ? 20 : 21, { toldAt: 4_000, escalatedAt: null }]]),
          markTold: async () => {},
          markEscalated: async () => {},
          pendingWork: async () => [],
          readRow: () => ({}),
          deliver: async (params) => {
            openWaitDeliveries.push(params);
          },
          resolveOrigin: async ({ sessionKey, sourceSessionKeys }) =>
            runtimeNoticeOriginForSession({ sessionKey, sourceSessionKeys }),
        },
      );
      expect(openWaitDeliveries).toHaveLength(1);
      const openWaitTurn = runSystemDeliveryTurn(openWaitDeliveries[0]);
      try {
        expect(openWaitTurn.origin.origin, `open-wait escalate ${phase}`).toBe("operator");
        assertToolsAllowed(openWaitTurn.runId);
      } finally {
        openWaitTurn.release();
      }

      // 3. session-end ("session-finished") notice into dashboard:* and aa:* operator chats
      for (const leadKey of [dashboardLead, aaLead]) {
        const endTurnOrigin = sessionEndNoticeTurn({ childSessionKey: opWorker, leadSessionKey: leadKey });
        const stamp = turnProvenanceStamp(endTurnOrigin);
        expect(stamp.origin, `session-end ${phase} -> ${leadKey}`).toBe("operator");
        const endTurn = runSystemDeliveryTurn({
          sessionKey: leadKey,
          idempotencyKey: `session-end:${phase}:${leadKey}`,
          input: {
            kind: "system",
            type: "session-end",
            ...stamp,
            text: "Worker finished.",
          },
        });
        try {
          expect(endTurn.origin.origin).toBe("operator");
          assertToolsAllowed(endTurn.runId);
        } finally {
          endTurn.release();
        }
      }

      // 4. scheduled-task-alert (notifyCronJobOwner) into dashboard:* operator chat
      const alertOrigin = narrowNoticeOriginForSession({
        sessionKey: dashboardLead,
        origin: effectiveCronJobOrigin(
          makeTimerJob({
            id: "cron-alert-1",
            sessionKey: dashboardLead,
            origin: "operator",
            parentJobs: ["p1"],
            parentJobMakers: { p1: { makerSessionKey: dashboardLead, timer: true } },
          }),
        ),
      });
      const alertTurn = runSystemDeliveryTurn({
        sessionKey: dashboardLead,
        idempotencyKey: `cron-alert:${phase}`,
        input: {
          kind: "system",
          type: "scheduled-task-alert",
          ...alertOrigin,
          text: "Scheduled task recovered.",
          data: { source: "cron-owner-notice", originRecorded: true },
        },
      });
      try {
        expect(alertTurn.origin.origin, `scheduled-task-alert ${phase}`).toBe("operator");
        assertToolsAllowed(alertTurn.runId);
      } finally {
        alertTurn.release();
      }
    };

    // Run before restart
    await runChecks("before-restart");

    // Schedule a journal time-wait BEFORE restart, then simulate restart and reload from wake-ledger.json!
    const timeWaitStamp = runtimeNoticeOriginForSession({ sessionKey: dashboardLead });
    expect(timeWaitStamp.origin).toBe("operator");
    const dueAtMs = 1_700_000_060_000;
    const dueAtIso = new Date(dueAtMs).toISOString();
    scheduleJournalTimeWait(
      {
        entryId: 99,
        sessionKey: dashboardLead,
        taskId: "T-time-wait",
        project: null,
        at: dueAtMs - 60_000,
        dueAtIso,
        headline: "Check deploy",
        origin: timeWaitStamp.origin,
        originRecorded: true,
      },
      {
        now: () => dueAtMs - 60_000,
        readOpenWait: () => null,
        isSessionLive: () => true,
      },
    );

    simulateGatewayRestart();

    // Run all runtime notices again AFTER restart
    await runChecks("after-restart");

    // Reload journal-wait time wake after restart and verify it carries operator origin + owner tools
    const handler = createJournalWaitWakeHandler({
      now: () => dueAtMs + 1_000,
      readOpenWait: () => ({
        entryId: 99,
        sessionKey: dashboardLead,
        taskId: "T-time-wait",
        status: "waiting",
        headline: "Check deploy",
        note: "Check deploy",
        waitsOn: { kind: "time", ref: dueAtIso },
        at: dueAtMs - 60_000,
        project: null,
      }),
      isSessionLive: () => true,
      resolveOrigin: async ({ sessionKey, origin, originRecorded }) => {
        const resolved = originRecorded
          ? narrowNoticeOriginForSession({ sessionKey, ...(origin ? { origin } : {}) })
          : runtimeNoticeOriginForSession({ sessionKey });
        return { ...(resolved.origin ? { origin: resolved.origin } : {}), originRecorded: true as const };
      },
    });
    const rawLedger = JSON.parse(fs.readFileSync(path.join(tmpDir, "wake-ledger.json"), "utf8")) as Array<
      Record<string, unknown>
    >;
    expect(rawLedger).toHaveLength(1);
    const action = await handler.reload(rawLedger[0] as never);
    expect(action.action).toBe("deliver");
    if (action.action === "deliver") {
      expect(action.wake.origin).toBe("operator");
      expect(action.wake.data?.originRecorded).toBe(true);
      const waitTurn = runSystemDeliveryTurn({
        sessionKey: dashboardLead,
        idempotencyKey: "wait-ended:99",
        input: {
          kind: "system",
          type: action.wake.type,
          text: action.wake.text,
          ...(action.wake.origin ? { origin: action.wake.origin } : {}),
          ...(action.wake.data ? { data: action.wake.data } : {}),
        },
      });
      try {
        expect(waitTurn.origin.origin).toBe("operator");
        assertToolsAllowed(waitTurn.runId);
      } finally {
        waitTurn.release();
      }
    }
  });
});

describe("T-1209 security boundaries: dashboard keys, parent makers, notice ceilings, outsider timers, and relay laundering", () => {
  it("Check #1: dashboard:* accepts only operator dashboard rows and rejects MCP API keys, software callers, non-owner apps, spawned, and sandboxed sessions", async () => {
    const opDashboard = "agent:main:dashboard:operator-own";
    const mcpDashboard = "agent:main:dashboard:mcp-key-chat";
    const softwareDashboard = "agent:main:dashboard:software-chat";
    const nonOwnerAppDashboard = "agent:main:dashboard:third-party-app";
    const spawnedDashboard = "agent:main:dashboard:agent-spawned";
    const jailedDashboard = "agent:jailed-bot:dashboard:public-chat";

    await seedSessionRow("main", opDashboard, {});
    await seedSessionRow("main", mcpDashboard, { startedBy: "mcp:key-123" });
    await seedSessionRow("main", softwareDashboard, { startedBy: "software:svc-1" });
    await seedSessionRow("main", nonOwnerAppDashboard, { messageOrigin: "api" });
    await seedSessionRow("main", spawnedDashboard, { spawnedBy: "agent:main:main" });
    await seedSessionRow("jailed-bot", jailedDashboard, {});

    expect(isUnrecordedOperatorDashboardSession(opDashboard)).toBe(true);
    expect(isUnrecordedOperatorDashboardSession(mcpDashboard)).toBe(false);
    expect(isUnrecordedOperatorDashboardSession(softwareDashboard)).toBe(false);
    expect(isUnrecordedOperatorDashboardSession(spawnedDashboard)).toBe(false);
    expect(isUnrecordedOperatorDashboardSession(jailedDashboard)).toBe(false);
    // Non-owner app row carries explicit messageOrigin: "api", so its ceiling is "api", never "operator".
    expect(runtimeNoticeOriginForSession({ sessionKey: nonOwnerAppDashboard }).origin).toBe("api");
    expect(runtimeNoticeOriginForSession({ sessionKey: mcpDashboard }).origin).toBeUndefined();
    expect(runtimeNoticeOriginForSession({ sessionKey: softwareDashboard }).origin).toBeUndefined();
  });

  it("Check #2: unrecorded non-dashboard parent still fails closed, S3 unstamped jobs stay outside, and outside-turn timers stay narrowed", async () => {
    const opDashboard = "agent:main:dashboard:op-chat";
    const mcpDashboard = "agent:main:dashboard:mcp-chat";
    const unrecordedSubagent = "agent:main:subagent:unrecorded-helper";
    const strangerDm = "agent:main:telegram:default:direct:stranger-99";
    const contactSubagent = "agent:main:subagent:contact-helper";

    await seedSessionRow("main", opDashboard, {});
    await seedSessionRow("main", mcpDashboard, { startedBy: "mcp:key-9" });
    await seedSessionRow("main", unrecordedSubagent, {});
    await seedSessionRow("main", contactSubagent, { messageOrigin: "contact" });

    // Unrecorded non-dashboard parents (unrecorded subagent, external DM, MCP-started dashboard chat) MUST fail closed.
    for (const badParentKey of [unrecordedSubagent, strangerDm, mcpDashboard]) {
      const job = makeTimerJob({
        id: `t-bad-${badParentKey}`,
        sessionKey: opDashboard,
        origin: "operator",
        parentJobs: ["p-bad"],
        parentJobMakers: { "p-bad": { makerSessionKey: badParentKey, timer: true } },
      });
      expect(effectiveCronJobOrigin(job), `parent ${badParentKey} must fail closed`).toBe("cron");
    }

    // S3: unstamped job (no payload.origin) with operator dashboard parent still returns undefined (outside).
    const unstamped = makeTimerJob({
      id: "t-unstamped",
      sessionKey: opDashboard,
      parentJobs: ["p-op"],
      parentJobMakers: { "p-op": { makerSessionKey: opDashboard, timer: true } },
    });
    expect(effectiveCronJobOrigin(unstamped)).toBeUndefined();

    // Job whose maker chat took an outside turn and set a timer during it keeps the outside stamp across restart.
    const outsideTurnTimer = makeTimerJob({
      id: "t-from-outside-turn",
      sessionKey: opDashboard,
      origin: "direct",
      makerSessionKey: opDashboard,
    });
    expect(effectiveCronJobOrigin(outsideTurnTimer)).toBe("direct");

    // Job whose maker session row is recorded outside stays outside even if stamped operator.
    const contactMakerJob = makeTimerJob({
      id: "t-contact-maker",
      sessionKey: opDashboard,
      origin: "operator",
      makerSessionKey: contactSubagent,
    });
    expect(effectiveCronJobOrigin(contactMakerJob)).toBe("contact");

    // Group/A2A parent still narrows writtenBy: "operator" to outside.
    const groupParent = makeTimerJob({
      id: "t-group-parent",
      sessionKey: opDashboard,
      writtenBy: "operator",
      parentJobs: ["p-group"],
      parentJobMakers: { "p-group": { makerSessionKey: "agent:main:telegram:default:group:-10055" } },
    });
    expect(
      cronJobOrigin(groupParent, {
        sourceOrigin: () => undefined,
        isOperatorDashboardSession: isUnrecordedOperatorDashboardSession,
      }),
    ).toEqual({ decided: true, origin: "group" });
  });

  it("Check #3: notice stamps take the receiving session ceiling and never raise an outside session to operator", async () => {
    const opDashboard = "agent:main:dashboard:op-chat";
    const groupChat = "agent:main:telegram:default:group:-10088";
    const contactSubagent = "agent:arc-manager:subagent:contact-child";
    const unrecordedSubagent = "agent:arc-manager:subagent:no-origin-child";
    const mcpDashboard = "agent:main:dashboard:mcp-owned";

    await seedSessionRow("main", opDashboard, {});
    await seedSessionRow("arc-manager", contactSubagent, { messageOrigin: "contact" });
    await seedSessionRow("arc-manager", unrecordedSubagent, {});
    await seedSessionRow("main", mcpDashboard, { startedBy: "mcp:k-1" });

    expect(isSelfOriginatingSystemEntry({ type: OPEN_WAIT_TYPE, data: { originRecorded: true } })).toBe(true);
    expect(isSelfOriginatingSystemEntry({ type: "scheduled-task-alert", data: { originRecorded: true } })).toBe(true);

    // Every outside / unrecorded recipient stays refused on stale-wait, open-wait, and scheduled-task-alert.
    for (const outsideTarget of [groupChat, contactSubagent, unrecordedSubagent, mcpDashboard]) {
      const noticeStamp = runtimeNoticeOriginForSession({ sessionKey: outsideTarget });
      expect(noticeStamp.origin).not.toBe("operator");

      const turn = runSystemDeliveryTurn({
        sessionKey: outsideTarget,
        idempotencyKey: `open-wait-outside:${outsideTarget}`,
        input: {
          kind: "system",
          type: OPEN_WAIT_TYPE,
          ...noticeStamp,
          text: "Stale wait",
          data: { originRecorded: true },
        },
      });
      try {
        assertToolsRefused(turn.runId);
      } finally {
        turn.release();
      }

      // scheduled-task-alert with an operator job aimed at an outside target still stays outside.
      const alertStamp = narrowNoticeOriginForSession({ sessionKey: outsideTarget, origin: "operator" });
      expect(alertStamp.origin).not.toBe("operator");
      const alertTurn = runSystemDeliveryTurn({
        sessionKey: outsideTarget,
        idempotencyKey: `alert-outside:${outsideTarget}`,
        input: {
          kind: "system",
          type: "scheduled-task-alert",
          ...alertStamp,
          text: "Task failed",
          data: { originRecorded: true },
        },
      });
      try {
        assertToolsRefused(alertTurn.runId);
      } finally {
        alertTurn.release();
      }
    }

    // Stale-wait batch mixing an operator recipient with a contact source session stays outside!
    const mixedStamp = runtimeNoticeOriginForSession({
      sessionKey: opDashboard,
      sourceSessionKeys: [contactSubagent],
    });
    expect(mixedStamp.origin).toBe("contact");
    const mixedTurn = runSystemDeliveryTurn({
      sessionKey: opDashboard,
      idempotencyKey: "stale-wait-mixed",
      input: {
        kind: "system",
        type: OPEN_WAIT_TYPE,
        ...mixedStamp,
        text: "Mixed stale wait",
        data: { originRecorded: true },
      },
    });
    try {
      assertToolsRefused(mixedTurn.runId);
    } finally {
      mixedTurn.release();
    }
  });

  it("keeps a real outsider timer outside across a restart", async () => {
    const contactDm = "agent:main:telegram:default:direct:stranger-42";
    const cronStorePath = path.join(tmpDir, "cron-outsider.json");

    const outsiderTimer = makeTimerJob({
      id: "timer-outsider-1",
      sessionKey: contactDm,
      origin: "contact",
      makerSessionKey: contactDm,
    });
    await saveCronStore(cronStorePath, { version: 1, jobs: [outsiderTimer] });

    simulateGatewayRestart();
    const reloaded = await loadCronStore(cronStorePath);
    const job = reloaded.jobs[0];
    const delivered: Array<{ origin?: MessageOrigin }> = [];
    const state = createCronServiceState({
      storePath: cronStorePath,
      cronEnabled: true,
      log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      enqueueSystemEvent: () => {},
      requestSentryNow: () => {},
      runIsolatedAgentJob: async () => ({ status: "ok" }),
      deliverSessionInput: async (params) => {
        delivered.push({ origin: params.origin });
        return "accepted";
      },
    });
    await executeJobCore(state, job);
    expect(delivered[0]?.origin).toBe("contact");

    const turn = runSystemDeliveryTurn({
      sessionKey: contactDm,
      idempotencyKey: "timer:timer-outsider-1:1",
      input: {
        kind: "system",
        type: "timer-callback",
        text: "Outsider timer fired",
        origin: delivered[0]?.origin,
      },
    });
    try {
      expect(turn.origin.origin).toBe("contact");
      assertToolsRefused(turn.runId);
    } finally {
      turn.release();
    }
  });

  it("relay laundering (Mai required — green before and after): outsider DM starts turn in X, X messages Y, Y is still refused as outside", async () => {
    const agentXChat = "agent:main:telegram:default:direct:outsider-777";
    const agentYChat = "agent:ops-manager:subagent:a2a-target-y";
    await seedSessionRow("ops-manager", agentYChat, { messageOrigin: "operator" });

    // 1. Outsider DM enters agent X.
    const runX = nextRunId("outsider-x");
    const turnX = withSessionPassOnMark(
      readTurnOrigin({
        sessionKey: agentXChat,
        inputProvenance: { kind: "external_user", sourceChannel: "telegram" },
        senderIsOwner: false,
        messageChannel: "telegram",
      }),
      agentXChat,
    );
    const releaseX = holdRunTurnOrigin(runX, turnX, agentXChat);
    try {
      expect(turnX.origin).toBe("direct");
      assertToolsRefused(runX, "main");

      // 2. X sends team-chat to operator-owned agent Y using standard turnProvenanceStamp.
      const carriedStamp = turnProvenanceStamp(readRunTurnOrigin(runX));
      expect(carriedStamp.origin).toBe("direct");

      // 3. Y receives X's team-chat message and starts a turn: Y MUST stay outside and have tools refused!
      const runY = nextRunId("target-y");
      const turnY = withSessionPassOnMark(
        readTurnOrigin({
          sessionKey: agentYChat,
          inputProvenance: {
            kind: "inter_session",
            sourceSessionKey: agentXChat,
            sourceTool: "teammate",
            ...carriedStamp,
          },
        }),
        agentYChat,
      );
      const releaseY = holdRunTurnOrigin(runY, turnY, agentYChat);
      try {
        expect(turnY.origin).toBe("direct");
        assertToolsRefused(runY, "ops-manager");
      } finally {
        releaseY();
      }
    } finally {
      releaseX();
    }
  });

  async function seedRelayedOutsideTurnInY(suffix: string): Promise<{
    dashboardLead: string;
    agentYChat: string;
    runY: string;
    release: () => void;
  }> {
    const agentXChat = `agent:main:telegram:default:direct:outsider-${suffix}`;
    const dashboardLead = `agent:main:dashboard:op-relay-lead-${suffix}`;
    const agentYChat = `agent:ops-manager:subagent:a2a-target-y-${suffix}`;
    const sessionId = `sess-y-${suffix}`;
    await seedSessionRow("main", dashboardLead, {});
    const yTranscript = await seedSessionRow("ops-manager", agentYChat, {
      sessionId,
      messageOrigin: "operator",
      spawnedBy: dashboardLead,
      lastTurnStart: {
        sessionId,
        turnStartId: `ts-y-direct-${suffix}`,
        origin: "direct",
      },
    });
    writeTranscriptLines(yTranscript, [
      {
        type: "message",
        id: `m-y-direct-${suffix}`,
        message: {
          role: "user",
          content: [{ type: "text", text: "relayed outsider message" }],
          [TURN_START_MESSAGE_FIELD]: `ts-y-direct-${suffix}`,
        },
      },
    ]);

    const runX = nextRunId(`outsider-x-${suffix}`);
    const turnX = withSessionPassOnMark(
      readTurnOrigin({
        sessionKey: agentXChat,
        inputProvenance: { kind: "external_user", sourceChannel: "telegram" },
        senderIsOwner: false,
        messageChannel: "telegram",
      }),
      agentXChat,
    );
    const releaseX = holdRunTurnOrigin(runX, turnX, agentXChat);
    const carriedStamp = turnProvenanceStamp(readRunTurnOrigin(runX));
    const runY = nextRunId(`target-y-${suffix}`);
    const turnY = withSessionPassOnMark(
      readTurnOrigin({
        sessionKey: agentYChat,
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: agentXChat,
          sourceTool: "teammate",
          ...carriedStamp,
        },
      }),
      agentYChat,
    );
    const releaseY = holdRunTurnOrigin(runY, turnY, agentYChat);
    recordSessionLastTurn({
      sessionKey: agentYChat,
      sessionId,
      runId: runY,
      prompt: "relay",
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: agentXChat,
        sourceTool: "teammate",
        ...carriedStamp,
      },
    } as never);
    expect(turnY.origin).toBe("direct");
    assertToolsRefused(runY, "ops-manager");
    return {
      dashboardLead,
      agentYChat,
      runY,
      release: () => {
        releaseY();
        releaseX();
      },
    };
  }

  it("relay laundering via open-wait (red on 74bf0b0, green after): outsider DM -> X -> Y stays outside on self and manager escalation", async () => {
    const { dashboardLead, agentYChat, runY, release } = await seedRelayedOutsideTurnInY("openwait");
    release();

    const openWaitDeliveries: DeliverSessionInputParams[] = [];
    for (const marks of [new Map(), new Map([[71, { toldAt: 4_000, escalatedAt: null }]])]) {
      await checkOpenWaitsAtRunEnd(
        {
          sessionKey: agentYChat,
          row: { spawnedBy: dashboardLead, label: "y-worker" },
          runStartedAt: 5_000,
          runId: runY,
        },
        {
          now: () => 10_000,
          readOpenWaits: () => [
            {
              entryId: 71,
              sessionKey: agentYChat,
              taskId: "T-relay-open",
              status: "waiting",
              headline: "outsider open wait",
              note: "w",
              waitsOn: null,
              at: 2_000,
              project: null,
            },
          ],
          liveness: () => ({ alive: false, why: "unnamed" }),
          readMarks: () => marks,
          markTold: async () => {},
          markEscalated: async () => {},
          pendingWork: async () => [],
          readRow: () => ({}),
          deliver: async (params) => {
            openWaitDeliveries.push(params);
          },
          resolveOrigin: async ({ sessionKey, sourceSessionKeys, runId }) =>
            runtimeNoticeOriginForSession({ sessionKey, sourceSessionKeys, ...(runId ? { runId } : {}) }),
        },
      );
    }
    expect(openWaitDeliveries).toHaveLength(2);
    for (const delivery of openWaitDeliveries) {
      const turn = runSystemDeliveryTurn(delivery);
      try {
        expect(turn.origin.origin, `open-wait to ${delivery.sessionKey} must not launder to operator`).toBe("direct");
        assertToolsRefused(turn.runId, delivery.sessionKey === agentYChat ? "ops-manager" : "main");
      } finally {
        turn.release();
      }
    }
  });

  it("relay laundering via stale-wait (red on 74bf0b0, green after): outsider DM -> X -> Y stays outside before and after restart", async () => {
    const { dashboardLead, agentYChat, release } = await seedRelayedOutsideTurnInY("stalewait");
    release();

    for (const phase of ["before-restart", "after-restart"] as const) {
      if (phase === "after-restart") {
        simulateGatewayRestart();
      }
      expect(runtimeNoticeOriginForSession({ sessionKey: agentYChat }).origin).toBe("direct");
      const staleDeliveries: DeliverSessionInputParams[] = [];
      await sweepStaleJournalWaits({
        now: () => 20_000_000,
        readAgedWaits: () => [
          {
            entryId: phase === "before-restart" ? 81 : 82,
            who: "y-worker",
            sessionKey: agentYChat,
            managerKey: dashboardLead,
            rootKey: dashboardLead,
            taskId: "T-relay-stale",
            status: "waiting",
            headline: "outsider stale wait",
            note: "w",
            waitsOn: { kind: "task", ref: "T-other" },
            at: 1_000,
            project: null,
          },
        ],
        readSession: (key) => ({
          canonicalKey: key,
          row: key === agentYChat ? { spawnedBy: dashboardLead, label: "y-worker" } : {},
          trashed: false,
        }),
        deliver: async (params) => {
          staleDeliveries.push(params);
        },
        markFlagged: async () => {},
        resolveOrigin: async ({ sessionKey, sourceSessionKeys }) =>
          runtimeNoticeOriginForSession({ sessionKey, sourceSessionKeys }),
      });
      expect(staleDeliveries.length).toBeGreaterThanOrEqual(1);
      for (const delivery of staleDeliveries) {
        const turn = runSystemDeliveryTurn(delivery);
        try {
          expect(turn.origin.origin, `stale-wait ${phase} to ${delivery.sessionKey}`).toBe("direct");
          assertToolsRefused(turn.runId, delivery.sessionKey === agentYChat ? "ops-manager" : "main");
        } finally {
          turn.release();
        }
      }
    }
  });

  it("relay laundering via journal time wake across restart (red on 74bf0b0, green after): outsider DM -> X -> Y stays outside through wake-ledger reload", async () => {
    const { dashboardLead, agentYChat, runY, release } = await seedRelayedOutsideTurnInY("timewake");
    const dueAtMs = 1_700_000_120_000;
    const dueAtIso = new Date(dueAtMs).toISOString();
    const journalDeps: JournalServiceDeps = {
      store: {
        append: async () => ({ id: 901, at: dueAtMs - 60_000, duplicate: false }),
        appendRuntime: async () => true,
        query: () => ({ entries: [], nextCursor: null }),
      } as never,
      now: () => dueAtMs - 60_000,
      identify: (sessionKey) => ({
        sessionKey,
        who: "y-worker",
        managerKey: dashboardLead,
        rootKey: dashboardLead,
        role: "worker",
        teams: [],
        arc: null,
        project: "default",
      }),
      branch: () => ({ sessionKeys: [agentYChat], truncated: false }),
      findProject: () => null,
      afterAppend: async (entry, written, context) => {
        const wakeDeps = gatewayJournalWriteWakeDeps();
        await notifyJournalWriteWaiters(
          entry,
          written,
          {
            ...wakeDeps,
            cancelSupersededTimeWaits: () => {},
            previousTaskStatus: () => null,
          },
          context,
        );
      },
    };
    await createJournalTool({ sessionKey: agentYChat, runId: runY }, () => journalDeps).execute("call-1", {
      action: "write",
      kind: "status",
      scale: "task",
      urgency: "routine",
      status: "waiting",
      taskId: "T-relay-time",
      headline: "outsider-chosen headline",
      note: "waiting on time",
      waitsOn: { kind: "time", ref: dueAtIso },
    });
    release();

    // Restart and even record a later operator turn on Y: the time wake persisted the writing turn's "direct" origin.
    simulateGatewayRestart();
    recordSessionLastTurn({
      sessionKey: agentYChat,
      sessionId: "sess-y-timewake",
      runId: nextRunId("later-op"),
      prompt: "later clean operator turn",
      inputProvenance: { kind: "external_user", origin: "operator" },
    } as never);
    const rawLedger = JSON.parse(fs.readFileSync(path.join(tmpDir, "wake-ledger.json"), "utf8")) as Array<
      Record<string, unknown>
    >;
    expect(rawLedger).toHaveLength(1);
    const handler = createJournalWaitWakeHandler({
      now: () => dueAtMs + 1_000,
      readOpenWait: () => ({
        entryId: 901,
        sessionKey: agentYChat,
        taskId: "T-relay-time",
        status: "waiting",
        headline: "outsider-chosen headline",
        note: "waiting on time",
        waitsOn: { kind: "time", ref: dueAtIso },
        at: dueAtMs - 60_000,
        project: null,
      }),
      isSessionLive: () => true,
      resolveOrigin: async ({ sessionKey, origin, originRecorded }) => {
        const resolved = originRecorded
          ? narrowNoticeOriginForSession({ sessionKey, ...(origin ? { origin } : {}) })
          : runtimeNoticeOriginForSession({ sessionKey });
        return { ...(resolved.origin ? { origin: resolved.origin } : {}), originRecorded: true as const };
      },
    });
    const action = await handler.reload(rawLedger[0] as never);
    expect(action.action).toBe("deliver");
    if (action.action === "deliver") {
      const wakeTurn = runSystemDeliveryTurn({
        sessionKey: agentYChat,
        idempotencyKey: "wait-ended:901",
        input: {
          kind: "system",
          type: action.wake.type,
          text: action.wake.text,
          ...(action.wake.origin ? { origin: action.wake.origin } : {}),
          ...(action.wake.data ? { data: action.wake.data } : {}),
        },
      });
      try {
        expect(wakeTurn.origin.origin).toBe("direct");
        assertToolsRefused(wakeTurn.runId, "ops-manager");
      } finally {
        wakeTurn.release();
      }
    }
  });

  it("pins scheduleTimeWait writingOrigin on its own (M2): outside write stays direct even when session lastTurn is already operator", async () => {
    const dashboardLead = "agent:main:dashboard:op-pin-m2-lead";
    const agentYChat = "agent:ops-manager:subagent:a2a-target-y-pin-m2";
    const sessionId = "sess-y-pin-m2";
    await seedSessionRow("main", dashboardLead, {});
    const yTranscript = await seedSessionRow("ops-manager", agentYChat, {
      sessionId,
      messageOrigin: "operator",
      spawnedBy: dashboardLead,
      lastTurnStart: {
        sessionId,
        turnStartId: "ts-y-m2-op",
        origin: "operator",
      },
    });
    writeTranscriptLines(yTranscript, [
      {
        type: "message",
        id: "m-y-m2-op",
        message: {
          role: "user",
          content: [{ type: "text", text: "operator turn" }],
          [TURN_START_MESSAGE_FIELD]: "ts-y-m2-op",
        },
      },
    ]);
    // Session's lastTurn is operator (so last-turn narrowing alone would return "operator").
    recordSessionLastTurn({
      sessionKey: agentYChat,
      sessionId,
      runId: nextRunId("op-last-m2"),
      prompt: "operator prompt",
      inputProvenance: { kind: "external_user", origin: "operator" },
    } as never);
    expect(runtimeNoticeOriginForSession({ sessionKey: agentYChat }).origin).toBe("operator");

    // An outside writing run (or MCP write with turnOrigin: direct) writes a journal time wait while lastTurn is operator.
    const outsideRun = nextRunId("outside-write-m2");
    const releaseOutside = holdRunTurnOrigin(outsideRun, { origin: "direct", passedOn: true }, agentYChat);
    const dueAtMs = 1_700_000_180_000;
    const dueAtIso = new Date(dueAtMs).toISOString();
    const journalDeps: JournalServiceDeps = {
      store: {
        append: async () => ({ id: 951, at: dueAtMs - 60_000, duplicate: false }),
        appendRuntime: async () => true,
        query: () => ({ entries: [], nextCursor: null }),
      } as never,
      now: () => dueAtMs - 60_000,
      identify: (sessionKey) => ({
        sessionKey,
        who: "y-worker",
        managerKey: dashboardLead,
        rootKey: dashboardLead,
        role: "worker",
        teams: [],
        arc: null,
        project: "default",
      }),
      branch: () => ({ sessionKeys: [agentYChat], truncated: false }),
      findProject: () => null,
      afterAppend: async (entry, written, context) => {
        const wakeDeps = gatewayJournalWriteWakeDeps();
        await notifyJournalWriteWaiters(
          entry,
          written,
          {
            ...wakeDeps,
            cancelSupersededTimeWaits: () => {},
            previousTaskStatus: () => null,
          },
          context,
        );
      },
    };
    try {
      await createJournalTool({ sessionKey: agentYChat, runId: outsideRun }, () => journalDeps).execute("call-m2", {
        action: "write",
        kind: "status",
        scale: "task",
        urgency: "routine",
        status: "waiting",
        taskId: "T-pin-m2",
        headline: "outside-written wait",
        note: "waiting on time",
        waitsOn: { kind: "time", ref: dueAtIso },
      });
    } finally {
      releaseOutside();
    }

    // Even across a gateway restart while lastTurnStart on disk is "operator", the persisted wake stays "direct".
    simulateGatewayRestart();
    const rawLedger = JSON.parse(fs.readFileSync(path.join(tmpDir, "wake-ledger.json"), "utf8")) as Array<
      Record<string, unknown>
    >;
    expect(rawLedger).toHaveLength(1);
    const handler = createJournalWaitWakeHandler({
      now: () => dueAtMs + 1_000,
      readOpenWait: () => ({
        entryId: 951,
        sessionKey: agentYChat,
        taskId: "T-pin-m2",
        status: "waiting",
        headline: "outside-written wait",
        note: "waiting on time",
        waitsOn: { kind: "time", ref: dueAtIso },
        at: dueAtMs - 60_000,
        project: null,
      }),
      isSessionLive: () => true,
      resolveOrigin: async ({ sessionKey, origin, originRecorded }) => {
        const resolved = originRecorded
          ? narrowNoticeOriginForSession({ sessionKey, ...(origin ? { origin } : {}) })
          : runtimeNoticeOriginForSession({ sessionKey });
        return { ...(resolved.origin ? { origin: resolved.origin } : {}), originRecorded: true as const };
      },
    });
    const action = await handler.reload(rawLedger[0] as never);
    expect(action.action).toBe("deliver");
    if (action.action === "deliver") {
      const wakeTurn = runSystemDeliveryTurn({
        sessionKey: agentYChat,
        idempotencyKey: "wait-ended:951",
        input: {
          kind: "system",
          type: action.wake.type,
          text: action.wake.text,
          ...(action.wake.origin ? { origin: action.wake.origin } : {}),
          ...(action.wake.data ? { data: action.wake.data } : {}),
        },
      });
      try {
        expect(wakeTurn.origin.origin).toBe("direct");
        assertToolsRefused(wakeTurn.runId, "ops-manager");
      } finally {
        wakeTurn.release();
      }
    }
  });

  it("pins open-wait runId narrowing on its own (M3): ended outside run stays direct even when session lastTurn is already operator", async () => {
    const dashboardLead = "agent:main:dashboard:op-pin-m3-lead";
    const agentYChat = "agent:ops-manager:subagent:a2a-target-y-pin-m3";
    const sessionId = "sess-y-pin-m3";
    await seedSessionRow("main", dashboardLead, {});
    const yTranscript = await seedSessionRow("ops-manager", agentYChat, {
      sessionId,
      messageOrigin: "operator",
      spawnedBy: dashboardLead,
      lastTurnStart: {
        sessionId,
        turnStartId: "ts-y-m3-op",
        origin: "operator",
      },
    });
    writeTranscriptLines(yTranscript, [
      {
        type: "message",
        id: "m-y-m3-op",
        message: {
          role: "user",
          content: [{ type: "text", text: "operator turn" }],
          [TURN_START_MESSAGE_FIELD]: "ts-y-m3-op",
        },
      },
    ]);
    // Session's lastTurn is operator (so last-turn narrowing alone would return "operator").
    recordSessionLastTurn({
      sessionKey: agentYChat,
      sessionId,
      runId: nextRunId("op-last-m3"),
      prompt: "operator prompt",
      inputProvenance: { kind: "external_user", origin: "operator" },
    } as never);
    expect(runtimeNoticeOriginForSession({ sessionKey: agentYChat }).origin).toBe("operator");

    // Ended outside run sits in endedTurnOrigins while lastTurn is operator.
    const outsideEndedRun = nextRunId("outside-end-m3");
    const releaseOutside = holdRunTurnOrigin(outsideEndedRun, { origin: "direct", passedOn: true }, agentYChat);
    releaseOutside();

    const defaultResolveOrigin = gatewayOpenWaitDeps().resolveOrigin;
    const openWaitDeliveries: DeliverSessionInputParams[] = [];
    for (const marks of [new Map(), new Map([[961, { toldAt: 4_000, escalatedAt: null }]])]) {
      await checkOpenWaitsAtRunEnd(
        {
          sessionKey: agentYChat,
          row: { spawnedBy: dashboardLead, label: "y-worker" },
          runStartedAt: 5_000,
          runId: outsideEndedRun,
        },
        {
          now: () => 10_000,
          readOpenWaits: () => [
            {
              entryId: 961,
              sessionKey: agentYChat,
              taskId: "T-pin-m3",
              status: "waiting",
              headline: "open wait",
              note: "w",
              waitsOn: null,
              at: 2_000,
              project: null,
            },
          ],
          liveness: () => ({ alive: false, why: "unnamed" }),
          readMarks: () => marks,
          markTold: async () => {},
          markEscalated: async () => {},
          pendingWork: async () => [],
          readRow: () => ({}),
          deliver: async (params) => {
            openWaitDeliveries.push(params);
          },
          resolveOrigin: defaultResolveOrigin,
        },
      );
    }
    expect(openWaitDeliveries).toHaveLength(2);
    for (const delivery of openWaitDeliveries) {
      const turn = runSystemDeliveryTurn(delivery);
      try {
        expect(turn.origin.origin, `open-wait to ${delivery.sessionKey} must narrow by runId`).toBe("direct");
        assertToolsRefused(turn.runId, delivery.sessionKey === agentYChat ? "ops-manager" : "main");
      } finally {
        turn.release();
      }
    }
  });
});
