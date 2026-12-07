#!/usr/bin/env tsx
/**
 * Read-only pre-roll dry-run for `2026-12-07-automation-owner-origin` (Design Gate item 14).
 *
 * Prints per-store counts of how many existing automations would receive the
 * operator flag and how many would stay outside (recorded outside makers),
 * without creating or modifying any file or database.
 *
 * Usage:
 *   PLAYER_ONE_STATE_DIR=/path/to/state pnpm --dir runtime exec tsx scripts/dry-run-automation-owner-upgrade.ts
 */

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readSourceSessionOrigin } from "../src/agents/turn-origin.js";
import { playerOneStatePath } from "../src/canon/paths.js";
import { loadConfig, type PlayerOneConfig } from "../src/config/config.js";
import { isCronCreatorChannelOwner, isCronMakerSessionInside } from "../src/cron/creator-owner.js";
import { classifyCronJobForOwnerUpgrade } from "../src/cron/origin-migration.js";
import { loadCronStore, resolveCronStorePath } from "../src/cron/store.js";
import { countFlowBuildsForOwnerUpgrade } from "../src/flowdown/builds/maker-origin.js";
import { AUTOMATION_OWNER_ORIGIN_MIGRATION_ID } from "../src/migrations/2026-12-07-automation-owner-origin.js";
import { playerOneMigrationMarkerKey } from "../src/migrations/index.js";

function readDoneFlagReadOnly(dbPath: string): boolean | null {
  if (!fs.existsSync(dbPath)) {
    return null;
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const table = db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'player_one_meta'")
      .get() as { ok?: unknown } | undefined;
    if (table?.ok !== 1) {
      return false;
    }
    const row = db
      .prepare("SELECT value FROM player_one_meta WHERE key = ?")
      .get(playerOneMigrationMarkerKey(AUTOMATION_OWNER_ORIGIN_MIGRATION_ID)) as { value?: unknown } | undefined;
    return row !== undefined;
  } finally {
    db.close();
  }
}

function loadConfigReadOnly(): PlayerOneConfig {
  const stateDir = process.env.PLAYER_ONE_STATE_DIR?.trim();
  if (stateDir && !process.env.PLAYER_ONE_CONFIG_PATH?.trim()) {
    const candidate = path.join(stateDir, "1p.json");
    if (fs.existsSync(candidate)) {
      process.env.PLAYER_ONE_CONFIG_PATH = candidate;
    } else {
      return {};
    }
  }
  try {
    return loadConfig();
  } catch {
    return {};
  }
}

async function main(): Promise<void> {
  const cfg = loadConfigReadOnly();
  const cronPath = resolveCronStorePath(cfg.cron?.store);
  const orchestrationDbPath = playerOneStatePath("orchestration.db");
  const playerOneDbPath = playerOneStatePath("1p.db");

  const originOptions = {
    sourceOrigin: readSourceSessionOrigin,
    isChannelOwner: (createdBy: Parameters<typeof isCronCreatorChannelOwner>[1]) =>
      isCronCreatorChannelOwner(cfg, createdBy),
    makerSessionIsInside: (sessionKey: string) => isCronMakerSessionInside(sessionKey, cfg),
  };

  const cronSummary = {
    path: cronPath,
    exists: fs.existsSync(cronPath),
    total: 0,
    wouldFlag: 0,
    alreadyOperator: 0,
    outsideMaker: 0,
    byKind: {
      agentTurn: { total: 0, wouldFlag: 0, alreadyOperator: 0, outsideMaker: 0 },
      sessionInput: { total: 0, wouldFlag: 0, alreadyOperator: 0, outsideMaker: 0 },
      systemEvent: { total: 0, wouldFlag: 0, alreadyOperator: 0, outsideMaker: 0 },
    },
    disabledWouldFlag: 0,
  };

  if (cronSummary.exists) {
    const store = await loadCronStore(cronPath);
    for (const job of store.jobs) {
      const verdict = classifyCronJobForOwnerUpgrade(job, originOptions);
      cronSummary.total += 1;
      const kindBucket =
        job.payload.kind === "agentTurn" || job.payload.kind === "sessionInput" || job.payload.kind === "systemEvent"
          ? cronSummary.byKind[job.payload.kind]
          : undefined;
      if (kindBucket) {
        kindBucket.total += 1;
      }
      if (verdict.action === "promote") {
        cronSummary.wouldFlag += 1;
        if (kindBucket) {
          kindBucket.wouldFlag += 1;
        }
        if (job.enabled === false) {
          cronSummary.disabledWouldFlag += 1;
        }
      } else if (verdict.action === "already-operator") {
        cronSummary.alreadyOperator += 1;
        if (kindBucket) {
          kindBucket.alreadyOperator += 1;
        }
      } else {
        cronSummary.outsideMaker += 1;
        if (kindBucket) {
          kindBucket.outsideMaker += 1;
        }
      }
    }
  }

  let flowSummary = {
    path: orchestrationDbPath,
    exists: fs.existsSync(orchestrationDbPath),
    totalBuilds: 0,
    wouldFlagBuilds: 0,
    alreadyOperatorBuilds: 0,
    outsideMakerBuilds: 0,
    triggersTotal: 0,
  };

  if (flowSummary.exists) {
    const db = new DatabaseSync(orchestrationDbPath, { readOnly: true });
    try {
      const counts = countFlowBuildsForOwnerUpgrade(db);
      flowSummary = {
        path: orchestrationDbPath,
        exists: true,
        totalBuilds: counts.total,
        wouldFlagBuilds: counts.promoted,
        alreadyOperatorBuilds: counts.alreadyOperator,
        outsideMakerBuilds: counts.outsideMaker,
        triggersTotal: counts.triggersTotal,
      };
    } finally {
      db.close();
    }
  }

  const doneFlag = readDoneFlagReadOnly(playerOneDbPath);

  const report = {
    migrationId: AUTOMATION_OWNER_ORIGIN_MIGRATION_ID,
    doneFlagPresent: doneFlag,
    stores: {
      cron: cronSummary,
      flows: flowSummary,
    },
  };

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

await main();
