/**
 * One-time upgrade migration: grant the operator's owner flag to every
 * automation that already existed before T-1207-owner-flag-at-dispatch
 * (cron jobs, `sessionInput` timers, `systemEvent` jobs, scheduled and
 * recurring jobs, pre-#208 flow builds with `makerOrigin = NULL`, and their
 * triggers via their build).
 *
 * WHY (Design Gate item 14, Frank 7 Dec 2026):
 * Existing customer schedules and flows may pre-date origin/maker recording
 * (e.g. a cron job with no `payload.origin`, or a pre-#208 `flow_builds` row
 * with `makerOrigin = NULL`). Under the new dispatch gate, anything without
 * the operator flag is restricted to the outside allowlist. Upgrading must not
 * silently break existing customer automations.
 *
 * EXCEPTIONS (Plan Owner rulings, 7 Dec 22:20):
 * - Any schedule or flow build that records an outside maker stays outside, is
 *   never promoted, and is counted in both the migration log and a one-time
 *   operator upgrade notice (`notifyOperator`).
 * - Any cron job created by an external channel (`createdBy.provider !== "webchat"`)
 *   is left unstamped so runtime resolves it with channel plugins loaded (B2).
 * - Any `flow_builds` row created on or after #208's release (`PRE_MAKER_ORIGIN_CUTOFF_ISO`)
 *   whose `makerOrigin` is NULL stays NULL (outside) and is counted separately (B1).
 *
 * ATOMICITY & FIELD SAFETY (Ops pre-roll contract + S1):
 * - `prepare` is strictly read-only: it reads `cron/jobs.json` without writing.
 * - `run` executes inside the runner's exclusive write transaction right before the
 *   `player_one_migration:2026-12-07-automation-owner-origin` done-flag is written
 *   into `player_one_meta`, so no partial write can happen before the done-flag.
 * - Touches ONLY the origin flag (`payload.origin = "operator"` in `cron/jobs.json`,
 *   `makerOrigin = 'operator'` in `orchestration.db` `flow_builds`,
 *   `origin = 'operator'` in `orchestration.db` `jobs` for pre-origin local-inside
 *   creator rows, and `messageOrigin = "operator"` on plain `agent:<id>:acp:<uuid>`
 *   dashboard-opened harness rows in `sessions.db`).
 * - Pre-origin orchestration jobs (Arc lead ruling + Ada review, 8 Dec 2026):
 *   strict allowlist — stamps ONLY `jobs` rows with `origin IS NULL` and no
 *   `operatorDeviceDenial` whose `createdBySession` is positively the operator's
 *   (recorded `messageOrigin: "operator"`, an unrecorded operator dashboard
 *   session `main`/`aa:*`/`webchat:*` on a local non-hosted agent, or an
 *   agent-made session whose `starterKeyOf`/`leadKeyOf` lineage chain terminates
 *   at one). Everything else stays NULL (outside) and is counted as excluded.
 * - Dashboard harness back-stamp (T-1208, Mai ruling 8 Dec 2026): stamps ONLY
 *   local, non-hosted, non-external-channel `agent:<id>:acp:<uuid>` rows with
 *   `entry.acp`, no starter/lineage, and no recorded origin (`messageOrigin` /
 *   `operatorDeviceDenial`). Never stamps `:acp:binding:*`, `:acp:settings`,
 *   spawned/agent-created rows, or rows that already record an origin.
 */

import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { resolveA2aHostedTurn } from "../a2a/conversation/hosted-turn.js";
import {
  classifyDashboardHarnessRowForOwnerUpgrade,
  type DashboardHarnessOriginUpgradeOptions,
  type DashboardHarnessOriginUpgradeSummary,
  summarizeDashboardHarnessRowsForOwnerUpgrade,
  withDashboardHarnessOperatorOrigin,
} from "../acp/dashboard-harness-origin-migration.js";
import { resolveAgentLocalResourcePrincipal } from "../agents/policy/local-resource-principal.js";
import { readSourceSessionOrigin } from "../agents/turn-origin.js";
import { notifyOperator } from "../channels/operator/registry.js";
import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import {
  dbListEntriesWithAcp,
  dbListNamespaces,
  dbUpsertEntry,
  sessionStoreNamespace,
  sessionsDbReady,
} from "../config/sessions/sessions-db.js";
import { resolveSessionEntryByKey } from "../config/sessions/store.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { isCronMakerSessionInside } from "../cron/creator-owner.js";
import {
  applyCronJobsOwnerUpgrade,
  countCronJobsForOwnerUpgrade,
  type CronJobOriginOptions,
  type CronOwnerUpgradeSummary,
} from "../cron/origin-migration.js";
import { resolveCronStorePath } from "../cron/store.js";
import type { CronStoreFile } from "../cron/types.js";
import {
  applyFlowBuildsOwnerUpgrade,
  countFlowBuildsForOwnerUpgrade,
  type FlowBuildOwnerUpgradeSummary,
} from "../flowdown/builds/maker-origin.js";
import {
  countJobsForOwnerUpgrade,
  type JobOwnerUpgradeOptions,
  type JobOwnerUpgradeSummary,
} from "../jobs/store/job-origin-migration.js";
import { applyJobsOwnerUpgrade } from "../jobs/store/jobs.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getOrchestrationDb } from "../player-one-db/orchestration-store.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";
import type { PlayerOneMigration, PlayerOneMigrationContext } from "./types.js";

