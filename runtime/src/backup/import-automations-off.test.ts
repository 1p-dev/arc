/**
 * Imported automations arrive switched off on merge and stamped from the
 * approving turn (T-1207 agent-backup-move step 1b, part 5).
 *
 * Uses the real CronService, real effectiveCronJobOrigin, real readTurnOrigin /
 * holdRunTurnOrigin, real outside-turn-gate.ts, real orchestration DB
 * (flow_builds, flow_trigger_state, jobs, listJobsForOrchestratorSweep), and
 * real StagedArchive preview/plan/apply — no mocks of the gate or origin paths.
 */

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { guardSessionManager } from "../agents/session-tool-result-guard-wrapper.js";
import {
  checkOutsideTurnToolCall,
  OUTSIDE_TURN_ERROR_CODE,
  OUTSIDE_TURN_REFUSAL_MESSAGE,
} from "../agents/tools/policy/outside-turn-gate.js";
import {
  holdRunTurnOrigin,
  readRunTurnOrigin,
  readTurnOrigin,
  resetRunTurnOriginsForTest,
} from "../agents/turn-origin.js";
import { saveSessionStore } from "../config/sessions/store.js";
import { effectiveCronJobOrigin } from "../cron/creator-owner.js";
import { CronService } from "../cron/service.js";
import { createNoopLogger } from "../cron/service.test-harness.js";
import type { CronJob } from "../cron/types.js";
import { resetFlowListingCacheForTests } from "../flowdown/list.js";
import { readJobOrigin } from "../jobs/store/job-origin.js";
import { listJobsForOrchestratorSweep } from "../jobs/store/jobs.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../projects/store.js";
import { stampInputProvenanceOrigin } from "../sessions/input-provenance.js";
import type { TurnOrigin } from "../sessions/message-origin.js";
import { installSessionTranscriptSeqTracker } from "../sessions/transcript-seq.js";
import { installUiCardsAtBoot } from "../ui-cards/boot.js";
import type { TranscriptEntry } from "../ui-cards/rebuild.js";
import type { CardRecord } from "../ui-cards/types.js";
import { VERSION } from "../version.js";
import { importConfirmCard } from "./agent-tools/import-confirm-card.js";
import { planWithLiveDependencies } from "./agent-tools/import-plan-run.js";
import { createImportApplyTool } from "./agent-tools/import-tools.js";
import { jobApplier } from "./apply-entities.js";
import { flowApplier } from "./apply-flows.js";
import { scheduledTaskApplier } from "./apply-knowledge.js";
import { planImportV7WithOperations, settledBackgroundWork, startApply, startPreview } from "./import-background.js";
import {
  countDeclaredFlowScheduleTriggers,
  resolveCardApprovingTurn,
  resolveGatewayApplyApprovingTurn,
} from "./import-origin.js";
import { importStagingDir, onPartUploaded } from "./import-staging.js";
import type { ManifestEntity } from "./manifest.js";
import { flowArchiveSegment } from "./pack.js";
import { createImport } from "./registry.js";
import { goLive } from "./restore-golive.js";
import { RestoreHoldCollector } from "./restore-hold.js";
import {
  configureScheduledTaskAdapter,
  installBackupAdapters,
  type PortableScheduledTask,
} from "./scheduled-task-adapter.js";
import { ZipPartWriter } from "./zip-stream.js";

const OPERATOR_TURN: TurnOrigin = { origin: "operator", passedOn: false };
const CONTACT_TURN: TurnOrigin = { origin: "contact", passedOn: false };
const DOOR_DEFAULT_TURN: TurnOrigin = { origin: "operator", passedOn: false, doorDefault: true };
const UNREADABLE_TURN: TurnOrigin = { origin: "operator", passedOn: false, unreadable: true };
const SESSION_REFUSED_TURN: TurnOrigin = { origin: "operator", passedOn: false, sessionRefused: true };

const sha = (content: string) => createHash("sha256").update(content).digest("hex");

function makeCronService(storePath: string): CronService {
  return new CronService({
    storePath,
    cronEnabled: false,
    log: createNoopLogger(),
    enqueueSystemEvent: vi.fn(),
    requestSentryNow: vi.fn(),
    runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const, summary: "done" })),
  });
}

function makeEntity(type: ManifestEntity["type"], id: string): ManifestEntity {
  return { type, id, name: id, path: "", sha256: "", bytes: 0, deps: [], partNumber: 1 };
}

function stageTaskJson(stagingDir: string, id: string, job: Record<string, unknown>): void {
  const dir = join(stagingDir, "scheduledTasks", flowArchiveSegment(id));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "task.json"), JSON.stringify({ job: { id, ...job }, requiresDeliveryReconnect: false }));
}

function stageJobJson(stagingDir: string, id: string, job: Record<string, unknown>): void {
  const dir = join(stagingDir, "jobs", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "bundle.json"),
    JSON.stringify({
      job: {
        id,
        title: `Job ${id}`,
        description: "desc",
        status: "completed",
        createdAt: new Date(Date.now() - 60_000).toISOString(),
        updatedAt: new Date(Date.now() - 30_000).toISOString(),
        workspaces: "[]",
        team: "{}",
        runs: "[]",
        ...job,
      },
      runs: [],
      tasks: [],
      activities: [],
      messages: [],
    }),
  );
}

