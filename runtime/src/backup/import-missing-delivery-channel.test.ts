/**
 * Imported scheduled tasks delivering to a channel this Arc lacks
 * (T-1207 agent-backup-move, gate B follow-up wave 2, package 8).
 *
 * Uses the real CronService, real StagedArchive preview/plan/apply, real
 * planDigestOf, and real confirm card verification.
 */

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectiveCronJobOrigin } from "../cron/creator-owner.js";
import { CronService } from "../cron/service.js";
import { createNoopLogger } from "../cron/service.test-harness.js";
import type { CronJob } from "../cron/types.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../projects/store.js";
import type { TurnOrigin } from "../sessions/message-origin.js";
import { VERSION } from "../version.js";
import { importConfirmCard } from "./agent-tools/import-confirm-card.js";
import { planWithLiveDependencies } from "./agent-tools/import-plan-run.js";
import { createImportApplyTool, createImportPlanTool } from "./agent-tools/import-tools.js";
import { scheduledTaskApplier } from "./apply-knowledge.js";
import { planDigestOf, planImportV7WithOperations, settledBackgroundWork, startPreview } from "./import-background.js";
import { planImport } from "./import-plan.js";
import { scheduledTaskDeliveryChannelFromBundle } from "./import-run.js";
import { createImportRecord, importStagingDir, onPartUploaded } from "./import-staging.js";
import type { ManifestEntity } from "./manifest.js";
import { flowArchiveSegment } from "./pack.js";
import {
  configureScheduledTaskAdapter,
  installBackupAdapters,
  type PortableScheduledTask,
} from "./scheduled-task-adapter.js";
import { ZipPartWriter } from "./zip-stream.js";

const OPERATOR_TURN: TurnOrigin = { origin: "operator", passedOn: false };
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