export const AUTOMATION_OWNER_ORIGIN_MIGRATION_ID = "2026-12-07-automation-owner-origin";

const log = createSubsystemLogger("migrations/automation-owner-origin");

export type AutomationOwnerUpgradeNoticeCounts = {
  cronPromoted: number;
  cronOutsideMaker: number;
  cronChannelCreatorSkipped: number;
  flowBuildsPromoted: number;
  flowBuildsOutsideMaker: number;
  flowBuildsPostCutoffNull: number;
  jobsPromoted?: number;
  jobsExcluded?: number;
};

export type DashboardHarnessSessionRow = {
  storePath: string;
  sessionKey: string;
  entry: SessionEntry;
};

type Prepared = {
  cfg: PlayerOneConfig;
  storePath: string;
  storeExists: boolean;
  store: CronStoreFile;
  originOptions: CronJobOriginOptions;
  cronBefore: CronOwnerUpgradeSummary;
  harnessRows: DashboardHarnessSessionRow[];
  harnessOptions: DashboardHarnessOriginUpgradeOptions;
  harnessBefore: DashboardHarnessOriginUpgradeSummary;
  jobsOptions: JobOwnerUpgradeOptions;
  jobsBefore: JobOwnerUpgradeSummary;
  applied: boolean;
};

export type AutomationOwnerOriginDeps = {
  loadConfig: () => PlayerOneConfig;
  cronStorePath: (cfg: PlayerOneConfig) => string;
  cronOriginOptions: (cfg: PlayerOneConfig) => CronJobOriginOptions;
  orchestrationDb: () => DatabaseSync;
  listHarnessSessions?: (cfg: PlayerOneConfig) => DashboardHarnessSessionRow[];
  upsertHarnessSession?: (storePath: string, sessionKey: string, entry: SessionEntry) => boolean;
  harnessOriginOptions?: (cfg: PlayerOneConfig) => DashboardHarnessOriginUpgradeOptions;
  jobOriginOptions?: (cfg: PlayerOneConfig) => JobOwnerUpgradeOptions;
};

function storePathForSessionNamespace(namespace: string, cfg: PlayerOneConfig): string {
  if (path.isAbsolute(namespace)) {
    return path.join(namespace, "sessions.json");
  }
  const candidate = resolveStorePath(cfg.session?.store, { agentId: namespace });
  if (sessionStoreNamespace(candidate) === namespace) {
    return candidate;
  }
  return path.join(resolveStateDir(), "agents", namespace, "sessions", "sessions.json");
}

function defaultListHarnessSessions(cfg: PlayerOneConfig): DashboardHarnessSessionRow[] {
  if (!sessionsDbReady()) {
    return [];
  }
  const rows: DashboardHarnessSessionRow[] = [];
  for (const namespace of dbListNamespaces()) {
    const storePath = storePathForSessionNamespace(namespace, cfg);
    for (const row of dbListEntriesWithAcp(storePath)) {
      rows.push({
        storePath,
        sessionKey: row.sessionKey,
        entry: row.entry,
      });
    }
  }
  return rows;
}

function defaultHarnessOriginOptions(): DashboardHarnessOriginUpgradeOptions {
  return {
    isLocalAgent: (agentId) => resolveAgentLocalResourcePrincipal(agentId) === "local",
    isHostedSession: (sessionKey) => Boolean(resolveA2aHostedTurn(sessionKey)),
  };
}