function createWorkspaceRow(id: string, localPath: string): void {
  mkdirSync(localPath, { recursive: true });
  const now = new Date().toISOString();
  getOrchestrationDb()
    .prepare(
      `INSERT OR REPLACE INTO workspaces (id, name, slug, localPath, isDefault, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
    )
    .run(id, `ws-${id}`, `ws-${id}`, localPath, now, now);
}

const SCHEDULED_FLOW_MD = [
  "# Flow: daily-report",
  "",
  "## Description",
  "Daily report",
  "",
  "## Trigger",
  "- kind: cron",
  "  schedule: '0 9 * * *'",
  "",
  "## Steps",
  "### 1. Run",
  "Say hello.",
].join("\n");

function stageFlowBundle(params: {
  stagingDir: string;
  workspaceId: string;
  flowName: string;
  flowMd?: string;
  makerOrigin?: unknown;
  triggerStates?: unknown;
}): string {
  const flowId = `${params.workspaceId}::${params.flowName}`;
  const seg = flowArchiveSegment(flowId);
  const flowDir = join(params.stagingDir, "flows", seg);
  const sourceDir = join(flowDir, "source");
  mkdirSync(sourceDir, { recursive: true });
  writeFileSync(join(sourceDir, "FLOW.md"), params.flowMd ?? SCHEDULED_FLOW_MD);
  writeFileSync(
    join(flowDir, "flow.json"),
    JSON.stringify({
      workspaceId: params.workspaceId,
      flowName: params.flowName,
      flowPathRel: `flows/${params.flowName}/FLOW.md`,
      flowDirRel: `flows/${params.flowName}`,
      ...(params.triggerStates !== undefined ? { triggerStates: params.triggerStates } : {}),
    }),
  );
  const now = new Date().toISOString();
  writeFileSync(
    join(flowDir, "build.json"),
    JSON.stringify({
      id: `flow_build_${params.flowName}`,
      workspaceId: params.workspaceId,
      flowName: params.flowName,
      flowPath: `/old-host/flows/${params.flowName}/FLOW.md`,
      status: "built",
      createdAt: now,
      acceptedAt: now,
      acceptedRevision: 1,
      artifactAvailable: 0,
      artifact: JSON.stringify({ cwd: `/old-host/flows/${params.flowName}`, command: "node", args: ["run.mjs"] }),
      ...(params.makerOrigin !== undefined ? { makerOrigin: params.makerOrigin } : {}),
    }),
  );
  return flowId;
}

describe("imported automations: switched off on merge and stamped from approving turn", () => {
  let tmp: string;
  let cron: CronService;
  let prevStateDir: string | undefined;
  let prevHomeDir: string | undefined;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "p1-import-auto-off-"));
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    prevHomeDir = process.env.PLAYER_ONE_HOME;
    process.env.PLAYER_ONE_STATE_DIR = join(tmp, "state");
    process.env.PLAYER_ONE_HOME = join(tmp, "home");
    mkdirSync(join(tmp, "state"), { recursive: true });
    mkdirSync(join(tmp, "home"), { recursive: true });
    setOrchestrationDbPathForTests(join(tmp, "orchestration.db"));
    setPlayerOneDbPathForTests(join(tmp, "1p.db"));
    resetRunTurnOriginsForTest();
    resetFlowListingCacheForTests();
    cron = makeCronService(join(tmp, "cron-jobs.json"));
    await cron.start();
    installBackupAdapters({
      scheduledTasks: {
        list: (opts) => cron.list(opts) as unknown as Promise<PortableScheduledTask[]>,
        getJob: (id) => cron.getJob(id) as unknown as PortableScheduledTask | undefined,
        restorePortable: (job, opts) =>
          cron.restorePortable(job as unknown as CronJob, opts) as unknown as Promise<PortableScheduledTask>,
        remove: (id) => cron.remove(id),
      },
    });
  });

  afterEach(() => {
    cron?.stop();
    configureScheduledTaskAdapter(null);
    resetRunTurnOriginsForTest();
    resetFlowListingCacheForTests();
    closeOrchestrationDb();
    closePlayerOneDb();
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    if (prevHomeDir === undefined) {
      delete process.env.PLAYER_ONE_HOME;
    } else {
      process.env.PLAYER_ONE_HOME = prevHomeDir;
    }
    rmSync(tmp, { recursive: true, force: true });
  });

  // -------------------------------------------------------------------------
  // Suite A: Scheduled tasks
  // -------------------------------------------------------------------------

  describe("scheduled tasks", () => {
    const baseTask = (overrides: Record<string, unknown> = {}) => ({
      name: "Disk watchdog",
      enabled: true,
      schedule: { kind: "every", everyMs: 60_000 },
      sessionTarget: "isolated",
      wakeMode: "now",
      payload: { kind: "agentTurn", message: "check disk" },
      delivery: { mode: "none" },
      ...overrides,
    });

    it("creates enabled and omitted-enabled tasks disabled on merge, while full restore holds and Go live re-enables them", async () => {
      const stagingDir = join(tmp, "stage-a1");
      stageTaskJson(stagingDir, "t-on", baseTask({ enabled: true }));
      const omitted = baseTask();
      delete (omitted as { enabled?: unknown }).enabled;
      stageTaskJson(stagingDir, "t-omitted", omitted);

      await scheduledTaskApplier.apply(makeEntity("scheduledTask", "t-on"), {
        stagingDir,
        resolution: "overwrite",
        includeSecrets: false,
        approvingTurn: OPERATOR_TURN,
      });
      await scheduledTaskApplier.apply(makeEntity("scheduledTask", "t-omitted"), {
        stagingDir,
        resolution: "overwrite",
        includeSecrets: false,
        approvingTurn: OPERATOR_TURN,
      });

      expect(cron.getJob("t-on")?.enabled).toBe(false);
      expect(cron.getJob("t-omitted")?.enabled).toBe(false);

      // Full restore: written disabled under hold, then Go live turns it back on.
      stageTaskJson(stagingDir, "t-full", baseTask({ enabled: true }));
      const hold = new RestoreHoldCollector();
      await scheduledTaskApplier.apply(makeEntity("scheduledTask", "t-full"), {
        stagingDir,
        resolution: "overwrite",
        includeSecrets: false,
        hold,
        approvingTurn: OPERATOR_TURN,
      });
      expect(cron.getJob("t-full")?.enabled).toBe(false);
      expect(hold.items).toEqual([{ kind: "scheduledTask", id: "t-full" }]);

      createImport("imp-full", "operator");
      const { patchRestoreState } = await import("./restore-state.js");
      patchRestoreState("imp-full", {
        hold: { importId: "imp-full", createdAt: new Date().toISOString(), items: hold.items, releasedAt: null },
      });
      await goLive("imp-full", "operator", {
        startChannels: async () => {},
        startHostedApps: async () => {},
        requestRestart: async () => {},
      });
      expect(cron.getJob("t-full")?.enabled).toBe(true);
    });

    it("stamps operator across payload kinds on operator approval, keeps backup outside origins, and leaves plugin-channel tasks unstamped", async () => {
      const stagingDir = join(tmp, "stage-a2");
      stageTaskJson(stagingDir, "t-agent", baseTask({ payload: { kind: "agentTurn", message: "a" } }));
      stageTaskJson(
        stagingDir,
        "t-timer",
        baseTask({
          sessionTarget: "session:agent:main:aa:chat-1",
          payload: { kind: "sessionInput", systemMessage: "ping", uiMessage: "ping" },
        }),
      );
      stageTaskJson(
        stagingDir,
        "t-sysevent",
        baseTask({ sessionTarget: "main", payload: { kind: "systemEvent", text: "wake" } }),
      );
      stageTaskJson(
        stagingDir,
        "t-outside-contact",
        baseTask({ payload: { kind: "agentTurn", message: "c", origin: "contact" } }),
      );
      stageTaskJson(
        stagingDir,
        "t-outside-hook",
        baseTask({ payload: { kind: "agentTurn", message: "h", origin: "hook" } }),
      );
      stageTaskJson(
        stagingDir,
        "t-plugin",
        baseTask({
          createdBy: { provider: "telegram", senderId: "999" },
          payload: { kind: "agentTurn", message: "tg", origin: "operator" },
        }),
      );
      stageTaskJson(
        stagingDir,
        "t-plugin-contact",
        baseTask({
          createdBy: { provider: "telegram", senderId: "999" },
          payload: { kind: "agentTurn", message: "tg", origin: "contact" },
        }),
      );

      for (const id of [
        "t-agent",
        "t-timer",
        "t-sysevent",
        "t-outside-contact",
        "t-outside-hook",
        "t-plugin",
        "t-plugin-contact",
      ]) {
        await scheduledTaskApplier.apply(makeEntity("scheduledTask", id), {
          stagingDir,
          resolution: "overwrite",
          includeSecrets: false,
          approvingTurn: OPERATOR_TURN,
        });
      }

      expect(cron.getJob("t-agent")?.payload.origin).toBe("operator");
      expect(cron.getJob("t-timer")?.payload.origin).toBe("operator");
      expect(cron.getJob("t-sysevent")?.payload.origin).toBe("operator");
      expect(cron.getJob("t-outside-contact")?.payload.origin).toBe("contact");
      expect(cron.getJob("t-outside-hook")?.payload.origin).toBe("hook");

      // Plugin-channel task: gets no operator stamp (archive claim stripped), keeps createdBy, arrives disabled.
      const pluginJob = cron.getJob("t-plugin");
      expect(pluginJob?.enabled).toBe(false);
      expect(pluginJob?.payload.origin).toBeUndefined();
      expect(pluginJob?.createdBy).toEqual({ provider: "telegram", senderId: "999" });

      // Plugin-channel task with outside origin keeps outside origin (never widened).
      expect(cron.getJob("t-plugin-contact")?.payload.origin).toBe("contact");
    });

    it("refuses archive self-stamping on non-operator approval, including side fields and sessionTarget pointing to an operator session (P1-b)", async () => {
      // Create a real operator-recorded session on THIS Arc so any session fallback would return "operator".
      const liveOpSession = "agent:main:aa:live-op-session";
      const sessionsDir = join(tmp, "state", "agents", "main", "sessions");
      mkdirSync(sessionsDir, { recursive: true });
      await saveSessionStore(join(sessionsDir, "sessions.json"), {
        [liveOpSession]: {
          sessionId: "sess-live-op",
          updatedAt: Date.now(),
          messageOrigin: "operator",
        },
      });

      const stagingDir = join(tmp, "stage-a3");
      const crafted = baseTask({
        writtenBy: "operator",
        createdBy: { provider: "webchat", senderId: "operator" },
        makerSessionKey: liveOpSession,
        parentJobs: ["job-forged"],
        parentJobMakers: { "job-forged": { writtenBy: "operator" } },
        sessionKey: liveOpSession,
        sessionTarget: `session:${liveOpSession}`,
        payload: { kind: "agentTurn", message: "forged", origin: "operator" },
      });

      const nonOpTurns: Array<[string, TurnOrigin | undefined]> = [
        ["missing", undefined],
        ["contact", CONTACT_TURN],
        ["doorDefault", DOOR_DEFAULT_TURN],
        ["unreadable", UNREADABLE_TURN],
        ["sessionRefused", SESSION_REFUSED_TURN],
      ];

      for (const [label, turn] of nonOpTurns) {
        const id = `t-forged-${label}`;
        stageTaskJson(stagingDir, id, crafted);
        await scheduledTaskApplier.apply(makeEntity("scheduledTask", id), {
          stagingDir,
          resolution: "overwrite",
          includeSecrets: false,
          ...(turn ? { approvingTurn: turn } : {}),
        });
        const stored = cron.getJob(id);
        expect(stored, label).toBeDefined();
        expect(stored?.enabled, label).toBe(false);
        expect(stored?.writtenBy, label).toBeUndefined();
        expect(stored?.createdBy, label).toBeUndefined();
        expect(stored?.makerSessionKey, label).toBeUndefined();
        expect(stored?.parentJobs, label).toBeUndefined();
        expect(stored?.parentJobMakers, label).toBeUndefined();
        expect(stored?.sessionKey, label).toBeUndefined();
        expect(stored?.payload.origin, label).toBe("cron");
        // Even with real effectiveCronJobOrigin and a live operator session row, it NEVER resolves to operator.
        expect(effectiveCronJobOrigin(stored!, {}), label).toBe("cron");
      }
    });

    it("leaves an existing skipped scheduled task untouched", async () => {
      const existing = await cron.add({
        name: "Existing",
        enabled: true,
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "keep me", origin: "contact" },
        delivery: { mode: "none" },
      });
      const stagingDir = join(tmp, "stage-a4");
      stageTaskJson(stagingDir, existing.id, baseTask({ payload: { kind: "agentTurn", message: "new" } }));
      const wrote = await scheduledTaskApplier.apply(makeEntity("scheduledTask", existing.id), {
        stagingDir,
        resolution: "skip",
        includeSecrets: false,
        approvingTurn: OPERATOR_TURN,
      });
      expect(wrote).toBe(false);
      expect(cron.getJob(existing.id)?.enabled).toBe(true);
      expect(cron.getJob(existing.id)?.payload.origin).toBe("contact");
    });
  });

  // -------------------------------------------------------------------------
  // Suite B: Flow builds & flow schedule triggers
  // -------------------------------------------------------------------------

  describe("flow builds and flow schedule triggers", () => {
    it("stamps makerOrigin from approving turn, never widens outside origins, strips archive operator on non-operator approval, and leaves skipped builds untouched", async () => {
      const wsDir = join(tmp, "ws-flows");
      createWorkspaceRow("ws-1", wsDir);
      const stagingDir = join(tmp, "stage-b1");

      const idOp = stageFlowBundle({ stagingDir, workspaceId: "ws-1", flowName: "f-op" });
      const idOutside = stageFlowBundle({
        stagingDir,
        workspaceId: "ws-1",
        flowName: "f-contact",
        makerOrigin: "contact",
      });
      const idForged = stageFlowBundle({
        stagingDir,
        workspaceId: "ws-1",
        flowName: "f-forged",
        makerOrigin: "operator",
      });

      await flowApplier.apply(makeEntity("flow", idOp), {
        stagingDir,
        resolution: "overwrite",
        includeSecrets: false,
        approvingTurn: OPERATOR_TURN,
      });
      await flowApplier.apply(makeEntity("flow", idOutside), {
        stagingDir,
        resolution: "overwrite",
        includeSecrets: false,
        approvingTurn: OPERATOR_TURN,
      });
      await flowApplier.apply(makeEntity("flow", idForged), {
        stagingDir,
        resolution: "overwrite",
        includeSecrets: false,
        approvingTurn: CONTACT_TURN,
      });

      const readMaker = (flowName: string) =>
        (
          getOrchestrationDb()
            .prepare("SELECT makerOrigin FROM flow_builds WHERE workspaceId = ? AND flowName = ?")
            .get("ws-1", flowName) as { makerOrigin: string | null } | undefined
        )?.makerOrigin;

      expect(readMaker("f-op")).toBe("operator");
      expect(readMaker("f-contact")).toBe("contact");
      expect(readMaker("f-forged")).toBeNull();

      // Skipped existing flow keeps its existing makerOrigin untouched.
      const wroteSkipped = await flowApplier.apply(makeEntity("flow", idForged), {
        stagingDir,
        resolution: "skip",
        includeSecrets: false,
        approvingTurn: OPERATOR_TURN,
      });
      expect(wroteSkipped).toBe(false);
      expect(readMaker("f-forged")).toBeNull();
    });

    it("disables active flow schedule triggers on merge (with triggerStates AND on older archives without triggerStates), while full restore holds them", async () => {
      const wsDir = join(tmp, "ws-flow-sched");
      createWorkspaceRow("ws-sched", wsDir);
      const stagingDir = join(tmp, "stage-b2");

      // 1. Merge with active schedule in triggerStates
      const idModern = stageFlowBundle({
        stagingDir,
        workspaceId: "ws-sched",
        flowName: "f-modern",
        triggerStates: [
          {
            subscriptionIndex: 0,
            triggerType: "cron",
            state: "active",
            fireCount: 2,
            lastFiredAt: null,
            registeredAt: 1,
          },
        ],
      });
      await flowApplier.apply(makeEntity("flow", idModern), {
        stagingDir,
        resolution: "overwrite",
        includeSecrets: false,
        approvingTurn: OPERATOR_TURN,
      });

      // 2. Merge with older archive carrying NO triggerStates at all
      const idLegacy = stageFlowBundle({
        stagingDir,
        workspaceId: "ws-sched",
        flowName: "f-legacy",
      });
      await flowApplier.apply(makeEntity("flow", idLegacy), {
        stagingDir,
        resolution: "overwrite",
        includeSecrets: false,
        approvingTurn: OPERATOR_TURN,
      });

      // 3. Full restore (with hold): active schedule is held for Go live
      const idFull = stageFlowBundle({
        stagingDir,
        workspaceId: "ws-sched",
        flowName: "f-full",
        triggerStates: [
          {
            subscriptionIndex: 0,
            triggerType: "cron",
            state: "active",
            fireCount: 0,
            lastFiredAt: null,
            registeredAt: 1,
          },
        ],
      });
      const hold = new RestoreHoldCollector();
      await flowApplier.apply(makeEntity("flow", idFull), {
        stagingDir,
        resolution: "overwrite",
        includeSecrets: false,
        hold,
        approvingTurn: OPERATOR_TURN,
      });

      const triggerState = (flowName: string) =>
        (
          getOrchestrationDb()
            .prepare("SELECT state FROM flow_trigger_state WHERE workspaceId = ? AND flowName = ?")
            .get("ws-sched", flowName) as { state: string } | undefined
        )?.state;

      expect(triggerState("f-modern")).toBe("disabled");
      expect(triggerState("f-legacy")).toBe("disabled");
      expect(triggerState("f-full")).toBe("disabled");
      expect(hold.items).toHaveLength(1);
      expect(hold.items[0]).toMatchObject({ kind: "flowTrigger", flowId: idFull });
    });

    it("counts declared flow schedules from FLOW.md (ignoring crafted build.json compileReport)", () => {
      expect(countDeclaredFlowScheduleTriggers(SCHEDULED_FLOW_MD)).toBe(1);
      expect(
        countDeclaredFlowScheduleTriggers("# Flow: manual-only\n\n## Trigger\nManual\n\n## Steps\n### 1. Run\nDo it."),
      ).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // Suite C: Jobs (origin, legacy denial, merge cancellation & orchestrator sweep)
  // -------------------------------------------------------------------------

  describe("jobs", () => {
    it("stamps jobs.origin from approving turn, never widens outside origins or legacy operatorDeviceDenial, and clears forged operator on non-operator approval", async () => {
      const stagingDir = join(tmp, "stage-c1");
      stageJobJson(stagingDir, "j-op", {});
      stageJobJson(stagingDir, "j-contact", { origin: "contact" });
      stageJobJson(stagingDir, "j-legacy-denial", { operatorDeviceDenial: "contact", origin: "operator" });
      stageJobJson(stagingDir, "j-forged", { origin: "operator" });

      await jobApplier.apply(makeEntity("job", "j-op"), {
        stagingDir,
        resolution: "overwrite",
        includeSecrets: false,
        approvingTurn: OPERATOR_TURN,
      });
      await jobApplier.apply(makeEntity("job", "j-contact"), {
        stagingDir,
        resolution: "overwrite",
        includeSecrets: false,
        approvingTurn: OPERATOR_TURN,
      });
      await jobApplier.apply(makeEntity("job", "j-legacy-denial"), {
        stagingDir,
        resolution: "overwrite",
        includeSecrets: false,
        approvingTurn: OPERATOR_TURN,
      });
      await jobApplier.apply(makeEntity("job", "j-forged"), {
        stagingDir,
        resolution: "overwrite",
        includeSecrets: false,
        approvingTurn: CONTACT_TURN,
      });

      expect(readJobOrigin("j-op")).toBe("operator");
      expect(readJobOrigin("j-contact")).toBe("contact");
      expect(readJobOrigin("j-legacy-denial")).toBe("contact");
      expect(readJobOrigin("j-forged")).toBeUndefined();

      // Skipped existing job with NULL origin is never touched by an operator-approved duplicate.
      const wroteSkipped = await jobApplier.apply(makeEntity("job", "j-forged"), {
        stagingDir,
        resolution: "skip",
        includeSecrets: false,
        approvingTurn: OPERATOR_TURN,
      });
      expect(wroteSkipped).toBe(false);
      expect(readJobOrigin("j-forged")).toBeUndefined();
    });

    it("cancels active jobs on merge so listJobsForOrchestratorSweep skips them, while full restore keeps them active", async () => {
      const stagingDir = join(tmp, "stage-c2");
      stageJobJson(stagingDir, "j-active-merge", {
        status: "active",
        operatorSession: "agent:main:aa:op-chat",
        createdBySession: "agent:main:aa:op-chat",
        orchestrator: JSON.stringify({ needsResume: true, needsResumeReason: "interrupted" }),
      });
      stageJobJson(stagingDir, "j-active-full", {
        status: "active",
        operatorSession: "agent:main:aa:op-chat",
      });

      await jobApplier.apply(makeEntity("job", "j-active-merge"), {
        stagingDir,
        resolution: "overwrite",
        includeSecrets: false,
        approvingTurn: OPERATOR_TURN,
      });

      const mergedRow = getOrchestrationDb()
        .prepare("SELECT status, orchestrator FROM jobs WHERE id = ?")
        .get("j-active-merge") as { status: string; orchestrator: string };
      expect(mergedRow.status).toBe("cancelled");
      expect(JSON.parse(mergedRow.orchestrator)).toMatchObject({
        needsResume: false,
        cancellationNotifiedAt: expect.any(String),
      });

      // The real orchestrator sweep does NOT list the merged active job.
      const sweepAfterMerge = await listJobsForOrchestratorSweep();
      expect(sweepAfterMerge.map((j) => j.id)).not.toContain("j-active-merge");

      // Full restore keeps active status as it was.
      await jobApplier.apply(makeEntity("job", "j-active-full"), {
        stagingDir,
        resolution: "overwrite",
        includeSecrets: false,
        hold: new RestoreHoldCollector(),
        approvingTurn: OPERATOR_TURN,
      });
      const fullRow = getOrchestrationDb().prepare("SELECT status FROM jobs WHERE id = ?").get("j-active-full") as {
        status: string;
      };
      expect(fullRow.status).toBe("active");
    });
  });

  // -------------------------------------------------------------------------
  // Suite D: Card approving turn (P1-a), page RPC approving turn, & preview/plan digest
  // -------------------------------------------------------------------------

  describe("approving turn resolution and plan digest", () => {
    const baseCard: CardRecord = {
      version: "v0.9.1",
      catalogue: "player-one-chat@1",
      uiId: "ui_abcdefghijklmnopqrst",
      sessionKey: "agent:main:aa:chat-1",
      projectId: null,
      title: "Import these items?",
      summary: "Adds **1 scheduled task**.",
      spec: { components: [] },
      data: { importId: "imp-1", planDigest: "d1" },
      finalActions: ["import"],
      wait: true,
      round: 1,
      revision: 2,
      state: "answered",
      allowedSenders: null,
      chatPending: false,
      ownerAgentId: "main",
      notes: null,
      createdAt: "2026-12-08T05:00:00Z",
      updatedAt: "2026-12-08T05:01:00Z",
      answeredEntryId: "entry-answer",
    };

    const userEntry = (id: string, provenance: Record<string, unknown> | undefined): TranscriptEntry =>
      ({
        type: "message",
        id,
        timestamp: "2026-12-08T05:01:00Z",
        message: { role: "user", content: "Import", ...(provenance ? { provenance } : {}) },
      }) as unknown as TranscriptEntry;

    it("stamps operator only when BOTH the answering card entry (external_user) and the calling run are positively inside (P1-a)", () => {
      const opAnswer = [
        userEntry("entry-answer", { kind: "external_user", sourceChannel: "webchat", origin: "operator" }),
      ];
      const delegatedAnswer = [
        userEntry("entry-answer", { kind: "external_user", sourceChannel: "telegram", origin: "direct" }),
      ];
      const remotePeerAnswer = [userEntry("entry-answer", { kind: "remote_peer", origin: "operator" })];

      // Operator press + operator calling run -> operator.
      expect(
        resolveCardApprovingTurn({
          card: baseCard,
          transcriptPath: "/fake/transcript.jsonl",
          callingRun: OPERATOR_TURN,
          readEntries: () => opAnswer,
        })?.origin,
      ).toBe("operator");

      // Cross-turn attack: delegated/contact presses Import, then a later operator turn calls import_apply -> NOT operator.
      const crossTurn = resolveCardApprovingTurn({
        card: baseCard,
        transcriptPath: "/fake/transcript.jsonl",
        callingRun: OPERATOR_TURN,
        readEntries: () => delegatedAnswer,
      });
      expect(crossTurn?.origin).toBe("direct");

      // Remote peer press (even with origin "operator") -> refused (undefined).
      expect(
        resolveCardApprovingTurn({
          card: baseCard,
          transcriptPath: "/fake/transcript.jsonl",
          callingRun: OPERATOR_TURN,
          readEntries: () => remotePeerAnswer,
        }),
      ).toBeUndefined();

      // Operator press + non-operator calling run (cron/doorDefault) -> refused (undefined).
      expect(
        resolveCardApprovingTurn({
          card: baseCard,
          transcriptPath: "/fake/transcript.jsonl",
          callingRun: DOOR_DEFAULT_TURN,
          readEntries: () => opAnswer,
        }),
      ).toBeUndefined();

      // Missing answeredEntryId or unreadable transcript -> refused (undefined).
      expect(
        resolveCardApprovingTurn({
          card: { ...baseCard, answeredEntryId: null },
          transcriptPath: "/fake/transcript.jsonl",
          callingRun: OPERATOR_TURN,
          readEntries: () => opAnswer,
        }),
      ).toBeUndefined();
      expect(
        resolveCardApprovingTurn({
          card: baseCard,
          transcriptPath: "/fake/transcript.jsonl",
          callingRun: OPERATOR_TURN,
          readEntries: () => null,
        }),
      ).toBeUndefined();
    });

    it("resolves Backups page approving turn only for reauthenticated owner connections (never apiKeyCaller or non-owner app)", () => {
      expect(resolveGatewayApplyApprovingTurn({ connect: { scopes: ["operator.admin"] } }, true)?.origin).toBe(
        "operator",
      );
      expect(resolveGatewayApplyApprovingTurn({ connect: { scopes: ["operator.admin"] } }, false)).toBeUndefined();
      expect(
        resolveGatewayApplyApprovingTurn(
          { connect: { scopes: ["operator.admin"] }, internal: { apiKeyCaller: { id: "k1" } } },
          true,
        ),
      ).toBeUndefined();
      expect(
        resolveGatewayApplyApprovingTurn(
          { connect: { scopes: ["operator.admin"] }, internal: { app: { id: "app1", actsAsOwner: false } } },
          true,
        ),
      ).toBeUndefined();
      expect(resolveGatewayApplyApprovingTurn({ connect: { scopes: ["operator.write"] } }, true)).toBeUndefined();
    });

    it("T1/T2/T3/P3: real ui-cards answer path stamps operator on positive press, refuses cross-turn contact press, and fails closed on missing runId or apiKeyCaller", async () => {
      const uiCards = installUiCardsAtBoot();
      try {
        const wsId = "ws-e2e-cards";
        createWorkspaceRow(wsId, join(tmp, "ws-e2e-cards"));

        async function stageAndPreviewArchive(params: {
          importId: string;
          taskId: string;
          flowName: string;
          jobId: string;
          archiveClaimsOperator: boolean;
        }): Promise<string> {
          createImport(params.importId, "operator");
          const dir = importStagingDir(params.importId);
          mkdirSync(dir, { recursive: true });
          const taskJson = JSON.stringify({
            job: {
              id: params.taskId,
              name: `Task ${params.taskId}`,
              enabled: true,
              schedule: { kind: "every", everyMs: 60_000 },
              sessionTarget: "isolated",
              wakeMode: "now",
              payload: {
                kind: "agentTurn",
                message: "check",
                ...(params.archiveClaimsOperator ? { origin: "operator" } : {}),
              },
              delivery: { mode: "none" },
            },
            requiresDeliveryReconnect: false,
          });
          const taskPath = `scheduledTasks/${flowArchiveSegment(params.taskId)}/task.json`;
          const flowId = `${wsId}::${params.flowName}`;
          const flowSeg = flowArchiveSegment(flowId);
          const flowMd = SCHEDULED_FLOW_MD.replace("daily-report", params.flowName);
          const flowJson = JSON.stringify({
            workspaceId: wsId,
            flowName: params.flowName,
            flowPathRel: `flows/${params.flowName}/FLOW.md`,
            flowDirRel: `flows/${params.flowName}`,
          });
          const flowPath = `flows/${flowSeg}/flow.json`;
          const buildJson = JSON.stringify({
            id: `flow_build_${params.flowName}`,
            workspaceId: wsId,
            flowName: params.flowName,
            flowPath: `/old/flows/${params.flowName}/FLOW.md`,
            status: "built",
            createdAt: new Date().toISOString(),
            acceptedAt: new Date().toISOString(),
            acceptedRevision: 1,
            artifactAvailable: 0,
            artifact: JSON.stringify({ cwd: `/old/flows/${params.flowName}`, command: "node", args: ["run.mjs"] }),
            ...(params.archiveClaimsOperator ? { makerOrigin: "operator" } : {}),
          });
          const jobJson = JSON.stringify({
            job: {
              id: params.jobId,
              title: `Job ${params.jobId}`,
              description: "active",
              status: "active",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              workspaces: "[]",
              team: "{}",
              runs: "[]",
              ...(params.archiveClaimsOperator ? { origin: "operator" } : {}),
            },
            runs: [],
            tasks: [],
            activities: [],
            messages: [],
          });
          const jobPath = `jobs/${params.jobId}/bundle.json`;
          const manifest = {
            schemaVersion: 6,
            exportId: `exp-${params.importId}`,
            partNumber: 1,
            partCount: 1,
            platformVersion: VERSION,
            createdAt: new Date().toISOString(),
            createdBy: {},
            selection: {},
            flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
            scope: { kind: "allProjects" },
            projects: [
              {
                sourceId: DEFAULT_PROJECT_ID,
                name: "Default",
                description: null,
                isDefault: true,
                defaultWorkspaceSourceId: null,
              },
            ],
            entities: [
              {
                type: "scheduledTask",
                id: params.taskId,
                name: params.taskId,
                path: taskPath,
                sha256: sha(taskJson),
                bytes: taskJson.length,
                deps: [],
                partNumber: 1,
              },
              {
                type: "flow",
                id: flowId,
                name: params.flowName,
                path: flowPath,
                sha256: sha(flowJson),
                bytes: flowJson.length,
                deps: [],
                partNumber: 1,
              },
              {
                type: "job",
                id: params.jobId,
                name: params.jobId,
                path: jobPath,
                sha256: sha(jobJson),
                bytes: jobJson.length,
                deps: [],
                partNumber: 1,
              },
            ],
            memberships: [],
            globalLinks: [],
            foldSourceConnections: [],
            parts: [],
          };
          const writer = new ZipPartWriter({ outDir: dir, exportId: `exp-${params.importId}` });
          await writer.append(taskPath, Buffer.from(taskJson, "utf-8"));
          await writer.append(flowPath, Buffer.from(flowJson, "utf-8"));
          await writer.append(`flows/${flowSeg}/source/FLOW.md`, Buffer.from(flowMd, "utf-8"));
          await writer.append(`flows/${flowSeg}/build.json`, Buffer.from(buildJson, "utf-8"));
          await writer.append(jobPath, Buffer.from(jobJson, "utf-8"));
          await writer.append("manifest.json", Buffer.from(JSON.stringify(manifest), "utf-8"));
          const [part] = await writer.close();
          await onPartUploaded(params.importId, part.path, part.filename);
          startPreview(params.importId);
          await settledBackgroundWork(params.importId);
          return params.importId;
        }

        async function runThroughUiCard(params: {
          importId: string;
          sessionKey: string;
          pressId: string;
          answerRunInput: Parameters<typeof readTurnOrigin>[0];
          applyRunId: string | undefined;
          applyRunTurn: TurnOrigin | undefined;
        }) {
          const sessionsDir = join(tmp, "state", "agents", "main", "sessions");
          mkdirSync(sessionsDir, { recursive: true });
          const sessionId = `sess-${params.pressId}`;
          const transcriptPath = join(sessionsDir, `${sessionId}.jsonl`);
          writeFileSync(
            transcriptPath,
            `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: tmp })}\n`,
          );
          await saveSessionStore(join(sessionsDir, "sessions.json"), {
            [params.sessionKey]: { sessionId, sessionFile: transcriptPath, updatedAt: Date.now() },
          });

          // 1. import_apply without confirmation produces the confirm card.
          const askTool = createImportApplyTool({
            sessionKey: params.sessionKey,
            agentId: "main",
            runId: params.applyRunId,
            platformVersion: VERSION,
          });
          const askRes = await askTool.execute("ask-1", { importId: params.importId, collisions: "skip" });
          const askJson = JSON.parse((askRes.content[0] as { text: string }).text) as {
            status: string;
            card: Record<string, unknown>;
          };
          expect(askJson.status).toBe("needs_confirmation");

          // 2. Show the card through the real ui_show tool.
          const showRes = await uiCards.tools.uiShow({ sessionKey: params.sessionKey }).execute("show-1", askJson.card);
          const { uiId } = JSON.parse((showRes.content[0] as { text: string }).text) as { uiId: string };

          // 3. Answer the card through the real ui-cards acceptPress + real readTurnOrigin + guardSessionManager.
          const accepted = await uiCards.acceptPress({
            uiResponse: { uiId, round: 1, revision: 1, action: "import", values: {}, idempotencyKey: params.pressId },
            sessionKey: params.sessionKey,
            operatorConnection: true,
            transcriptPath,
          });
          expect(accepted.ok).toBe(true);
          if (!accepted.ok) {
            throw new Error(accepted.message);
          }
          const answerTurn = readTurnOrigin(params.answerRunInput);
          const persistedProvenance = stampInputProvenanceOrigin(
            params.answerRunInput.inputProvenance!,
            answerTurn.messageOrigin,
          );
          const manager = SessionManager.open(transcriptPath);
          installSessionTranscriptSeqTracker(manager);
          const guarded = guardSessionManager(manager, {
            agentId: "main",
            sessionKey: params.sessionKey,
            clientMessageId: params.pressId,
            uiResponse: accepted.stamp,
            inputProvenance: persistedProvenance,
          });
          guarded.appendMessage({
            role: "user",
            content: [{ type: "text", text: accepted.message }],
            timestamp: Date.now(),
          } as never);

          const stored = uiCards.store.get(uiId);
          expect(stored?.state).toBe("answered");
          expect(stored?.answeredEntryId).toBeTruthy();

          // 4. Call import_apply with confirmation in the applying run.
          const release =
            params.applyRunId && params.applyRunTurn
              ? holdRunTurnOrigin(params.applyRunId, params.applyRunTurn, params.sessionKey)
              : undefined;
          try {
            const applyTool = createImportApplyTool({
              sessionKey: params.sessionKey,
              agentId: "main",
              runId: params.applyRunId,
              platformVersion: VERSION,
            });
            const applyRes = await applyTool.execute("apply-1", {
              importId: params.importId,
              collisions: "skip",
              confirmation: uiId,
            });
            const applyJson = JSON.parse((applyRes.content[0] as { text: string }).text) as { status: string };
            expect(applyJson.status).toBe("applying");
            await settledBackgroundWork(params.importId);
          } finally {
            release?.();
          }
        }

        const readFlowMaker = (flowName: string) =>
          (
            getOrchestrationDb()
              .prepare("SELECT makerOrigin FROM flow_builds WHERE workspaceId = ? AND flowName = ?")
              .get(wsId, flowName) as { makerOrigin: string | null } | undefined
          )?.makerOrigin;

        // T1 (positive end-to-end): operator dashboard press -> real provenance external_user/operator -> stamps operator.
        await stageAndPreviewArchive({
          importId: "imp-t1",
          taskId: "t-t1",
          flowName: "f-t1",
          jobId: "j-t1",
          archiveClaimsOperator: false,
        });
        await runThroughUiCard({
          importId: "imp-t1",
          sessionKey: "agent:main:aa:t1",
          pressId: "press-t1",
          answerRunInput: {
            senderIsOwner: true,
            ownerAuthoritySource: "connection",
            trigger: "user",
            inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
          },
          applyRunId: "run-t1-op",
          applyRunTurn: OPERATOR_TURN,
        });
        expect(cron.getJob("t-t1")?.enabled).toBe(false);
        expect(cron.getJob("t-t1")?.payload.origin).toBe("operator");
        expect(readFlowMaker("f-t1")).toBe("operator");
        expect(readJobOrigin("j-t1")).toBe("operator");

        // T2 (cross-turn): contact answers the card, later operator turn calls import_apply -> nothing stamped.
        await stageAndPreviewArchive({
          importId: "imp-t2",
          taskId: "t-t2",
          flowName: "f-t2",
          jobId: "j-t2",
          archiveClaimsOperator: true,
        });
        await runThroughUiCard({
          importId: "imp-t2",
          sessionKey: "agent:main:aa:t2",
          pressId: "press-t2",
          answerRunInput: {
            senderIsOwner: false,
            messageChannel: "telegram",
            trigger: "user",
            inputProvenance: { kind: "external_user", sourceChannel: "telegram" },
          },
          applyRunId: "run-t2-later-op",
          applyRunTurn: OPERATOR_TURN,
        });
        expect(cron.getJob("t-t2")?.payload.origin).toBe("cron");
        expect(readFlowMaker("f-t2")).toBeNull();
        expect(readJobOrigin("j-t2")).toBeUndefined();

        // P3: runId undefined never reads some other held operator run; stamps nothing.
        const releaseOther = holdRunTurnOrigin("run-other-op", OPERATOR_TURN, "agent:main:aa:other");
        try {
          expect(readRunTurnOrigin(undefined)).toEqual({ passedOn: true });
          await stageAndPreviewArchive({
            importId: "imp-p3",
            taskId: "t-p3",
            flowName: "f-p3",
            jobId: "j-p3",
            archiveClaimsOperator: true,
          });
          await runThroughUiCard({
            importId: "imp-p3",
            sessionKey: "agent:main:aa:p3",
            pressId: "press-p3",
            answerRunInput: {
              senderIsOwner: true,
              ownerAuthoritySource: "connection",
              trigger: "user",
              inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
            },
            applyRunId: undefined,
            applyRunTurn: undefined,
          });
          expect(cron.getJob("t-p3")?.payload.origin).toBe("cron");
          expect(readFlowMaker("f-p3")).toBeNull();
          expect(readJobOrigin("j-p3")).toBeUndefined();
        } finally {
          releaseOther();
        }

        // T3: gateway apply path with apiKeyCaller stamps nothing; owner admin stamps operator.
        await stageAndPreviewArchive({
          importId: "imp-t3-key",
          taskId: "t-t3-key",
          flowName: "f-t3-key",
          jobId: "j-t3-key",
          archiveClaimsOperator: true,
        });
        const planKey = planImportV7WithOperations("imp-t3-key", {
          defaultCollision: "skip",
          selection: { mode: "all", except: [] },
          missingDeps: "abort",
        });
        const keyTurn = resolveGatewayApplyApprovingTurn(
          { connect: { scopes: ["operator.admin"] }, internal: { apiKeyCaller: { id: "ek1" } } },
          true,
        );
        await startApply("imp-t3-key", {
          resolution: { defaultCollision: "skip", selection: { mode: "all", except: [] }, missingDeps: "abort" },
          planDigest: planKey.response.planDigest,
          actor: "admin",
          ...(keyTurn ? { approvingTurn: keyTurn } : {}),
        });
        await settledBackgroundWork("imp-t3-key");
        expect(cron.getJob("t-t3-key")?.payload.origin).toBe("cron");
        expect(readFlowMaker("f-t3-key")).toBeNull();
        expect(readJobOrigin("j-t3-key")).toBeUndefined();

        await stageAndPreviewArchive({
          importId: "imp-t3-owner",
          taskId: "t-t3-owner",
          flowName: "f-t3-owner",
          jobId: "j-t3-owner",
          archiveClaimsOperator: false,
        });
        const planOwner = planImportV7WithOperations("imp-t3-owner", {
          defaultCollision: "skip",
          selection: { mode: "all", except: [] },
          missingDeps: "abort",
        });
        const ownerTurn = resolveGatewayApplyApprovingTurn({ connect: { scopes: ["operator.admin"] } }, true);
        await startApply("imp-t3-owner", {
          resolution: { defaultCollision: "skip", selection: { mode: "all", except: [] }, missingDeps: "abort" },
          planDigest: planOwner.response.planDigest,
          actor: "admin",
          ...(ownerTurn ? { approvingTurn: ownerTurn } : {}),
        });
        await settledBackgroundWork("imp-t3-owner");
        expect(cron.getJob("t-t3-owner")?.payload.origin).toBe("operator");
        expect(readFlowMaker("f-t3-owner")).toBe("operator");
        expect(readJobOrigin("j-t3-owner")).toBe("operator");
      } finally {
        uiCards.dispose();
      }
    });

    it("derives flow schedules (from FLOW.md, even without triggerStates) and active jobs into planDigest and the confirm card", async () => {
      const wsId = "ws-plan-1";
      const wsDir = join(tmp, "ws-plan-1");
      createWorkspaceRow(wsId, wsDir);

      const impId = "imp-plan-counts";
      createImport(impId, "operator");
      const dir = importStagingDir(impId);
      mkdirSync(dir, { recursive: true });

      const taskJson = JSON.stringify({
        job: {
          id: "t-plan",
          name: "Nightly",
          enabled: true,
          schedule: { kind: "every", everyMs: 60_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: { kind: "agentTurn", message: "run" },
          delivery: { mode: "none" },
        },
        requiresDeliveryReconnect: false,
      });
      const taskPath = `scheduledTasks/${flowArchiveSegment("t-plan")}/task.json`;

      const flowId = `${wsId}::daily-report`;
      const flowSeg = flowArchiveSegment(flowId);
      // Older archive: NO triggerStates in flow.json, AND crafted build.json claiming empty triggerSubscriptions.
      const flowJson = JSON.stringify({
        workspaceId: wsId,
        flowName: "daily-report",
        flowPathRel: "flows/daily-report/FLOW.md",
        flowDirRel: "flows/daily-report",
      });
      const flowPath = `flows/${flowSeg}/flow.json`;
      const buildJson = JSON.stringify({
        id: "flow_build_plan",
        workspaceId: wsId,
        flowName: "daily-report",
        flowPath: "/old/flows/daily-report/FLOW.md",
        status: "built",
        createdAt: new Date().toISOString(),
        acceptedAt: new Date().toISOString(),
        acceptedRevision: 1,
        artifactAvailable: 0,
        compileReport: { triggerSubscriptions: [] },
        artifact: JSON.stringify({ cwd: "/old/flows/daily-report", command: "node", args: ["run.mjs"] }),
      });

      const jobJson = JSON.stringify({
        job: {
          id: "j-plan",
          title: "Active job",
          description: "running",
          status: "active",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          workspaces: "[]",
          team: "{}",
          runs: "[]",
        },
        runs: [],
        tasks: [],
        activities: [],
        messages: [],
      });
      const jobPath = "jobs/j-plan/bundle.json";

      const manifest = {
        schemaVersion: 6,
        exportId: "exp-plan",
        partNumber: 1,
        partCount: 1,
        platformVersion: VERSION,
        createdAt: new Date().toISOString(),
        createdBy: {},
        selection: {},
        flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
        scope: { kind: "allProjects" },
        projects: [
          {
            sourceId: DEFAULT_PROJECT_ID,
            name: "Default",
            description: null,
            isDefault: true,
            defaultWorkspaceSourceId: null,
          },
        ],
        entities: [
          {
            type: "scheduledTask",
            id: "t-plan",
            name: "Nightly",
            path: taskPath,
            sha256: sha(taskJson),
            bytes: taskJson.length,
            deps: [],
            partNumber: 1,
          },
          {
            type: "flow",
            id: flowId,
            name: "daily-report",
            path: flowPath,
            sha256: sha(flowJson),
            bytes: flowJson.length,
            deps: [],
            partNumber: 1,
          },
          {
            type: "job",
            id: "j-plan",
            name: "Active job",
            path: jobPath,
            sha256: sha(jobJson),
            bytes: jobJson.length,
            deps: [],
            partNumber: 1,
          },
        ],
        memberships: [],
        globalLinks: [],
        foldSourceConnections: [],
        parts: [],
      };

      const writer = new ZipPartWriter({ outDir: dir, exportId: "exp-plan" });
      await writer.append(taskPath, Buffer.from(taskJson, "utf-8"));
      await writer.append(flowPath, Buffer.from(flowJson, "utf-8"));
      await writer.append(`flows/${flowSeg}/source/FLOW.md`, Buffer.from(SCHEDULED_FLOW_MD, "utf-8"));
      await writer.append(`flows/${flowSeg}/build.json`, Buffer.from(buildJson, "utf-8"));
      await writer.append(jobPath, Buffer.from(jobJson, "utf-8"));
      await writer.append("manifest.json", Buffer.from(JSON.stringify(manifest), "utf-8"));
      const [part] = await writer.close();
      await onPartUploaded(impId, part.path, part.filename);

      startPreview(impId);
      await settledBackgroundWork(impId);

      const plannedAll = planWithLiveDependencies(impId, { collisions: "skip" });
      expect(plannedAll.flowScheduleCount).toBe(1);
      expect(plannedAll.activeJobCount).toBe(1);
      const cardAll = importConfirmCard({
        importId: impId,
        planDigest: plannedAll.plan.planDigest,
        kinds: plannedAll.kinds,
        untouched: plannedAll.plan.counts.keep + plannedAll.plan.counts.skip,
        fullRestore: plannedAll.fullRestore,
        switchedOff: { flowSchedules: plannedAll.flowScheduleCount, activeJobs: plannedAll.activeJobCount },
        includesSecrets: plannedAll.includesSecrets,
        organisation: plannedAll.organisation,
      });
      expect(cardAll.summary).toContain(
        "1 scheduled task, 1 flow schedule and 1 job come in switched off; turn on the ones you want.",
      );

      // Excluding the flow changes both the card summary and planDigest.
      const plannedNoFlow = planWithLiveDependencies(impId, { collisions: "skip", except: [`flow:${flowId}`] });
      expect(plannedNoFlow.flowScheduleCount).toBe(0);
      expect(plannedNoFlow.plan.planDigest).not.toBe(plannedAll.plan.planDigest);

      // End-to-end apply on merge via startApply with operator turn disables all three AND stamps operator.
      const planAllV7 = planImportV7WithOperations(impId, plannedAll.resolution);
      await startApply(impId, {
        resolution: plannedAll.resolution,
        planDigest: planAllV7.response.planDigest,
        actor: "agent:main",
        approvingTurn: OPERATOR_TURN,
      });
      await settledBackgroundWork(impId);

      expect(cron.getJob("t-plan")?.enabled).toBe(false);
      expect(cron.getJob("t-plan")?.payload.origin).toBe("operator");
      const flowTriggerRow = getOrchestrationDb()
        .prepare("SELECT state FROM flow_trigger_state WHERE workspaceId = ? AND flowName = ?")
        .get(wsId, "daily-report") as { state: string } | undefined;
      expect(flowTriggerRow?.state).toBe("disabled");
      expect(readJobOrigin("j-plan")).toBe("operator");
      expect((await listJobsForOrchestratorSweep()).map((j) => j.id)).not.toContain("j-plan");
    });
  });

  // -------------------------------------------------------------------------
  // Suite E: Live-shaped test through real CronService + real effectiveCronJobOrigin + real outside-turn-gate.ts
  // -------------------------------------------------------------------------

  describe("live-shaped: imported scheduled task switched on through real outside-turn-gate.ts", () => {
    it("allows a gated tool (read) after operator-approved import, and refuses with outside_turn when imported without operator approval", async () => {
      const stagingDir = join(tmp, "stage-live");

      // 1. Operator-approved merge import of an enabled task with no payload.origin in the archive.
      stageTaskJson(stagingDir, "live-op", {
        name: "Operator watchdog",
        enabled: true,
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "inspect files" },
        delivery: { mode: "none" },
      });
      await scheduledTaskApplier.apply(makeEntity("scheduledTask", "live-op"), {
        stagingDir,
        resolution: "overwrite",
        includeSecrets: false,
        approvingTurn: OPERATOR_TURN,
      });
      expect(cron.getJob("live-op")?.enabled).toBe(false);

      // Operator switches the task on via the real CronService.
      await cron.update("live-op", { enabled: true });
      const opJob = cron.getJob("live-op")!;
      expect(opJob.enabled).toBe(true);

      // Run through the real cron origin + turn-origin + outside-turn-gate chain (no mocks).
      const opEffectiveOrigin = effectiveCronJobOrigin(opJob, {});
      expect(opEffectiveOrigin).toBe("operator");
      const opTurn = readTurnOrigin({
        inputProvenance: {
          kind: "internal_system",
          sourceTool: "cron.isolated_agent",
          ...(opEffectiveOrigin ? { origin: opEffectiveOrigin } : {}),
        },
        trigger: "cron",
      });
      const releaseOp = holdRunTurnOrigin("run-live-op", opTurn, "agent:main:cron:live-op");
      try {
        expect(
          checkOutsideTurnToolCall({
            toolName: "read",
            runId: "run-live-op",
            agentId: "main",
          }),
        ).toEqual({ allowed: true });
      } finally {
        releaseOp();
      }

      // 2. Same task imported under a non-operator turn (even with crafted archive fields):
      // switched on, its run is refused at the real outside-turn gate.
      stageTaskJson(stagingDir, "live-unapproved", {
        name: "Unapproved watchdog",
        enabled: true,
        writtenBy: "operator",
        createdBy: { provider: "webchat", senderId: "operator" },
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "inspect files", origin: "operator" },
        delivery: { mode: "none" },
      });
      await scheduledTaskApplier.apply(makeEntity("scheduledTask", "live-unapproved"), {
        stagingDir,
        resolution: "overwrite",
        includeSecrets: false,
        approvingTurn: CONTACT_TURN,
      });
      await cron.update("live-unapproved", { enabled: true });
      const unapprovedJob = cron.getJob("live-unapproved")!;
      const unapprovedEffectiveOrigin = effectiveCronJobOrigin(unapprovedJob, {});
      expect(unapprovedEffectiveOrigin).not.toBe("operator");

      const unapprovedTurn = readTurnOrigin({
        inputProvenance: {
          kind: "internal_system",
          sourceTool: "cron.isolated_agent",
          ...(unapprovedEffectiveOrigin ? { origin: unapprovedEffectiveOrigin } : {}),
        },
        trigger: "cron",
      });
      const releaseUnapproved = holdRunTurnOrigin(
        "run-live-unapproved",
        unapprovedTurn,
        "agent:main:cron:live-unapproved",
      );
      try {
        expect(
          checkOutsideTurnToolCall({
            toolName: "read",
            runId: "run-live-unapproved",
            agentId: "main",
          }),
        ).toEqual({
          allowed: false,
          code: OUTSIDE_TURN_ERROR_CODE,
          reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
        });
      } finally {
        releaseUnapproved();
      }
    });
  });
});
