import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkOutsideTurnToolCall } from "../agents/tools/policy/outside-turn-gate.js";
import {
  holdRunTurnOrigin,
  readTurnOrigin,
  reportOriginFor,
  resetRunTurnOriginsForTest,
} from "../agents/turn-origin.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import {
  closeSessionsDb,
  dbReadEntry,
  dbUpsertEntry,
  setSessionsDbPathForTests,
} from "../config/sessions/sessions-db.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { countCronJobsForOwnerUpgrade } from "../cron/origin-migration.js";
import { loadCronStore, saveCronStore } from "../cron/store.js";
import type { CronJob } from "../cron/types.js";
import {
  countFlowBuildsForOwnerUpgrade,
  patchedFlowMakerOrigin,
  PRE_MAKER_ORIGIN_CUTOFF_ISO,
  readFlowRunMakerOrigin,
} from "../flowdown/builds/maker-origin.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { countJobsForOwnerUpgrade, isPositiveOperatorJobCreatorSession } from "../jobs/store/job-origin-migration.js";
import { readJobOrigin, readJobOriginForSession } from "../jobs/store/job-origin.js";
import { closePlayerOneDb, getPlayerOneDb } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  resolveOrchestrationDbPath,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { runtimeNoticeInputProvenance } from "../sessions/input-provenance.js";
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
 * Design Gate item 14 + Ops pre-roll contract + Ada B1/B2/S1/S2 rulings for `2026-12-07-automation-owner-origin`:
 * - mai-shaped fixture (`cron/jobs.json` with operator-made jobs with and without `payload.origin`,
 *   a `makerSessionKey` job, a disabled no-maker job, an agent `sessionInput` timer, a `systemEvent` job,
 *   a malformed job with missing `payload`, channel-created jobs including an unknown plugin channel,
 *   and recorded outside-maker jobs; `orchestration.db` with pre-#208 NULL `flow_builds` + trigger,
 *   post-#208 intentional NULL `flow_builds`, already-operator build, and outside-maker build).
 * - B1: only pre-#208 NULL flow builds (`createdAt < PRE_MAKER_ORIGIN_CUTOFF_ISO`) are promoted;
 *   post-#208 NULLs stay NULL (outside) and are counted separately; `patchedFlowMakerOrigin(null, "contact") === "contact"`.
 * - B2: channel-created jobs (`createdBy.provider !== "webchat"`) are skipped and left unstamped.
 * - S1: missing `payload` does not stall boot; `prepare` is strictly read-only and writes happen in `run()`.
 * - S2: `scripts/dry-run-automation-owner-upgrade.ts` is strictly read-only (zero writes / mtime changes).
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
  createdAt: string;
  withTrigger?: boolean;
}): void {
  const db = getOrchestrationDb();
  const nowMs = Date.parse(params.createdAt);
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
    params.createdAt,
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
      makerSessionIsInside: (sessionKey) => sessionKey.startsWith("agent:main:aa:") || sessionKey === "agent:main:main",
    }),
    orchestrationDb: () => getOrchestrationDb(),
  });
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "automation-owner-origin-"));
  prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = tempDir;
  claimGatewayProcessOwnership();
  cronPath = path.join(tempDir, "cron", "jobs.json");
  closePlayerOneDb();
  setOrchestrationDbPathForTests(resolveOrchestrationDbPath({ stateDir: tempDir }));
  sessionOrigins.clear();
  resetPendingAutomationOwnerUpgradeNoticeForTests();
});

