/**
 * One-time upgrade migration: grant the operator's owner flag to every
 * automation that already existed before T-1207-owner-flag-at-dispatch
 * (cron jobs, `sessionInput` timers, `systemEvent` jobs, scheduled and
 * recurring jobs, flow builds including `makerOrigin = NULL`, and their
 * triggers via their build).
 *
 * WHY (Design Gate item 14, Frank 7 Dec 2026):
 * Existing customer schedules and flows may pre-date origin/maker recording
 * (e.g. a cron job with no `payload.origin`, or a pre-#208 `flow_builds` row
 * with `makerOrigin = NULL`). Under the new dispatch gate, anything without
 * the operator flag is restricted to the outside allowlist. Upgrading must not
 * silently break existing customer automations.
 *
 * THE ONLY EXCEPTION: any schedule or flow build that already records an
 * outside maker stays outside, is never promoted, and is counted in both the
 * migration log and a one-time operator upgrade notice (`notifyOperator`).
 *
 * IDEMPOTENCY & FIELD SAFETY (Ops pre-roll contract):
 * - Behind the migration runner's `player_one_meta` done-flag
 *   (`player_one_migration:2026-12-07-automation-owner-origin`): a second boot
 *   changes nothing, and any job or flow created after the migration with no
 *   maker stays outside.
 * - Touches ONLY the origin flag (`payload.origin = "operator"` in
 *   `cron/jobs.json`, `makerOrigin = 'operator'` in `orchestration.db`
 *   `flow_builds`). No other field or row is modified.
 */

import type { DatabaseSync } from "node:sqlite";
import { readSourceSessionOrigin } from "../agents/turn-origin.js";
import { notifyOperator } from "../channels/operator/registry.js";
import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import { isCronCreatorChannelOwner, isCronMakerSessionInside } from "../cron/creator-owner.js";
import {
  applyCronJobsOwnerUpgrade,
  countCronJobsForOwnerUpgrade,
  type CronJobOriginOptions,
  type CronOwnerUpgradeSummary,
} from "../cron/origin-migration.js";
import { loadCronStore, resolveCronStorePath, saveCronStore } from "../cron/store.js";
import {
  applyFlowBuildsOwnerUpgrade,
  countFlowBuildsForOwnerUpgrade,
  type FlowBuildOwnerUpgradeSummary,
} from "../flowdown/builds/maker-origin.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getOrchestrationDb } from "../player-one-db/orchestration-store.js";
import type { PlayerOneMigration, PlayerOneMigrationContext } from "./types.js";

export const AUTOMATION_OWNER_ORIGIN_MIGRATION_ID = "2026-12-07-automation-owner-origin";

const log = createSubsystemLogger("migrations/automation-owner-origin");

export type AutomationOwnerUpgradeNoticeCounts = {
  cronPromoted: number;
  cronOutsideMaker: number;
  flowBuildsPromoted: number;
  flowBuildsOutsideMaker: number;
};

type Prepared = {
  cron: CronOwnerUpgradeSummary;
  cronLeft: number;
};

export type AutomationOwnerOriginDeps = {
  loadConfig: () => PlayerOneConfig;
  cronStorePath: (cfg: PlayerOneConfig) => string;
  cronOriginOptions: (cfg: PlayerOneConfig) => CronJobOriginOptions;
  orchestrationDb: () => DatabaseSync;
};

const defaultDeps: AutomationOwnerOriginDeps = {
  loadConfig,
  cronStorePath: (cfg) => resolveCronStorePath(cfg.cron?.store),
  cronOriginOptions: (cfg) => ({
    sourceOrigin: readSourceSessionOrigin,
    isChannelOwner: (createdBy) => isCronCreatorChannelOwner(cfg, createdBy),
    makerSessionIsInside: (sessionKey) => isCronMakerSessionInside(sessionKey, cfg),
  }),
  orchestrationDb: () => getOrchestrationDb(),
};

let pendingUpgradeNotice: AutomationOwnerUpgradeNoticeCounts | null = null;