describe("imported scheduled task missing delivery channel", () => {
  let tmp: string;
  let cron: CronService;
  const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
  const prevConfigHome = process.env.PLAYER_ONE_CONFIG_HOME;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "backup-missing-channel-"));
    process.env.PLAYER_ONE_STATE_DIR = join(tmp, "state");
    process.env.PLAYER_ONE_CONFIG_HOME = join(tmp, "home");
    mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
    mkdirSync(process.env.PLAYER_ONE_CONFIG_HOME, { recursive: true });
    closePlayerOneDb();
    closeOrchestrationDb();
    setPlayerOneDbPathForTests(join(tmp, "state", "1p.db"));
    setOrchestrationDbPathForTests(join(tmp, "state", "orchestration.db"));

    cron = makeCronService(join(tmp, "state", "cron", "jobs.json"));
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
    cron.stop();
    configureScheduledTaskAdapter(null);
    closePlayerOneDb();
    closeOrchestrationDb();
    setPlayerOneDbPathForTests(null);
    setOrchestrationDbPathForTests(null);
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    if (prevConfigHome === undefined) {
      delete process.env.PLAYER_ONE_CONFIG_HOME;
    } else {
      process.env.PLAYER_ONE_CONFIG_HOME = prevConfigHome;
    }
    rmSync(tmp, { recursive: true, force: true });
  });

  it("extracts explicit announce delivery channels from scheduled task bundles and ignores non-channel modes", () => {
    expect(
      scheduledTaskDeliveryChannelFromBundle({
        job: {
          payload: { kind: "agentTurn", message: "check" },
          delivery: { mode: "announce", channel: "Telegram", to: "123" },
        },
      }),
    ).toBe("telegram");
    expect(
      scheduledTaskDeliveryChannelFromBundle({
        job: {
          payload: { kind: "agentTurn", message: "check", deliver: true, channel: "slack", to: "C1" },
        },
      }),
    ).toBe("slack");
    expect(
      scheduledTaskDeliveryChannelFromBundle({
        job: {
          payload: { kind: "agentTurn", message: "check" },
          delivery: { mode: "none", channel: "telegram" },
        },
      }),
    ).toBeUndefined();
    expect(
      scheduledTaskDeliveryChannelFromBundle({
        job: {
          payload: { kind: "agentTurn", message: "check" },
          delivery: { mode: "chat", sessionKey: "agent:main:main" },
        },
      }),
    ).toBeUndefined();
    expect(
      scheduledTaskDeliveryChannelFromBundle({
        job: {
          payload: { kind: "agentTurn", message: "check" },
          delivery: { mode: "announce", channel: "last" },
        },
      }),
    ).toBeUndefined();
    expect(
      scheduledTaskDeliveryChannelFromBundle({
        job: {
          payload: { kind: "agentTurn", message: "check" },
          delivery: { mode: "announce", channel: "webchat" },
        },
      }),
    ).toBeUndefined();
  });

  it("keeps a merged task switched off, preserves its missing-channel delivery as is, and keeps operator origin", async () => {
    const stagingDir = join(tmp, "stage-merge");
    mkdirSync(stagingDir, { recursive: true });
    stageTaskJson(stagingDir, "disk-watchdog", {
      name: "Disk Watchdog",
      enabled: true,
      schedule: { kind: "cron", expr: "0 7 * * *" },
      sessionTarget: "isolated",
      wakeMode: "now",
      payload: { kind: "agentTurn", message: "check disk" },
      delivery: { mode: "announce", channel: "telegram", to: "19098680" },
    });

    await scheduledTaskApplier.apply(makeEntity("scheduledTask", "disk-watchdog"), {
      stagingDir,
      resolution: "overwrite",
      includeSecrets: false, // secret-scan-ok: a flag name, not a credential
      approvingTurn: OPERATOR_TURN,
    });

    const imported = cron.getJob("disk-watchdog");
    expect(imported).toBeDefined();
    expect(imported?.enabled).toBe(false);
    expect(imported?.delivery).toEqual({ mode: "announce", channel: "telegram", to: "19098680" });
    expect(effectiveCronJobOrigin(imported!)).toBe("operator");
  });

  it("counts planned tasks delivering to missing channels on the confirm card and covers them in planDigest", async () => {
    const impId = createImportRecord("operator").id;
    const dir = importStagingDir(impId);
    mkdirSync(dir, { recursive: true });

    const tasks: Array<{ id: string; name: string; delivery: Record<string, unknown> }> = [
      { id: "task-tg", name: "Telegram watch", delivery: { mode: "announce", channel: "telegram", to: "123" } },
      { id: "task-mm", name: "Mattermost digest", delivery: { mode: "announce", channel: "mattermost", to: "room-1" } },
      { id: "task-slack", name: "Slack report", delivery: { mode: "announce", channel: "slack", to: "C1" } },
      { id: "task-none", name: "Silent task", delivery: { mode: "none", channel: "telegram" } },
      { id: "task-chat", name: "Chat task", delivery: { mode: "chat", sessionKey: "agent:main:main" } },
    ];

    const writer = new ZipPartWriter({ outDir: dir, exportId: "expMissing1" });
    const entities: ManifestEntity[] = [];
    for (const task of tasks) {
      const json = JSON.stringify({
        job: {
          id: task.id,
          name: task.name,
          enabled: true,
          schedule: { kind: "every", everyMs: 60_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: { kind: "agentTurn", message: "run" },
          delivery: task.delivery,
        },
        requiresDeliveryReconnect: false,
      });
      const taskPath = `scheduledTasks/${flowArchiveSegment(task.id)}/task.json`;
      await writer.append(taskPath, Buffer.from(json, "utf-8"));
      entities.push({
        type: "scheduledTask",
        id: task.id,
        name: task.name,
        path: taskPath,
        sha256: sha(json),
        bytes: json.length,
        deps: [],
        partNumber: 1,
      });
    }

    const manifest = {
      schemaVersion: 6,
      exportId: "expMissing1",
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
      entities,
      memberships: [],
      globalLinks: [],
      foldSourceConnections: [],
      parts: [],
    };
    await writer.append("manifest.json", Buffer.from(JSON.stringify(manifest), "utf-8"));
    const [part] = await writer.close();
    await onPartUploaded(impId, part.path, part.filename);

    startPreview(impId);
    await settledBackgroundWork(impId);

    // Only Slack is set up on this Arc: Telegram and Mattermost are missing (2 tasks).
    const plannedOps = planImportV7WithOperations(impId, {
      defaultCollision: "skip",
      selection: { mode: "all", except: [] },
      missingDeps: "abort",
    });
    expect(plannedOps.scheduledTaskDeliveryChannels).toEqual({
      mattermost: 1,
      slack: 1,
      telegram: 1,
    });
    // Verify planDigestOf hashes scheduledTaskDeliveryChannels in isolation.
    const basePlan = planImport(impId, { perEntity: {}, missingDeps: "abort" });
    expect(basePlan?.scheduledTaskDeliveryChannels).toEqual({
      mattermost: 1,
      slack: 1,
      telegram: 1,
    });
    expect(planDigestOf(basePlan, { perEntity: {}, missingDeps: "abort" })).not.toBe(
      planDigestOf(basePlan ? { ...basePlan, scheduledTaskDeliveryChannels: { slack: 1 } } : null, {
        perEntity: {},
        missingDeps: "abort",
      }),
    );

    const plannedAll = await planWithLiveDependencies(impId, {}, { configuredChannels: () => ["slack"] });
    expect(plannedAll.missingDeliveryChannelTasks).toBe(2);

    const card = importConfirmCard({
      importId: impId,
      planDigest: plannedAll.plan.planDigest,
      kinds: plannedAll.kinds,
      untouched: 0,
      includesSecrets: false,
      missingDeliveryChannelTasks: plannedAll.missingDeliveryChannelTasks,
    });
    expect(card.summary).toContain("5 scheduled tasks come in switched off; turn on the ones you want.");
    expect(card.summary).toContain("2 imported scheduled tasks deliver to a channel this Arc doesn't have.");

    // Leaving out one missing-channel task updates both the count and planDigest.
    const plannedWithoutTg = await planWithLiveDependencies(
      impId,
      { except: ["scheduledTask:task-tg"] },
      { configuredChannels: () => ["slack"] },
    );
    expect(plannedWithoutTg.missingDeliveryChannelTasks).toBe(1);
    expect(plannedWithoutTg.plan.planDigest).not.toBe(plannedAll.plan.planDigest);

    // When every channel is configured, the card omits the missing-channel line.
    const plannedAllConfigured = await planWithLiveDependencies(
      impId,
      {},
      { configuredChannels: () => ["slack", "telegram", "mattermost"] },
    );
    expect(plannedAllConfigured.missingDeliveryChannelTasks).toBe(0);

    // Tool surface: import_plan and import_apply carry the same count onto the card.
    const planTool = createImportPlanTool({ sessionKey: "agent:main:main" }, { configuredChannels: () => ["slack"] });
    const planRes = await planTool.execute("tc-plan", { importId: impId });
    const planBody = JSON.parse((planRes.content[0] as { text: string }).text) as {
      missingDeliveryChannelTasks?: number;
    };
    expect(planBody.missingDeliveryChannelTasks).toBe(2);

    const applyTool = createImportApplyTool(
      { sessionKey: "agent:main:main", platformVersion: VERSION },
      { configuredChannels: () => ["slack"] },
    );
    const applyRes = await applyTool.execute("tc-apply", { importId: impId });
    const applyBody = JSON.parse((applyRes.content[0] as { text: string }).text) as {
      status: string;
      card: { summary: string };
    };
    expect(applyBody.status).toBe("needs_confirmation");
    expect(applyBody.card.summary).toContain("2 imported scheduled tasks deliver to a channel this Arc doesn't have.");
  });
});
