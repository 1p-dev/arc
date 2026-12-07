import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { countCronJobsForOwnerUpgrade } from "../cron/origin-migration.js";
import { loadCronStore, saveCronStore } from "../cron/store.js";
import type { CronJob } from "../cron/types.js";
import { countFlowBuildsForOwnerUpgrade, readFlowRunMakerOrigin } from "../flowdown/builds/maker-origin.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb, getPlayerOneDb } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import {
  announceAutomationOwnerUpgrade,
  AUTOMATION_OWNER_ORIGIN_MIGRATION_ID,
  createAutomationOwnerOriginMigration,
  formatAutomationOwnerUpgradeNotice,
  peekPendingAutomationOwnerUpgradeNotice,
  resetPendingAutomationOwnerUpgradeNoticeForTests,
} from "./2026-12-07-automation-owner-origin.js";
import { playerOneMigrationMarkerKey, preparePlayerOneMigrations, runPlayerOneMigrations } from "./index.js";
import type { PlayerOneMigration, PlayerOneMigrationLogger } from "./types.js";

/**
 * Design Gate item 14 + Ops pre-roll contract for `2026-12-07-automation-owner-origin`:
 * - mai-shaped fixture (`cron/jobs.json` with operator-made jobs with and without `payload.origin`,
 *   a `makerSessionKey` job, a disabled no-maker job, an agent `sessionInput` timer, a `systemEvent` job,
 *   plus recorded outside-maker jobs; `orchestration.db` with `flow_builds.makerOrigin = NULL` + trigger,
 *   already-operator build, and outside-maker build).
 * - Idempotent: a second boot changes nothing (done-flag in `player_one_meta`).
 * - Field safety: ONLY sets the origin flag (`payload.origin` / `makerOrigin`); no other field touched.
 * - Outside makers stay outside and are counted in logs and the one-time upgrade notice.
 * - New no-maker jobs/flows created AFTER the migration stay outside.
 */

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
let tempDir = "";
let cronPath = "";
let prevStateDir: string | undefined;
const sessionOrigins = new Map<string, "operator" | "contact" | "group">();

async function bootMigration(migrations: readonly PlayerOneMigration[], log: PlayerOneMigrationLogger) {
  const prepared = await preparePlayerOneMigrations({ migrations, log });
  return runPlayerOneMigrations({ migrations, log, prepared });
}

function makeJob(overrides: Partial<CronJob> & Pick<CronJob, "id" | "name">): CronJob {
  return {
    enabled: true,
    createdAtMs: 1_760_000_000_000,
    updatedAtMs: 1_760_000_000_500,
    schedule: { kind: "cron", expr: "0 8 * * *" },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "run task" },
    state: { nextRunAtMs: 1_760_000_060_000 },
    ...overrides,
  };
}

function seedFlowBuild(params: {
  id: string;
  flowName: string;
  makerOrigin: string | null;
  withTrigger?: boolean;
}): void {
  const db = getOrchestrationDb();
  const now = "2026-12-01T10:00:00.000Z";
  const nowMs = Date.parse(now);
  db.prepare(
    `INSERT INTO flow_builds (
      id, workspaceId, flowName, flowPath, sourceHash, artifact, status, createdAt, makerOrigin
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    params.id,
    "ws-main",
    params.flowName,
    `/flows/${params.flowName}/FLOW.md`,
    `hash-${params.id}`,
    JSON.stringify({ version: 1, name: params.flowName }),
    "accepted",
    now,
    params.makerOrigin,
  );
  if (params.withTrigger) {
    db.prepare(
      `INSERT INTO flow_trigger_state (
        id, workspaceId, flowName, flowPath, state, registeredAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      `webhook:${params.flowName}`,
      "ws-main",
      params.flowName,
      `/flows/${params.flowName}/FLOW.md`,
      "active",
      nowMs,
      nowMs,
    );
  }
}