function readSessionEntryForJobMigration(sessionKey: string, cfg: PlayerOneConfig): SessionEntry | undefined {
  const parsed = parseAgentSessionKey(sessionKey);
  if (!parsed?.agentId) {
    return undefined;
  }
  try {
    const storePath = resolveStorePath(cfg.session?.store, { agentId: parsed.agentId });
    return resolveSessionEntryByKey(storePath, sessionKey)?.entry;
  } catch {
    return undefined;
  }
}

function defaultJobOriginOptions(cfg: PlayerOneConfig): JobOwnerUpgradeOptions {
  return {
    readSessionEntry: (sessionKey) => readSessionEntryForJobMigration(sessionKey, cfg),
    isLocalAgent: (agentId) => resolveAgentLocalResourcePrincipal(agentId) === "local",
    isHostedSession: (sessionKey) => Boolean(resolveA2aHostedTurn(sessionKey)),
    dmScope: cfg.session?.dmScope,
  };
}

const defaultDeps: AutomationOwnerOriginDeps = {
  loadConfig,
  cronStorePath: (cfg) => resolveCronStorePath(cfg.cron?.store),
  cronOriginOptions: (cfg) => ({
    sourceOrigin: readSourceSessionOrigin,
    makerSessionIsInside: (sessionKey) => isCronMakerSessionInside(sessionKey, cfg),
  }),
  orchestrationDb: () => getOrchestrationDb(),
  listHarnessSessions: defaultListHarnessSessions,
  upsertHarnessSession: dbUpsertEntry,
  harnessOriginOptions: defaultHarnessOriginOptions,
  jobOriginOptions: defaultJobOriginOptions,
};

let pendingUpgradeNotice: AutomationOwnerUpgradeNoticeCounts | null = null;

/** Format the one-time operator upgrade notice when outside-maker/post-cutoff automations were left outside; null if none. */
export function formatAutomationOwnerUpgradeNotice(counts: AutomationOwnerUpgradeNoticeCounts): string | null {
  const jobsExcluded = counts.jobsExcluded ?? 0;
  const jobsPromoted = counts.jobsPromoted ?? 0;
  const outsideTotal =
    counts.cronOutsideMaker + counts.flowBuildsOutsideMaker + counts.flowBuildsPostCutoffNull + jobsExcluded;
  if (outsideTotal <= 0) {
    return null;
  }
  const parts: string[] = [];
  if (counts.cronOutsideMaker > 0) {
    parts.push(`${counts.cronOutsideMaker} scheduled job(s)/timer(s) with an outside maker`);
  }
  if (counts.flowBuildsOutsideMaker > 0) {
    parts.push(`${counts.flowBuildsOutsideMaker} flow build(s) with an outside maker`);
  }
  if (counts.flowBuildsPostCutoffNull > 0) {
    parts.push(`${counts.flowBuildsPostCutoffNull} post-#208 unattributed flow build(s)`);
  }
  if (jobsExcluded > 0) {
    parts.push(`${jobsExcluded} job(s) without a local inside creator`);
  }
  const promotedJobsSuffix = jobsPromoted > 0 ? ` and ${jobsPromoted} existing job(s)` : "";
  return (
    `Upgrade notice: kept ${parts.join(", ")} outside ` +
    `(promoted ${counts.cronPromoted} existing schedule(s)/timer(s), ${counts.flowBuildsPromoted} pre-#208 flow build(s)${promotedJobsSuffix} to owner permission).`
  );
}

/** Read the pending in-process notice (for tests and boot announcement). */
export function peekPendingAutomationOwnerUpgradeNotice(): AutomationOwnerUpgradeNoticeCounts | null {
  return pendingUpgradeNotice ? { ...pendingUpgradeNotice } : null;
}

/** Clear the pending in-process notice (for tests). */
export function resetPendingAutomationOwnerUpgradeNoticeForTests(): void {
  pendingUpgradeNotice = null;
}

/** Announce the one-time upgrade notice once the operator bell is up, then clear it so it rings once. */
export async function announceAutomationOwnerUpgrade(
  notify: (message: string) => Promise<unknown> = (message) =>
    notifyOperator({ message, source: { kind: "agent", agentId: "system" }, urgency: "normal" }),
): Promise<boolean> {
  const counts = pendingUpgradeNotice;
  if (!counts) {
    return false;
  }
  pendingUpgradeNotice = null;
  const message = formatAutomationOwnerUpgradeNotice(counts);
  if (!message) {
    return false;
  }
  try {
    await notify(message);
    log.info(
      `evt=automation_owner_upgrade_announced cronOutside=${counts.cronOutsideMaker} flowOutside=${counts.flowBuildsOutsideMaker} flowPostCutoffNull=${counts.flowBuildsPostCutoffNull}`,
    );
    return true;
  } catch (err) {
    log.warn(`evt=automation_owner_upgrade_announce_failed error=${String(err)}`);
    return false;
  }
}