afterEach(() => {
  closePlayerOneDb();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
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
  it("records contact when patching a NULL flow build from a contact turn (B1)", () => {
    expect(patchedFlowMakerOrigin(null, "contact")).toBe("contact");
    expect(patchedFlowMakerOrigin(undefined, "contact")).toBe("contact");
    expect(patchedFlowMakerOrigin(null, "operator")).toBeNull();
    expect(patchedFlowMakerOrigin(null, null)).toBeNull();
  });

  it("promotes pre-#208 automations, skips channel creators and post-#208 NULL builds, tolerates missing payload, keeps prepare read-only, is idempotent, and dry-run writes nothing", async () => {
    sessionOrigins.set("agent:main:aa:ops-chat", "operator");

    const malformedNoPayload = {
      id: "job-missing-payload",
      name: "Malformed legacy job",
      enabled: false,
      createdAtMs: 1_760_000_000_000,
      updatedAtMs: 1_760_000_000_500,
      schedule: { kind: "cron", expr: "0 8 * * *" },
      sessionTarget: "isolated",
      wakeMode: "now",
      state: {},
    } as unknown as CronJob;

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
        payload: { kind: "sessionInput", systemMessage: "check slot", uiMessage: "check", maxRuns: 1 },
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
      // 8. External/plugin channel creator (B2: skipped and left unstamped)
      makeJob({
        id: "job-plugin-channel-stranger",
        name: "Plugin channel timer",
        createdBy: { provider: "telegram-plugin", senderId: "stranger" },
        payload: { kind: "sessionInput", systemMessage: "ping", uiMessage: "ping", maxRuns: 1 },
      }),
      // 9. Email channel creator (B2: skipped and left unstamped)
      makeJob({
        id: "job-email-creator",
        name: "Email-created schedule",
        createdBy: { provider: "email", senderId: "stranger@example.com" },
        payload: { kind: "agentTurn", message: "ping" },
      }),
      // 10. Malformed job with missing payload (S1: must not crash or stall boot)
      malformedNoPayload,
    ];
    await saveCronStore(cronPath, { version: 1, jobs: structuredClone(initialJobs) });

    // Seed orchestration.db flow_builds: pre-#208 NULL, post-#208 NULL (B1), already operator, outside contact.
    seedFlowBuild({
      id: "build-pre208-null",
      flowName: "github-email-triage",
      makerOrigin: null,
      createdAt: "2026-11-20T10:00:00.000Z",
      withTrigger: true,
    });
    seedFlowBuild({
      id: "build-post208-null",
      flowName: "post-cutoff-unattributed",
      makerOrigin: null,
      createdAt: "2026-12-01T10:00:00.000Z",
    });
    seedFlowBuild({
      id: "build-already-op",
      flowName: "daily-digest",
      makerOrigin: "operator",
      createdAt: "2026-12-02T10:00:00.000Z",
    });
    seedFlowBuild({
      id: "build-outside-contact",
      flowName: "contact-flow",
      makerOrigin: "contact",
      createdAt: "2026-12-03T10:00:00.000Z",
    });

    // Dry-run counts BEFORE migration must match without mutating anything.
    const dryCron = countCronJobsForOwnerUpgrade((await loadCronStore(cronPath)).jobs, {
      sourceOrigin: (k) => sessionOrigins.get(k),
      makerSessionIsInside: (k) => k.startsWith("agent:main:aa:") || k === "agent:main:main",
    });
    expect(dryCron).toEqual({
      total: 10,
      promoted: 5,
      alreadyOperator: 1,
      outsideMaker: 1,
      channelCreatorSkipped: 2,
      missingPayload: 1,
    });

    const dryFlows = countFlowBuildsForOwnerUpgrade(getOrchestrationDb());
    expect(dryFlows).toEqual({
      total: 4,
      promoted: 1,
      alreadyOperator: 1,
      outsideMaker: 1,
      postCutoffNull: 1,
      triggersTotal: 1,
    });

    // S2: verify the CLI dry-run script is strictly read-only (zero writes, orphan temp file untouched).
    const orphanTmp = path.join(tempDir, "cron", "jobs.json.orphan.tmp");
    fs.writeFileSync(orphanTmp, "orphan");
    const cronStatBefore = fs.statSync(cronPath);
    // Plant a 0-byte root stub like mai's `<stateDir>/orchestration.db` so the dry-run
    // proves it opens the canonical `<stateDir>/jobs/orchestration.db`.
    fs.writeFileSync(path.join(tempDir, "orchestration.db"), "");
    const orchDbPath = resolveOrchestrationDbPath({ stateDir: tempDir });
    const orchStatBefore = fs.statSync(orchDbPath);
    const scriptPath = path.resolve(import.meta.dirname, "../../scripts/dry-run-automation-owner-upgrade.ts");
    const tsxBin = path.resolve(import.meta.dirname, "../../node_modules/.bin/tsx");
    const stdout = execFileSync(tsxBin, [scriptPath], {
      env: { ...process.env, PLAYER_ONE_STATE_DIR: tempDir, PLAYER_ONE_CONFIG_PATH: path.join(tempDir, "1p.json") },
      encoding: "utf8",
    });
    const report = JSON.parse(stdout) as {
      stores: {
        cron: { wouldFlag: number; channelCreatorSkipped: number; missingPayload: number; outsideMaker: number };
        flows: {
          preMakerOriginCutoffIso: string;
          wouldFlagBuilds: number;
          postCutoffNullBuilds: number;
          outsideMakerBuilds: number;
        };
      };
    };
    expect(report.stores.cron.wouldFlag).toBe(5);
    expect(report.stores.cron.channelCreatorSkipped).toBe(2);
    expect(report.stores.cron.missingPayload).toBe(1);
    expect(report.stores.cron.outsideMaker).toBe(1);
    expect(report.stores.flows.preMakerOriginCutoffIso).toBe(PRE_MAKER_ORIGIN_CUTOFF_ISO);
    expect(report.stores.flows.wouldFlagBuilds).toBe(1);
    expect(report.stores.flows.postCutoffNullBuilds).toBe(1);
    expect(report.stores.flows.outsideMakerBuilds).toBe(1);
    expect(fs.existsSync(orphanTmp)).toBe(true);
    expect(fs.existsSync(path.join(tempDir, "1p.db"))).toBe(false);
    expect(fs.statSync(cronPath).mtimeMs).toBe(cronStatBefore.mtimeMs);
    expect(fs.statSync(orchDbPath).mtimeMs).toBe(orchStatBefore.mtimeMs);
    fs.rmSync(orphanTmp);

    // S1: verify `prepare` alone writes NOTHING to cron/jobs.json.
    const logs: string[] = [];
    const migration = makeMigration();
    const logger = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) };
    const cronRawBeforePrepare = fs.readFileSync(cronPath, "utf8");
    const prepared = await preparePlayerOneMigrations({ migrations: [migration], log: logger });
    expect(fs.readFileSync(cronPath, "utf8")).toBe(cronRawBeforePrepare);

    // Capture full flow_builds rows before run to verify ONLY makerOrigin on pre-#208 NULL changes.
    const buildsBefore = getOrchestrationDb().prepare("SELECT * FROM flow_builds ORDER BY id").all() as Array<
      Record<string, unknown>
    >;

    // Boot 1: run migration (writes cron store + flow_builds right before done-flag).
    const boot1 = runPlayerOneMigrations({ migrations: [migration], log: logger, prepared });
    expect(boot1.results[0]?.outcome).toBe("ran");
    expect(boot1.results[0]?.verified).toBe(true);

    // Done-flag is recorded in player_one_meta.
    const marker = getPlayerOneDb()
      .prepare("SELECT value FROM player_one_meta WHERE key = ?")
      .get(playerOneMigrationMarkerKey(AUTOMATION_OWNER_ORIGIN_MIGRATION_ID));
    expect(marker).toBeDefined();

    // Check cron store: promoted jobs got ONLY payload.origin = "operator"; channel creators & outside makers untouched.
    const afterCron = JSON.parse(fs.readFileSync(cronPath, "utf8")) as { jobs: CronJob[] };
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
        const expected = structuredClone(before);
        expected.payload.origin = "operator";
        expect(after).toEqual(expected);
      } else {
        expect(after).toEqual(before);
      }
    }
    expect(byId.get("job-disabled-watcher")?.enabled).toBe(false);
    expect(byId.get("job-outside-origin")?.payload.origin).toBe("contact");
    expect(byId.get("job-plugin-channel-stranger")?.payload.origin).toBeUndefined();
    expect(byId.get("job-email-creator")?.payload.origin).toBeUndefined();

    // Check flow_builds: ONLY pre-#208 NULL promoted; post-#208 NULL stays NULL; outside row untouched.
    const buildsAfter = getOrchestrationDb().prepare("SELECT * FROM flow_builds ORDER BY id").all() as Array<
      Record<string, unknown>
    >;
    expect(buildsAfter).toEqual(
      buildsBefore.map((row) => (row.id === "build-pre208-null" ? { ...row, makerOrigin: "operator" } : row)),
    );
    seedFlowRun("run-legacy-1", "build-pre208-null", "github-email-triage");
    expect(readFlowRunMakerOrigin("run-legacy-1")).toBe("operator");
    seedFlowRun("run-post208-1", "build-post208-null", "post-cutoff-unattributed");
    expect(readFlowRunMakerOrigin("run-post208-1")).toBeUndefined();
    seedFlowRun("run-outside-1", "build-outside-contact", "contact-flow");
    expect(readFlowRunMakerOrigin("run-outside-1")).toBe("contact");

    // Log + one-time upgrade notice count outside-maker cron jobs, outside-maker flow builds, and post-#208 NULL builds.
    expect(logs.some((line) => line.includes("promoted=5") && line.includes("channelCreatorSkipped=2"))).toBe(true);
    expect(logs.some((line) => line.includes("flow_builds promoted=1") && line.includes("postCutoffNull=1"))).toBe(
      true,
    );

    const pending = peekPendingAutomationOwnerUpgradeNotice();
    expect(pending).toEqual({
      cronPromoted: 5,
      cronOutsideMaker: 1,
      cronChannelCreatorSkipped: 2,
      flowBuildsPromoted: 1,
      flowBuildsOutsideMaker: 1,
      flowBuildsPostCutoffNull: 1,
      jobsPromoted: 0,
      jobsExcluded: 0,
    });
    const formatted = formatAutomationOwnerUpgradeNotice(pending!);
    expect(formatted).toContain("1 scheduled job(s)/timer(s)");
    expect(formatted).toContain("1 flow build(s)");
    expect(formatted).toContain("1 post-#208 unattributed flow build(s)");

    const notifySpy = vi.fn(async () => ({ ok: true }));
    expect(await announceAutomationOwnerUpgrade(notifySpy)).toBe(true);
    expect(notifySpy).toHaveBeenCalledTimes(1);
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
    seedFlowBuild({
      id: "build-post-migration-null",
      flowName: "later-flow",
      makerOrigin: null,
      createdAt: "2026-11-01T10:00:00.000Z",
    });

    const boot2Logs: string[] = [];
    const boot2Logger = { info: (m: string) => boot2Logs.push(m), warn: (m: string) => boot2Logs.push(m) };
    const boot2 = await bootMigration([makeMigration()], boot2Logger);
    expect(boot2.results[0]?.outcome).toBe("already-marked");
    expect(boot2Logs).toEqual([]);

    const finalCron = JSON.parse(fs.readFileSync(cronPath, "utf8")) as { jobs: CronJob[] };
    expect(finalCron.jobs.find((j) => j.id === "job-post-migration-no-maker")?.payload.origin).toBeUndefined();
    const postBuild = getOrchestrationDb()
      .prepare("SELECT makerOrigin FROM flow_builds WHERE id = ?")
      .get("build-post-migration-null") as { makerOrigin: string | null };
    expect(postBuild.makerOrigin).toBeNull();
  });

  it("back-stamps only plain UUID local dashboard harness rows once, leaves binding/settings/spawned/channel/non-local rows untouched, and dry-run reports counts without writing", async () => {
    const sessionsDbPath = path.join(tempDir, "sessions.db");
    setSessionsDbPathForTests(sessionsDbPath);

    // Write a minimal 1p.json marking one agent remote/imported and one sandboxed so both
    // live migration and read-only dry-run classify non-local agents identically.
    const cfgPath = path.join(tempDir, "1p.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        agents: {
          list: [
            { id: "agy-pc" },
            { id: "claude" },
            { id: "remote-helper", runtime: { type: "a2a" } },
            { id: "jailed-helper", sandbox: { mode: "all" } },
          ],
        },
      }),
    );

    const makeAcpEntry = (id: string, agent: string, overrides: Partial<SessionEntry> = {}): SessionEntry => ({
      sessionId: `sess-${id}`,
      updatedAt: 1_760_000_000_123,
      acp: {
        backend: "arc-harness",
        agent,
        runtimeSessionName: `rt-${id}`,
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1_760_000_000_123,
      },
      ...overrides,
    });

    const agyStore = resolveStorePath(undefined, { agentId: "agy-pc" });
    const claudeStore = resolveStorePath(undefined, { agentId: "claude" });
    const remoteStore = resolveStorePath(undefined, { agentId: "remote-helper" });
    const jailedStore = resolveStorePath(undefined, { agentId: "jailed-helper" });

    // Eligible dashboard-opened rows (2): plain UUID, no starter, no origin, local agent.
    const keyDashWithOwnerAuth = "agent:agy-pc:acp:11111111-1111-4111-8111-111111111111";
    const entryDashWithOwnerAuth = makeAcpEntry("dash-1", "antigravity", {
      ownerAuthority: true,
      label: "Dashboard chat 1",
    });
    const keyDashNoOwnerAuth = "agent:claude:acp:22222222-2222-4222-8222-222222222222";
    const entryDashNoOwnerAuth = makeAcpEntry("dash-2", "claude", {
      channel: "webchat",
      origin: { provider: "webchat", surface: "webchat" },
    });

    // Excluded rows:
    // 1. Channel-bound persistent ACP row with no starter & no origin
    const keyBinding = "agent:claude:acp:binding:telegram:default:0123456789abcdef";
    const entryBinding = makeAcpEntry("binding-1", "claude");
    // 2. Settings stub row
    const keySettings = "agent:claude:acp:settings";
    const entrySettings = makeAcpEntry("settings-1", "claude");
    // 3. Agent-spawned row with existing contact origin
    const keySpawnedContact = "agent:claude:acp:33333333-3333-4333-8333-333333333333";
    const entrySpawnedContact = makeAcpEntry("spawned-contact", "claude", {
      spawnedBy: "agent:main:telegram:dm:contact-1",
      messageOrigin: "contact",
    });
    // 4. Agent-spawned row with starter and NO origin
    const keySpawnedNoOrigin = "agent:claude:acp:44444444-4444-4444-8444-444444444444";
    const entrySpawnedNoOrigin = makeAcpEntry("spawned-no-origin", "claude", {
      spawnedBy: "agent:main:main",
    });
    // 5. Already operator-stamped row
    const keyAlreadyOp = "agent:claude:acp:55555555-5555-4555-8555-555555555555";
    const entryAlreadyOp = makeAcpEntry("already-op", "claude", {
      messageOrigin: "operator",
    });
    // 6. Legacy operatorDeviceDenial row (counts as recorded outside origin)
    const keyLegacyDenial = "agent:claude:acp:66666666-6666-4666-8666-666666666666";
    const entryLegacyDenial = makeAcpEntry("legacy-denial", "claude", {
      operatorDeviceDenial: "contact",
    });
    // 7. External-channel row with plain UUID key
    const keyExternalChannel = "agent:claude:acp:77777777-7777-4777-8777-777777777777";
    const entryExternalChannel = makeAcpEntry("external-ch", "claude", {
      channel: "telegram",
    });
    // 8. Remote/imported agent row
    const keyRemoteAgent = "agent:remote-helper:acp:88888888-8888-4888-8888-888888888888";
    const entryRemoteAgent = makeAcpEntry("remote-agent", "claude");
    // 9. Sandboxed agent row
    const keyJailedAgent = "agent:jailed-helper:acp:99999999-9999-4999-8999-999999999999";
    const entryJailedAgent = makeAcpEntry("jailed-agent", "claude");

    const seeded: Array<[string, string, SessionEntry]> = [
      [agyStore, keyDashWithOwnerAuth, entryDashWithOwnerAuth],
      [claudeStore, keyDashNoOwnerAuth, entryDashNoOwnerAuth],
      [claudeStore, keyBinding, entryBinding],
      [claudeStore, keySettings, entrySettings],
      [claudeStore, keySpawnedContact, entrySpawnedContact],
      [claudeStore, keySpawnedNoOrigin, entrySpawnedNoOrigin],
      [claudeStore, keyAlreadyOp, entryAlreadyOp],
      [claudeStore, keyLegacyDenial, entryLegacyDenial],
      [claudeStore, keyExternalChannel, entryExternalChannel],
      [remoteStore, keyRemoteAgent, entryRemoteAgent],
      [jailedStore, keyJailedAgent, entryJailedAgent],
    ];
    const beforeRows = new Map<string, SessionEntry>();
    for (const [storePath, key, entry] of seeded) {
      expect(dbUpsertEntry(storePath, key, entry)).toBe(true);
      const stored = dbReadEntry(storePath, key);
      expect(stored).toBeDefined();
      beforeRows.set(key, structuredClone(stored!));
    }

    // Dry-run script reports dashboardHarnessSessions separately and writes nothing to sessions.db.
    const sessionsStatBefore = fs.statSync(sessionsDbPath);
    const scriptPath = path.resolve(import.meta.dirname, "../../scripts/dry-run-automation-owner-upgrade.ts");
    const tsxBin = path.resolve(import.meta.dirname, "../../node_modules/.bin/tsx");
    const stdout = execFileSync(tsxBin, [scriptPath], {
      env: { ...process.env, PLAYER_ONE_STATE_DIR: tempDir, PLAYER_ONE_CONFIG_PATH: cfgPath },
      encoding: "utf8",
    });
    const report = JSON.parse(stdout) as {
      stores: {
        dashboardHarnessSessions: {
          exists: boolean;
          totalAcpRows: number;
          wouldFlag: number;
          alreadyOperator: number;
          hasOtherOrigin: number;
          hasStarter: number;
          notDashboardKey: number;
          externalChannel: number;
          nonLocalOrHosted: number;
          wouldFlagKeys: string[];
        };
      };
    };
    expect(report.stores.dashboardHarnessSessions).toMatchObject({
      exists: true,
      totalAcpRows: 11,
      wouldFlag: 2,
      alreadyOperator: 1,
      hasOtherOrigin: 2,
      hasStarter: 1,
      notDashboardKey: 2,
      externalChannel: 1,
      nonLocalOrHosted: 2,
      wouldFlagKeys: [keyDashWithOwnerAuth, keyDashNoOwnerAuth],
    });
    expect(fs.statSync(sessionsDbPath).mtimeMs).toBe(sessionsStatBefore.mtimeMs);

    const migration = createAutomationOwnerOriginMigration({
      loadConfig: () => ({}),
      cronStorePath: () => cronPath,
      cronOriginOptions: () => ({
        sourceOrigin: () => undefined,
        makerSessionIsInside: () => false,
      }),
      orchestrationDb: () => getOrchestrationDb(),
      harnessOriginOptions: () => ({
        isLocalAgent: (agentId) => agentId !== "remote-helper" && agentId !== "jailed-helper",
        isHostedSession: () => false,
      }),
    });

    // Prepare alone writes NOTHING to sessions.db.
    const logs: string[] = [];
    const logger = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) };
    const prepared = await preparePlayerOneMigrations({ migrations: [migration], log: logger });
    expect(dbReadEntry(agyStore, keyDashWithOwnerAuth)?.messageOrigin).toBeUndefined();
    expect(dbReadEntry(claudeStore, keyDashNoOwnerAuth)?.messageOrigin).toBeUndefined();

    // Boot 1: runs migration and stamps ONLY the 2 eligible dashboard harness rows.
    const boot1 = runPlayerOneMigrations({ migrations: [migration], log: logger, prepared });
    expect(boot1.results[0]?.outcome).toBe("ran");
    expect(boot1.results[0]?.verified).toBe(true);

    // Eligible rows gained ONLY `messageOrigin: "operator"`; every other field (including updatedAt) stayed identical.
    expect(dbReadEntry(agyStore, keyDashWithOwnerAuth)).toEqual({
      ...beforeRows.get(keyDashWithOwnerAuth),
      messageOrigin: "operator",
    });
    expect(dbReadEntry(claudeStore, keyDashNoOwnerAuth)).toEqual({
      ...beforeRows.get(keyDashNoOwnerAuth),
      messageOrigin: "operator",
    });

    // All excluded rows stayed completely untouched.
    expect(dbReadEntry(claudeStore, keyBinding)).toEqual(beforeRows.get(keyBinding));
    expect(dbReadEntry(claudeStore, keySettings)).toEqual(beforeRows.get(keySettings));
    expect(dbReadEntry(claudeStore, keySpawnedContact)).toEqual(beforeRows.get(keySpawnedContact));
    expect(dbReadEntry(claudeStore, keySpawnedNoOrigin)).toEqual(beforeRows.get(keySpawnedNoOrigin));
    expect(dbReadEntry(claudeStore, keyAlreadyOp)).toEqual(beforeRows.get(keyAlreadyOp));
    expect(dbReadEntry(claudeStore, keyLegacyDenial)).toEqual(beforeRows.get(keyLegacyDenial));
    expect(dbReadEntry(claudeStore, keyExternalChannel)).toEqual(beforeRows.get(keyExternalChannel));
    expect(dbReadEntry(remoteStore, keyRemoteAgent)).toEqual(beforeRows.get(keyRemoteAgent));
    expect(dbReadEntry(jailedStore, keyJailedAgent)).toEqual(beforeRows.get(keyJailedAgent));

    expect(
      logs.some(
        (line) =>
          line.includes("dashboard harness sessions promoted=2") &&
          line.includes(keyDashWithOwnerAuth) &&
          line.includes(keyDashNoOwnerAuth),
      ),
    ).toBe(true);

    // Boot 2 (idempotency): add a new unstamped dashboard-shaped row after the done-flag; second run is a no-op.
    const keyPostMigration = "agent:claude:acp:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const entryPostMigration = makeAcpEntry("post-mig", "claude");
    expect(dbUpsertEntry(claudeStore, keyPostMigration, entryPostMigration)).toBe(true);
    const beforePostMigration = structuredClone(dbReadEntry(claudeStore, keyPostMigration)!);

    const boot2Logs: string[] = [];
    const boot2Logger = { info: (m: string) => boot2Logs.push(m), warn: (m: string) => boot2Logs.push(m) };
    const boot2 = await bootMigration([migration], boot2Logger);
    expect(boot2.results[0]?.outcome).toBe("already-marked");
    expect(boot2Logs).toEqual([]);
    expect(dbReadEntry(claudeStore, keyPostMigration)).toEqual(beforePostMigration);
  });

  it("stamps pre-origin jobs only for positively operator creators (allowlist), excludes contact-root subagents and openai-user, reports dry-run jobs line, and lets resumed old jobs spawn and exec", async () => {
    const orchDb = getOrchestrationDb();
    const orchDbPath = resolveOrchestrationDbPath({ stateDir: tempDir });
    fs.writeFileSync(path.join(tempDir, "orchestration.db"), "");
    const sessionsDbPath = path.join(tempDir, "sessions.db");
    setSessionsDbPathForTests(sessionsDbPath);
    const cfgPath = path.join(tempDir, "1p.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        agents: {
          list: [
            { id: "main" },
            { id: "remote-helper", runtime: { type: "a2a" } },
            { id: "jailed-helper", sandbox: { mode: "all" } },
          ],
        },
      }),
      "utf8",
    );

    const mainStore = resolveStorePath(undefined, { agentId: "main" });
    // Seed session rows in sessions.db for lineage and recorded-origin checks.
    const aaChatKey = "agent:main:aa:11111111-1111-4111-8111-111111111111";
    const helperFromAaKey = "agent:main:subagent:helper-from-aa";
    const grandchildFromAaKey = "agent:main:subagent:grandchild-from-aa";
    const recordedOpCreatorKey = "agent:main:custom-recorded-op";
    const contactChatKey = "agent:main:whatsapp:direct:+35699123456";
    const helperFromContactKey = "agent:main:subagent:helper-from-contact";
    const helperOrphanKey = "agent:main:subagent:helper-no-lineage";
    const helperMovedFromContactKey = "agent:main:subagent:helper-moved-from-contact";
    const seedSession = (key: string, entry: Partial<SessionEntry>) => {
      expect(
        dbUpsertEntry(mainStore, key, {
          sessionId: `sess-${key}`,
          updatedAt: 1_760_000_000_000,
          ...entry,
        }),
      ).toBe(true);
    };
    seedSession(aaChatKey, {});
    seedSession(helperFromAaKey, { spawnedBy: aaChatKey });
    seedSession(grandchildFromAaKey, { spawnedBy: helperFromAaKey });
    seedSession(recordedOpCreatorKey, { messageOrigin: "operator" });
    seedSession(contactChatKey, {});
    seedSession(helperFromContactKey, { spawnedBy: contactChatKey });
    seedSession(helperOrphanKey, {});
    // A contact-spawned helper later moved under an operator chat must still fail closed.
    seedSession(helperMovedFromContactKey, { spawnedBy: contactChatKey, reportsTo: aaChatKey });

    const seedJob = (params: {
      id: string;
      createdBySession: string | null;
      origin?: string | null;
      operatorDeviceDenial?: string | null;
      coordinatorSessionKey?: string;
      workerSessionKey?: string;
      status?: string;
      updatedAt?: string;
    }) => {
      const createdAt = "2026-11-10T12:00:00.000Z";
      const updatedAt = params.updatedAt ?? "2026-11-11T15:00:00.000Z";
      orchDb
        .prepare(
          `INSERT INTO jobs (
            id, title, description, status, createdAt, updatedAt, workspaces, team, runs,
            createdBySession, operatorDeviceDenial, origin
          ) VALUES (?, ?, ?, ?, ?, ?, '[]', '{}', '[]', ?, ?, ?)`,
        )
        .run(
          params.id,
          `Job ${params.id}`,
          "description",
          params.status ?? "cancelled",
          createdAt,
          updatedAt,
          params.createdBySession,
          params.operatorDeviceDenial ?? null,
          params.origin ?? null,
        );
      if (params.coordinatorSessionKey) {
        orchDb
          .prepare(
            `INSERT INTO runs (id, jobId, instruction, createdAt, status, tasks, dependsOn, coordinatorSessionKey)
             VALUES (?, ?, 'run', ?, 'cancelled', '[]', '[]', ?)`,
          )
          .run(`run-${params.id}`, params.id, createdAt, params.coordinatorSessionKey);
      }
      if (params.workerSessionKey) {
        orchDb
          .prepare(
            `INSERT INTO job_worker_runs (workerSessionKey, jobId, runId, taskId, agentId, status, spawnedAt)
             VALUES (?, ?, ?, ?, 'coder', 'cancelled', ?)`,
          )
          .run(params.workerSessionKey, params.id, `run-${params.id}`, `task-${params.id}`, createdAt);
      }
    };

    // Eligible allowlisted creators (5):
    // 1. unrecorded main, 2. unrecorded aa:*, 3. unrecorded webchat:*,
    // 4. recorded messageOrigin='operator', 5. agent-made helper walking lineage to aa:*.
    const insideMainCoord = "agent:coordinator:subagent:job-old-main-r1";
    const insideMainWorker = "agent:coder:subagent:job-old-main-r1-w1";
    seedJob({
      id: "job-old-main",
      createdBySession: "agent:main:main",
      coordinatorSessionKey: insideMainCoord,
      workerSessionKey: insideMainWorker,
      updatedAt: "2026-11-11T09:00:00.000Z",
    });
    seedJob({
      id: "job-old-aa",
      createdBySession: aaChatKey,
      updatedAt: "2026-11-11T10:00:00.000Z",
    });
    seedJob({
      id: "job-old-webchat",
      createdBySession: "agent:main:webchat:session-1",
    });
    seedJob({
      id: "job-old-recorded-op",
      createdBySession: recordedOpCreatorKey,
    });
    seedJob({
      id: "job-old-helper-from-aa",
      createdBySession: grandchildFromAaKey,
    });

    // Excluded (11): contact chat, subagent whose root is a contact chat, moved contact helper,
    // orphan subagent with no lineage, openai-user API turn, unattributed probe/compile key,
    // voice, a2a, non-local agent, missing creator, legacy operatorDeviceDenial.
    const contactJobCoord = "agent:coordinator:subagent:job-old-contact-r1";
    const contactJobWorker = "agent:coder:subagent:job-old-contact-r1-w1";
    seedJob({
      id: "job-old-contact-wa",
      createdBySession: contactChatKey,
      coordinatorSessionKey: contactJobCoord,
      workerSessionKey: contactJobWorker,
    });
    seedJob({
      id: "job-old-subagent-from-contact",
      createdBySession: helperFromContactKey,
    });
    seedJob({
      id: "job-old-subagent-moved-from-contact",
      createdBySession: helperMovedFromContactKey,
    });
    seedJob({
      id: "job-old-subagent-orphan",
      createdBySession: helperOrphanKey,
    });
    seedJob({
      id: "job-old-openai-user",
      createdBySession: "agent:main:openai-user:req-99",
    });
    seedJob({
      id: "job-old-probe",
      createdBySession: "agent:main:probe-1234",
    });
    seedJob({
      id: "job-old-voice",
      createdBySession: "agent:main:voice:call-77",
    });
    seedJob({
      id: "job-old-a2a",
      createdBySession: "agent:main:a2a:deadbeef01",
    });
    seedJob({
      id: "job-old-remote-agent",
      createdBySession: "agent:remote-helper:main",
    });
    seedJob({
      id: "job-old-no-creator",
      createdBySession: null,
    });
    seedJob({
      id: "job-old-legacy-denial",
      createdBySession: "agent:main:main",
      operatorDeviceDenial: "contact",
    });

    // Already stamped rows (never overwritten).
    seedJob({
      id: "job-already-op",
      createdBySession: "agent:main:main",
      origin: "operator",
    });
    seedJob({
      id: "job-already-contact",
      createdBySession: "agent:main:main",
      origin: "contact",
    });

    // Allowlist unit checks: main excluded under dmScope='main', openai-user and contact-root subagents excluded.
    expect(isPositiveOperatorJobCreatorSession("agent:main:main", { dmScope: "main" })).toBe(false);
    expect(isPositiveOperatorJobCreatorSession("agent:main:main", { dmScope: "per-channel-peer" })).toBe(true);
    expect(isPositiveOperatorJobCreatorSession("agent:main:openai-user:req-99")).toBe(false);
    expect(
      isPositiveOperatorJobCreatorSession(helperFromContactKey, {
        readSessionEntry: (key) => dbReadEntry(mainStore, key),
      }),
    ).toBe(false);
    expect(
      isPositiveOperatorJobCreatorSession(grandchildFromAaKey, {
        readSessionEntry: (key) => dbReadEntry(mainStore, key),
      }),
    ).toBe(true);

    // Dry-run script reports stores.jobs accurately (including sessions.db lineage walk) and writes zero bytes.
    const orchStatBefore = fs.statSync(orchDbPath);
    const sessionsStatBefore = fs.statSync(sessionsDbPath);
    const scriptPath = path.resolve(import.meta.dirname, "../../scripts/dry-run-automation-owner-upgrade.ts");
    const tsxBin = path.resolve(import.meta.dirname, "../../node_modules/.bin/tsx");
    const stdout = execFileSync(tsxBin, [scriptPath], {
      env: { ...process.env, PLAYER_ONE_STATE_DIR: tempDir, PLAYER_ONE_CONFIG_PATH: cfgPath },
      encoding: "utf8",
    });
    const report = JSON.parse(stdout) as {
      stores: {
        jobs: {
          exists: boolean;
          total: number;
          wouldFlag: number;
          alreadyOperator: number;
          alreadyOutsideOrigin: number;
          excluded: number;
          excludedMissingCreator: number;
          excludedLegacyDenial: number;
          excludedOutsideCreator: number;
        };
      };
    };
    expect(report.stores.jobs).toMatchObject({
      exists: true,
      total: 18,
      wouldFlag: 5,
      alreadyOperator: 1,
      alreadyOutsideOrigin: 1,
      excluded: 11,
      excludedMissingCreator: 1,
      excludedLegacyDenial: 1,
      excludedOutsideCreator: 9,
    });
    expect(fs.statSync(orchDbPath).mtimeMs).toBe(orchStatBefore.mtimeMs);
    expect(fs.statSync(sessionsDbPath).mtimeMs).toBe(sessionsStatBefore.mtimeMs);

    const migration = createAutomationOwnerOriginMigration({
      loadConfig: () => ({}),
      cronStorePath: () => cronPath,
      cronOriginOptions: () => ({
        sourceOrigin: () => undefined,
        makerSessionIsInside: () => false,
      }),
      orchestrationDb: () => getOrchestrationDb(),
      jobOriginOptions: () => ({
        readSessionEntry: (key) => dbReadEntry(mainStore, key),
        isLocalAgent: (agentId) => agentId !== "remote-helper" && agentId !== "jailed-helper",
        isHostedSession: () => false,
      }),
    });

    // Prepare alone writes NOTHING.
    const logs: string[] = [];
    const logger = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) };
    const prepared = await preparePlayerOneMigrations({ migrations: [migration], log: logger });
    expect(readJobOrigin("job-old-main")).toBeUndefined();
    expect(readJobOrigin("job-old-helper-from-aa")).toBeUndefined();

    // Boot 1: stamps ONLY the 5 positively-operator jobs, leaves updatedAt untouched, counts excluded rows.
    const boot1 = runPlayerOneMigrations({ migrations: [migration], log: logger, prepared });
    expect(boot1.results[0]?.outcome).toBe("ran");
    expect(boot1.results[0]?.verified).toBe(true);

    expect(readJobOrigin("job-old-main")).toBe("operator");
    expect(readJobOrigin("job-old-aa")).toBe("operator");
    expect(readJobOrigin("job-old-webchat")).toBe("operator");
    expect(readJobOrigin("job-old-recorded-op")).toBe("operator");
    expect(readJobOrigin("job-old-helper-from-aa")).toBe("operator");
    const mainRow = orchDb.prepare("SELECT updatedAt FROM jobs WHERE id = ?").get("job-old-main") as {
      updatedAt: string;
    };
    expect(mainRow.updatedAt).toBe("2026-11-11T09:00:00.000Z");

    // Excluded jobs stay outside; already-stamped rows keep their exact origin.
    expect(readJobOrigin("job-old-contact-wa")).toBeUndefined();
    expect(readJobOrigin("job-old-subagent-from-contact")).toBeUndefined();
    expect(readJobOrigin("job-old-subagent-moved-from-contact")).toBeUndefined();
    expect(readJobOrigin("job-old-subagent-orphan")).toBeUndefined();
    expect(readJobOrigin("job-old-openai-user")).toBeUndefined();
    expect(readJobOrigin("job-old-probe")).toBeUndefined();
    expect(readJobOrigin("job-old-voice")).toBeUndefined();
    expect(readJobOrigin("job-old-a2a")).toBeUndefined();
    expect(readJobOrigin("job-old-remote-agent")).toBeUndefined();
    expect(readJobOrigin("job-old-no-creator")).toBeUndefined();
    expect(readJobOrigin("job-old-legacy-denial")).toBe("contact");
    expect(readJobOrigin("job-already-op")).toBe("operator");
    expect(readJobOrigin("job-already-contact")).toBe("contact");
    expect(
      logs.some(
        (line) =>
          line.includes("jobs promoted=5") &&
          line.includes("excluded=11") &&
          line.includes("missingCreator=1") &&
          line.includes("legacyDenial=1") &&
          line.includes("outsideCreator=9"),
      ),
    ).toBe(true);
    expect(peekPendingAutomationOwnerUpgradeNotice()?.jobsExcluded).toBe(11);
    expect(peekPendingAutomationOwnerUpgradeNotice()?.jobsPromoted).toBe(5);

    // Resumed old inside job: coordinator session row has no messageOrigin, falls back to migrated job.origin='operator',
    // and passes dispatch gate for both task_spawn_worker (coordinator) and exec (worker).
    resetRunTurnOriginsForTest();
    expect(readJobOriginForSession(insideMainCoord)).toBe("operator");
    expect(readJobOriginForSession(insideMainWorker)).toBe("operator");
    const resumedCoordOrigin = reportOriginFor({ sessionKey: insideMainCoord });
    expect(resumedCoordOrigin).toBe("operator");
    const coordTurn = readTurnOrigin({
      sessionKey: insideMainCoord,
      inputProvenance: runtimeNoticeInputProvenance("job_resume", undefined, resumedCoordOrigin),
    });
    expect(coordTurn.origin).toBe("operator");
    const releaseCoord = holdRunTurnOrigin("run-old-main-coord", coordTurn, insideMainCoord);
    try {
      expect(
        checkOutsideTurnToolCall({
          toolName: "task_spawn_worker",
          runId: "run-old-main-coord",
          sessionKey: insideMainCoord,
        }),
      ).toEqual({ allowed: true });
    } finally {
      releaseCoord();
    }
    const workerTurn = readTurnOrigin({
      sessionKey: insideMainWorker,
      inputProvenance: { kind: "inter_session", origin: coordTurn.origin },
    });
    expect(workerTurn.origin).toBe("operator");
    const releaseWorker = holdRunTurnOrigin("run-old-main-worker", workerTurn, insideMainWorker);
    try {
      expect(
        checkOutsideTurnToolCall({
          toolName: "exec",
          runId: "run-old-main-worker",
          sessionKey: insideMainWorker,
        }),
      ).toEqual({ allowed: true });
    } finally {
      releaseWorker();
    }

    // Excluded contact-created old job stays outside: resume turn fails closed and both tools are refused.
    expect(readJobOriginForSession(contactJobCoord)).toBeUndefined();
    const contactCoordOrigin = reportOriginFor({ sessionKey: contactJobCoord });
    expect(contactCoordOrigin).toBeUndefined();
    const contactCoordTurn = readTurnOrigin({
      sessionKey: contactJobCoord,
      inputProvenance: runtimeNoticeInputProvenance("job_resume", undefined, contactCoordOrigin),
    });
    expect(contactCoordTurn.origin).toBeUndefined();
    const releaseContactCoord = holdRunTurnOrigin("run-old-contact-coord", contactCoordTurn, contactJobCoord);
    try {
      const spawnRefusal = checkOutsideTurnToolCall({
        toolName: "task_spawn_worker",
        runId: "run-old-contact-coord",
        sessionKey: contactJobCoord,
      });
      expect(spawnRefusal).toMatchObject({ allowed: false, code: "outside_turn" });
      const execRefusal = checkOutsideTurnToolCall({
        toolName: "exec",
        runId: "run-old-contact-coord",
        sessionKey: contactJobCoord,
      });
      expect(execRefusal).toMatchObject({ allowed: false, code: "outside_turn" });
    } finally {
      releaseContactCoord();
    }

    // Boot 2 (idempotency): add a new NULL-origin job after the done-flag; second boot is a no-op.
    seedJob({
      id: "job-post-migration-null",
      createdBySession: "agent:main:main",
    });
    const boot2Logs: string[] = [];
    const boot2Logger = { info: (m: string) => boot2Logs.push(m), warn: (m: string) => boot2Logs.push(m) };
    const boot2 = await bootMigration([migration], boot2Logger);
    expect(boot2.results[0]?.outcome).toBe("already-marked");
    expect(boot2Logs).toEqual([]);
    expect(readJobOrigin("job-post-migration-null")).toBeUndefined();
    expect(
      countJobsForOwnerUpgrade(orchDb, {
        readSessionEntry: (key) => dbReadEntry(mainStore, key),
        isLocalAgent: (agentId) => agentId !== "remote-helper" && agentId !== "jailed-helper",
      }).promoted,
    ).toBe(1);
  });
});