function seedFlowRun(runId: string, buildId: string, flowName: string): void {
  const db = getOrchestrationDb();
  const ts = "2026-12-07T10:00:00.000Z";
  db.prepare(
    `INSERT INTO flow_runs (
      id, flowName, flowPath, status, triggeredBy, agentId, sessionId, workspaceId, startedAt, updatedAt, buildId
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    runId,
    flowName,
    `/flows/${flowName}/FLOW.md`,
    "running",
    JSON.stringify({ kind: "webhook", ref: `webhook:${flowName}` }),
    "main",
    `sess-${runId}`,
    "ws-main",
    ts,
    ts,
    buildId,
  );
}

function makeMigration() {
  return createAutomationOwnerOriginMigration({
    loadConfig: () => ({}),
    cronStorePath: () => cronPath,
    cronOriginOptions: () => ({
      sourceOrigin: (sessionKey) => sessionOrigins.get(sessionKey),
      isChannelOwner: (createdBy) => createdBy.provider === "telegram" && createdBy.senderId === "1001",
      makerSessionIsInside: (sessionKey) => sessionKey.startsWith("agent:main:aa:") || sessionKey === "agent:main:main",
    }),
    orchestrationDb: () => getOrchestrationDb(),
  });
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "automation-owner-origin-"));
  prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = tempDir;
  claimGatewayProcessOwnership("test-automation-owner-origin");
  cronPath = path.join(tempDir, "cron", "jobs.json");
  closePlayerOneDb();
  setOrchestrationDbPathForTests(path.join(tempDir, "orchestration.db"));
  sessionOrigins.clear();
  resetPendingAutomationOwnerUpgradeNoticeForTests();
});

afterEach(() => {
  closePlayerOneDb();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  delete (globalThis as Record<symbol, unknown>)[ownershipKey];
  if (prevStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
  }
  resetPendingAutomationOwnerUpgradeNoticeForTests();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("2026-12-07-automation-owner-origin migration", () => {
  it("promotes existing no-maker jobs/timers/flows, preserves all other fields, keeps outside makers outside, is idempotent, and leaves post-migration no-maker items outside", async () => {
    sessionOrigins.set("agent:main:aa:ops-chat", "operator");

    const initialJobs: CronJob[] = [
      // 1. Operator-made job WITH payload.origin = "operator" (already operator)
      makeJob({
        id: "job-morning-briefing",
        name: "Morning briefing",
        createdBy: { provider: "webchat", senderId: "operator" },
        payload: { kind: "agentTurn", message: "briefing", origin: "operator" },
      }),
      // 2. Operator-made job WITHOUT payload.origin
      makeJob({
        id: "job-email-triage",
        name: "Email triage",
        createdBy: { provider: "webchat", senderId: "operator" },
        payload: { kind: "agentTurn", message: "triage" },
      }),
      // 3. A makerSessionKey job without payload.origin
      makeJob({
        id: "job-team-check",
        name: "Remote teams work check",
        makerSessionKey: "agent:main:aa:ops-chat",
        sessionTarget: "session:agent:main:aa:ops-chat",
        payload: { kind: "agentTurn", message: "check" },
      }),
      // 4. Disabled job with NO maker at all (like mai's Claude Code Report Watcher)
      makeJob({
        id: "job-disabled-watcher",
        name: "Claude Code Report Watcher",
        enabled: false,
        payload: { kind: "agentTurn", message: "watch" },
      }),
      // 5. Agent timer (sessionInput) with NO payload.origin
      makeJob({
        id: "timer-runner-58",
        name: "Timer: Runner 58",
        schedule: { kind: "at", at: "2026-12-08T01:00:00Z" },
        sessionTarget: "session:agent:daedalus:subagent:a2a-1",
        payload: {
          kind: "sessionInput",
          systemMessage: "check slot",
          uiMessage: "check",
          maxRuns: 1,
        },
      }),
      // 6. systemEvent main job with NO payload.origin
      makeJob({
        id: "job-main-reminder",
        name: "Main reminder",
        sessionTarget: "main",
        payload: { kind: "systemEvent", text: "remember" },
      }),
      // 7. Outside-maker job (recorded payload.origin = "contact")
      makeJob({
        id: "job-outside-origin",
        name: "Contact reminder",
        payload: { kind: "agentTurn", message: "ping", origin: "contact" },
      }),
      // 8. Outside-maker job (recorded external email creator, no payload.origin)
      makeJob({
        id: "job-outside-creator",
        name: "Email-created schedule",
        createdBy: { provider: "email", senderId: "stranger@example.com" },
        payload: { kind: "agentTurn", message: "ping" },
      }),
    ];
    await saveCronStore(cronPath, { version: 1, jobs: structuredClone(initialJobs) });

    // Seed orchestration.db flow_builds + trigger
    seedFlowBuild({
      id: "build-legacy-null",
      flowName: "github-email-triage",
      makerOrigin: null,
      withTrigger: true,
    });
    seedFlowBuild({ id: "build-already-op", flowName: "daily-digest", makerOrigin: "operator" });
    seedFlowBuild({
      id: "build-outside-contact",
      flowName: "contact-flow",
      makerOrigin: "contact",
    });

    // Dry-run counts BEFORE migration must match without mutating anything.
    const dryCron = countCronJobsForOwnerUpgrade((await loadCronStore(cronPath)).jobs, {
      sourceOrigin: (k) => sessionOrigins.get(k),
      isChannelOwner: (c) => c.provider === "telegram" && c.senderId === "1001",
      makerSessionIsInside: (k) => k.startsWith("agent:main:aa:") || k === "agent:main:main",
    });
    expect(dryCron).toEqual({ total: 8, promoted: 5, alreadyOperator: 1, outsideMaker: 2 });

    const dryFlows = countFlowBuildsForOwnerUpgrade(getOrchestrationDb());
    expect(dryFlows).toEqual({
      total: 3,
      promoted: 1,
      alreadyOperator: 1,
      outsideMaker: 1,
      triggersTotal: 1,
    });

    // Capture full flow_builds rows before migration to verify ONLY makerOrigin changes.
    const buildsBefore = getOrchestrationDb().prepare("SELECT * FROM flow_builds ORDER BY id").all() as Array<
      Record<string, unknown>
    >;

    // Boot 1: prepare + run migration.
    const logs: string[] = [];
    const migration = makeMigration();
    const logger = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) };
    const boot1 = await bootMigration([migration], logger);
    expect(boot1.results[0]?.outcome).toBe("ran");
    expect(boot1.results[0]?.verified).toBe(true);

    // Done-flag is recorded in player_one_meta.
    const marker = getPlayerOneDb()
      .prepare("SELECT value FROM player_one_meta WHERE key = ?")
      .get(playerOneMigrationMarkerKey(AUTOMATION_OWNER_ORIGIN_MIGRATION_ID));
    expect(marker).toBeDefined();

    // Check cron store: promoted jobs got ONLY payload.origin = "operator"; outside makers untouched.
    const afterCron = await loadCronStore(cronPath);
    const byId = new Map(afterCron.jobs.map((j) => [j.id, j]));
    const promotedIds = new Set([
      "job-email-triage",
      "job-team-check",
      "job-disabled-watcher",
      "timer-runner-58",
      "job-main-reminder",
    ]);
    for (const before of initialJobs) {
      const after = byId.get(before.id)!;
      if (promotedIds.has(before.id)) {
        expect(after.payload.origin, before.id).toBe("operator");
        // Verify NO other field was touched.
        const expected = structuredClone(before);
        expected.payload.origin = "operator";
        expect(after).toEqual(expected);
      } else {
        expect(after).toEqual(before);
      }
    }
    expect(byId.get("job-disabled-watcher")?.enabled).toBe(false);
    expect(byId.get("job-outside-origin")?.payload.origin).toBe("contact");
    expect(byId.get("job-outside-creator")?.payload.origin).toBeUndefined();

    // Check flow_builds: NULL row promoted to 'operator', outside row untouched, all other columns untouched.
    const buildsAfter = getOrchestrationDb().prepare("SELECT * FROM flow_builds ORDER BY id").all() as Array<
      Record<string, unknown>
    >;
    expect(buildsAfter).toEqual(
      buildsBefore.map((row) => (row.id === "build-legacy-null" ? { ...row, makerOrigin: "operator" } : row)),
    );
    // A run launched for the promoted legacy build (e.g. via its webhook trigger) now inherits operator.
    seedFlowRun("run-legacy-1", "build-legacy-null", "github-email-triage");
    expect(readFlowRunMakerOrigin("run-legacy-1")).toBe("operator");
    seedFlowRun("run-outside-1", "build-outside-contact", "contact-flow");
    expect(readFlowRunMakerOrigin("run-outside-1")).toBe("contact");

    // Log + one-time upgrade notice count both outside-maker cron jobs and outside-maker flow builds.
    expect(logs.some((line) => line.includes("promoted=5") && line.includes("outsideMaker=2"))).toBe(true);
    expect(logs.some((line) => line.includes("flow_builds promoted=1") && line.includes("outsideMaker=1"))).toBe(true);

    const pending = peekPendingAutomationOwnerUpgradeNotice();
    expect(pending).toEqual({
      cronPromoted: 5,
      cronOutsideMaker: 2,
      flowBuildsPromoted: 1,
      flowBuildsOutsideMaker: 1,
    });
    expect(formatAutomationOwnerUpgradeNotice(pending!)).toContain("2 scheduled job(s)/timer(s)");
    expect(formatAutomationOwnerUpgradeNotice(pending!)).toContain("1 flow build(s)");

    const notifySpy = vi.fn(async () => ({ ok: true }));
    expect(await announceAutomationOwnerUpgrade(notifySpy)).toBe(true);
    expect(notifySpy).toHaveBeenCalledTimes(1);
    // Second announce is a no-op.
    expect(await announceAutomationOwnerUpgrade(notifySpy)).toBe(false);
    expect(notifySpy).toHaveBeenCalledTimes(1);

    // Boot 2 (idempotency): add a post-migration no-maker job and flow build; second boot must NOT touch them.
    const postCron = await loadCronStore(cronPath);
    postCron.jobs.push(
      makeJob({
        id: "job-post-migration-no-maker",
        name: "Post-migration job without maker",
        payload: { kind: "agentTurn", message: "later" },
      }),
    );
    await saveCronStore(cronPath, postCron);
    seedFlowBuild({ id: "build-post-migration-null", flowName: "later-flow", makerOrigin: null });

    const boot2Logs: string[] = [];
    const boot2Logger = {
      info: (m: string) => boot2Logs.push(m),
      warn: (m: string) => boot2Logs.push(m),
    };
    const boot2 = await bootMigration([makeMigration()], boot2Logger);
    expect(boot2.results[0]?.outcome).toBe("already-marked");
    expect(boot2Logs).toEqual([]);

    // Post-migration no-maker job and flow build stay unstamped (outside).
    const finalCron = await loadCronStore(cronPath);
    expect(finalCron.jobs.find((j) => j.id === "job-post-migration-no-maker")?.payload.origin).toBeUndefined();
    const postBuild = getOrchestrationDb()
      .prepare("SELECT makerOrigin FROM flow_builds WHERE id = ?")
      .get("build-post-migration-null") as { makerOrigin: string | null };
    expect(postBuild.makerOrigin).toBeNull();
  });
});