/** Format the one-time operator upgrade notice when outside-maker automations were left outside; null if none. */
export function formatAutomationOwnerUpgradeNotice(counts: AutomationOwnerUpgradeNoticeCounts): string | null {
  const outsideTotal = counts.cronOutsideMaker + counts.flowBuildsOutsideMaker;
  if (outsideTotal <= 0) {
    return null;
  }
  const parts: string[] = [];
  if (counts.cronOutsideMaker > 0) {
    parts.push(`${counts.cronOutsideMaker} scheduled job(s)/timer(s)`);
  }
  if (counts.flowBuildsOutsideMaker > 0) {
    parts.push(`${counts.flowBuildsOutsideMaker} flow build(s)`);
  }
  return (
    `Upgrade notice: kept ${parts.join(" and ")} outside because they record an outside maker ` +
    `(promoted ${counts.cronPromoted} existing schedule(s)/timer(s) and ${counts.flowBuildsPromoted} flow build(s) to owner permission).`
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
      `evt=automation_owner_upgrade_announced cronOutside=${counts.cronOutsideMaker} flowOutside=${counts.flowBuildsOutsideMaker}`,
    );
    return true;
  } catch (err) {
    log.warn(`evt=automation_owner_upgrade_announce_failed error=${String(err)}`);
    return false;
  }
}

function readPrepared(context: PlayerOneMigrationContext): Prepared | undefined {
  const prepared = context.prepared as Prepared | undefined;
  return prepared && typeof prepared.cronLeft === "number" ? prepared : undefined;
}

function recordPendingNotice(cron: CronOwnerUpgradeSummary, flows: FlowBuildOwnerUpgradeSummary): void {
  if (cron.outsideMaker > 0 || flows.outsideMaker > 0) {
    pendingUpgradeNotice = {
      cronPromoted: cron.promoted,
      cronOutsideMaker: cron.outsideMaker,
      flowBuildsPromoted: flows.promoted,
      flowBuildsOutsideMaker: flows.outsideMaker,
    };
  }
}

export function createAutomationOwnerOriginMigration(
  deps: AutomationOwnerOriginDeps = defaultDeps,
  id: string = AUTOMATION_OWNER_ORIGIN_MIGRATION_ID,
): PlayerOneMigration {
  return {
    id,
    introducedIn: "4.0.54",
    kind: "boot-once",
    prepare: async ({ log: migrationLog }) => {
      const cfg = deps.loadConfig();
      const storePath = deps.cronStorePath(cfg);
      const store = await loadCronStore(storePath);
      const originOptions = deps.cronOriginOptions(cfg);
      const cron = applyCronJobsOwnerUpgrade(store.jobs, originOptions);
      if (cron.promoted > 0) {
        await saveCronStore(storePath, store);
      }
      const cronLeft = countCronJobsForOwnerUpgrade(store.jobs, originOptions).promoted;
      const flowsBefore = countFlowBuildsForOwnerUpgrade(deps.orchestrationDb());
      if (cron.promoted > 0 || cron.outsideMaker > 0) {
        migrationLog.info(
          `${id}: cron store promoted=${cron.promoted} alreadyOperator=${cron.alreadyOperator} outsideMaker=${cron.outsideMaker}`,
        );
      }
      if (flowsBefore.promoted === 0) {
        recordPendingNotice(cron, flowsBefore);
        if (flowsBefore.outsideMaker > 0) {
          migrationLog.info(
            `${id}: flow_builds promoted=0 alreadyOperator=${flowsBefore.alreadyOperator} outsideMaker=${flowsBefore.outsideMaker}`,
          );
        }
      }
      return { cron, cronLeft } satisfies Prepared;
    },
    run: (context) => {
      const prepared = readPrepared(context);
      if (!prepared) {
        throw new Error("automation owner origin: cron store was not prepared on this boot");
      }
      const flows = applyFlowBuildsOwnerUpgrade(deps.orchestrationDb());
      if (flows.promoted > 0 || flows.outsideMaker > 0) {
        context.log.info(
          `${id}: flow_builds promoted=${flows.promoted} alreadyOperator=${flows.alreadyOperator} outsideMaker=${flows.outsideMaker} triggers=${flows.triggersTotal}`,
        );
      }
      recordPendingNotice(prepared.cron, flows);
    },
    verify: (context) => {
      const prepared = readPrepared(context);
      if (!prepared || prepared.cronLeft !== 0) {
        return false;
      }
      return countFlowBuildsForOwnerUpgrade(deps.orchestrationDb()).promoted === 0;
    },
  };
}

export const migration: PlayerOneMigration = createAutomationOwnerOriginMigration();