function readCronStoreReadOnly(storePath: string): { exists: boolean; store: CronStoreFile } {
  if (!fs.existsSync(storePath)) {
    return { exists: false, store: { version: 1, jobs: [] } };
  }
  const raw = fs.readFileSync(storePath, "utf8");
  const parsed = JSON.parse(raw) as (Record<string, unknown> & Partial<CronStoreFile>) | null;
  const jobs = Array.isArray(parsed?.jobs) ? parsed.jobs.filter(Boolean) : [];
  const base = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  return { exists: true, store: { ...base, version: 1, jobs } };
}

function writeCronStoreAtomicSync(storePath: string, store: CronStoreFile): void {
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  const backupPath = `${storePath}.pre-owner-flag.bak`;
  if (fs.existsSync(storePath) && !fs.existsSync(backupPath)) {
    fs.copyFileSync(storePath, backupPath);
    try {
      fs.chmodSync(backupPath, 0o600);
    } catch {
      // best-effort on filesystems without POSIX modes
    }
  }
  const tmp = `${storePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, storePath);
}

function readPrepared(context: PlayerOneMigrationContext): Prepared | undefined {
  const prepared = context.prepared as Prepared | undefined;
  return prepared && typeof prepared.storePath === "string" ? prepared : undefined;
}

function recordPendingNotice(
  cron: CronOwnerUpgradeSummary,
  flows: FlowBuildOwnerUpgradeSummary,
  jobs: JobOwnerUpgradeSummary,
): void {
  if (cron.outsideMaker > 0 || flows.outsideMaker > 0 || flows.postCutoffNull > 0 || jobs.excluded > 0) {
    pendingUpgradeNotice = {
      cronPromoted: cron.promoted,
      cronOutsideMaker: cron.outsideMaker,
      cronChannelCreatorSkipped: cron.channelCreatorSkipped,
      flowBuildsPromoted: flows.promoted,
      flowBuildsOutsideMaker: flows.outsideMaker,
      flowBuildsPostCutoffNull: flows.postCutoffNull,
      jobsPromoted: jobs.promoted,
      jobsExcluded: jobs.excluded,
    };
  }
}

export function createAutomationOwnerOriginMigration(
  deps: AutomationOwnerOriginDeps = defaultDeps,
  id: string = AUTOMATION_OWNER_ORIGIN_MIGRATION_ID,
): PlayerOneMigration {
  const listHarnessSessions = deps.listHarnessSessions ?? defaultListHarnessSessions;
  const upsertHarnessSession = deps.upsertHarnessSession ?? dbUpsertEntry;
  const harnessOriginOptions = deps.harnessOriginOptions ?? defaultHarnessOriginOptions;
  const jobOriginOptions = deps.jobOriginOptions ?? defaultJobOriginOptions;

  return {
    id,
    introducedIn: "4.0.54",
    kind: "boot-once",
    // Strictly read-only: no files or DB rows are modified until `run()` executes beside the done-flag.
    prepare: async () => {
      const cfg = deps.loadConfig();
      const storePath = deps.cronStorePath(cfg);
      const { exists, store } = readCronStoreReadOnly(storePath);
      const originOptions = deps.cronOriginOptions(cfg);
      const cronBefore = countCronJobsForOwnerUpgrade(store.jobs, originOptions);
      const orchDb = deps.orchestrationDb();
      const flowsBefore = countFlowBuildsForOwnerUpgrade(orchDb);
      const harnessRows = listHarnessSessions(cfg);
      const harnessOptions = harnessOriginOptions(cfg);
      const harnessBefore = summarizeDashboardHarnessRowsForOwnerUpgrade(harnessRows, harnessOptions);
      const jobsOptions = jobOriginOptions(cfg);
      const jobsBefore = countJobsForOwnerUpgrade(orchDb, jobsOptions);
      if (
        cronBefore.promoted === 0 &&
        flowsBefore.promoted === 0 &&
        harnessBefore.promoted === 0 &&
        jobsBefore.promoted === 0
      ) {
        recordPendingNotice(cronBefore, flowsBefore, jobsBefore);
      }
      return {
        cfg,
        storePath,
        storeExists: exists,
        store,
        originOptions,
        cronBefore,
        harnessRows,
        harnessOptions,
        harnessBefore,
        jobsOptions,
        jobsBefore,
        applied: false,
      } satisfies Prepared;
    },
    run: (context) => {
      const prepared = readPrepared(context);
      if (!prepared) {
        throw new Error("automation owner origin: cron store was not prepared on this boot");
      }
      const cron = applyCronJobsOwnerUpgrade(prepared.store.jobs, prepared.originOptions);
      if (prepared.storeExists && cron.promoted > 0) {
        writeCronStoreAtomicSync(prepared.storePath, prepared.store);
      }
      const harness = summarizeDashboardHarnessRowsForOwnerUpgrade(prepared.harnessRows, prepared.harnessOptions);
      for (const row of prepared.harnessRows) {
        if (
          classifyDashboardHarnessRowForOwnerUpgrade(row.sessionKey, row.entry, prepared.harnessOptions).action !==
          "promote"
        ) {
          continue;
        }
        const updated = withDashboardHarnessOperatorOrigin(row.entry);
        if (!upsertHarnessSession(row.storePath, row.sessionKey, updated)) {
          throw new Error(`automation owner origin: failed to stamp dashboard harness session ${row.sessionKey}`);
        }
      }
      prepared.applied = true;
      const orchDb = deps.orchestrationDb();
      const flows = applyFlowBuildsOwnerUpgrade(orchDb);
      const jobs = applyJobsOwnerUpgrade(orchDb, prepared.jobsOptions);
      if (cron.promoted > 0 || cron.outsideMaker > 0 || cron.channelCreatorSkipped > 0 || cron.missingPayload > 0) {
        context.log.info(
          `${id}: cron store promoted=${cron.promoted} alreadyOperator=${cron.alreadyOperator} outsideMaker=${cron.outsideMaker} channelCreatorSkipped=${cron.channelCreatorSkipped} missingPayload=${cron.missingPayload}`,
        );
      }
      if (flows.promoted > 0 || flows.outsideMaker > 0 || flows.postCutoffNull > 0) {
        context.log.info(
          `${id}: flow_builds promoted=${flows.promoted} alreadyOperator=${flows.alreadyOperator} outsideMaker=${flows.outsideMaker} postCutoffNull=${flows.postCutoffNull} triggers=${flows.triggersTotal}`,
        );
      }
      if (jobs.promoted > 0 || jobs.excluded > 0 || jobs.alreadyOutsideOrigin > 0) {
        context.log.info(
          `${id}: jobs promoted=${jobs.promoted} alreadyOperator=${jobs.alreadyOperator} alreadyOutsideOrigin=${jobs.alreadyOutsideOrigin} excluded=${jobs.excluded} missingCreator=${jobs.excludedMissingCreator} legacyDenial=${jobs.excludedLegacyDenial} outsideCreator=${jobs.excludedOutsideCreator}`,
        );
      }
      if (
        harness.promoted > 0 ||
        harness.notDashboardKey > 0 ||
        harness.externalChannel > 0 ||
        harness.hasOtherOrigin > 0
      ) {
        context.log.info(
          `${id}: dashboard harness sessions promoted=${harness.promoted} alreadyOperator=${harness.alreadyOperator} hasOtherOrigin=${harness.hasOtherOrigin} hasStarter=${harness.hasStarter} notDashboardKey=${harness.notDashboardKey} externalChannel=${harness.externalChannel} nonLocalOrHosted=${harness.nonLocalOrHosted}${harness.promotedKeys.length > 0 ? ` keys=${harness.promotedKeys.join(",")}` : ""}`,
        );
      }
      recordPendingNotice(cron, flows, jobs);
    },
    verify: (context) => {
      const prepared = readPrepared(context);
      if (!prepared) {
        return false;
      }
      const cronLeft = prepared.applied
        ? countCronJobsForOwnerUpgrade(prepared.store.jobs, prepared.originOptions).promoted
        : prepared.cronBefore.promoted;
      if (cronLeft !== 0) {
        return false;
      }
      const orchDb = deps.orchestrationDb();
      if (countFlowBuildsForOwnerUpgrade(orchDb).promoted !== 0) {
        return false;
      }
      if (countJobsForOwnerUpgrade(orchDb, prepared.jobsOptions).promoted !== 0) {
        return false;
      }
      const harnessLeft = prepared.applied
        ? summarizeDashboardHarnessRowsForOwnerUpgrade(listHarnessSessions(prepared.cfg), prepared.harnessOptions)
            .promoted
        : prepared.harnessBefore.promoted;
      return harnessLeft === 0;
    },
  };
}

export const migration: PlayerOneMigration = createAutomationOwnerOriginMigration();
