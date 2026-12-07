#!/usr/bin/env tsx
/**
 * Strictly read-only pre-roll dry-run for `2026-12-07-automation-owner-origin` (Design Gate item 14).
 *
 * Reads `cron/jobs.json` with plain `fs.readFileSync` + `JSON.parse`, reads per-agent
 * `sessions.json` read-only (never calls `loadCronStore` or `dbActiveFor`, which touch disk/DB),
 * and opens `orchestration.db` and `1p.db` with `{ readOnly: true }`. Writes zero bytes.
 *
 * Usage:
 *   PLAYER_ONE_STATE_DIR=/path/to/state pnpm --dir runtime exec tsx scripts/dry-run-automation-owner-upgrade.ts
 */

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { playerOneStatePath } from "../src/canon/paths.js";
import { classifyCronJobForOwnerUpgrade } from "../src/cron/origin-migration.js";
import type { CronJob, CronStoreFile } from "../src/cron/types.js";
import { countFlowBuildsForOwnerUpgrade, PRE_MAKER_ORIGIN_CUTOFF_ISO } from "../src/flowdown/builds/maker-origin.js";
import { AUTOMATION_OWNER_ORIGIN_MIGRATION_ID } from "../src/migrations/2026-12-07-automation-owner-origin.js";
import { playerOneMigrationMarkerKey } from "../src/migrations/index.js";
import type { MessageOrigin } from "../src/sessions/message-origin.js";
import {
  deriveSessionChatType,
  isA2aSessionKeyShape,
  parseAgentSessionKey,
} from "../src/sessions/session-key-utils.js";
import { creatorOriginOfSessionRow } from "../src/sessions/session-origin.js";

function readJsonReadOnly<T>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) {
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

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

function createReadOnlySessionOriginReader(stateDir: string): (sessionKey: string) => MessageOrigin | undefined {
  const cache = new Map<string, Record<string, Record<string, unknown>> | null>();
  return (sessionKey: string): MessageOrigin | undefined => {
    const parsed = parseAgentSessionKey(sessionKey);
    if (!parsed?.agentId) {
      return undefined;
    }
    if (!cache.has(parsed.agentId)) {
      const storePath = path.join(stateDir, "agents", parsed.agentId, "sessions", "sessions.json");
      cache.set(parsed.agentId, readJsonReadOnly<Record<string, Record<string, unknown>>>(storePath));
    }
    const entries = cache.get(parsed.agentId);
    const entry = entries?.[sessionKey];
    return creatorOriginOfSessionRow(sessionKey, entry);
  };
}

function isReadOnlyMakerSessionInside(sessionKey: string, dmScope: string | undefined): boolean {
  const trimmed = sessionKey.trim();
  if (!trimmed || isA2aSessionKeyShape(trimmed)) {
    return false;
  }
  const chatType = deriveSessionChatType(trimmed);
  if (chatType === "group" || chatType === "channel") {
    return false;
  }
  const parsed = parseAgentSessionKey(trimmed);
  if (!parsed?.agentId) {
    return false;
  }
  const rest = parsed.rest.toLowerCase();
  if (rest === "main") {
    return dmScope !== "main";
  }
  return rest.startsWith("aa:") || rest.startsWith("webchat:") || rest.startsWith("subagent:");
}

async function main(): Promise<void> {
  const stateDir = process.env.PLAYER_ONE_STATE_DIR?.trim() || path.dirname(playerOneStatePath("1p.db"));
  const cfgPath = process.env.PLAYER_ONE_CONFIG_PATH?.trim() || path.join(stateDir, "1p.json");
  const cfg = readJsonReadOnly<{ cron?: { store?: string }; session?: { dmScope?: string } }>(cfgPath) ?? {};
  const cronPath = cfg.cron?.store?.trim() || path.join(stateDir, "cron", "jobs.json");
  const orchestrationDbPath = path.join(stateDir, "orchestration.db");
  const playerOneDbPath = path.join(stateDir, "1p.db");

  const readSessionOrigin = createReadOnlySessionOriginReader(stateDir);
  const originOptions = {
    sourceOrigin: readSessionOrigin,
    makerSessionIsInside: (sessionKey: string) => isReadOnlyMakerSessionInside(sessionKey, cfg.session?.dmScope),
  };

  const cronSummary = {
    path: cronPath,
    exists: fs.existsSync(cronPath),
    total: 0,
    wouldFlag: 0,
    alreadyOperator: 0,
    outsideMaker: 0,
    channelCreatorSkipped: 0,
    missingPayload: 0,
    byKind: {
      agentTurn: { total: 0, wouldFlag: 0, alreadyOperator: 0, outsideMaker: 0, channelCreatorSkipped: 0 },
      sessionInput: { total: 0, wouldFlag: 0, alreadyOperator: 0, outsideMaker: 0, channelCreatorSkipped: 0 },
      systemEvent: { total: 0, wouldFlag: 0, alreadyOperator: 0, outsideMaker: 0, channelCreatorSkipped: 0 },
    },
    disabledWouldFlag: 0,
  };

  if (cronSummary.exists) {
    const parsed = readJsonReadOnly<Partial<CronStoreFile>>(cronPath);
    const jobs: CronJob[] = Array.isArray(parsed?.jobs) ? parsed.jobs.filter(Boolean) : [];
    for (const job of jobs) {
      const verdict = classifyCronJobForOwnerUpgrade(job, originOptions);
      cronSummary.total += 1;
      const kind = job?.payload && typeof job.payload === "object" ? job.payload.kind : undefined;
      const kindBucket =
        kind === "agentTurn" || kind === "sessionInput" || kind === "systemEvent"
          ? cronSummary.byKind[kind]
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
      } else if (verdict.action === "channel-creator-skipped") {
        cronSummary.channelCreatorSkipped += 1;
        if (kindBucket) {
          kindBucket.channelCreatorSkipped += 1;
        }
      } else if (verdict.action === "missing-payload") {
        cronSummary.missingPayload += 1;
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
    preMakerOriginCutoffIso: PRE_MAKER_ORIGIN_CUTOFF_ISO,
    totalBuilds: 0,
    wouldFlagBuilds: 0,
    alreadyOperatorBuilds: 0,
    outsideMakerBuilds: 0,
    postCutoffNullBuilds: 0,
    triggersTotal: 0,
  };

  if (flowSummary.exists) {
    const db = new DatabaseSync(orchestrationDbPath, { readOnly: true });
    try {
      const counts = countFlowBuildsForOwnerUpgrade(db);
      flowSummary = {
        path: orchestrationDbPath,
        exists: true,
        preMakerOriginCutoffIso: PRE_MAKER_ORIGIN_CUTOFF_ISO,
        totalBuilds: counts.total,
        wouldFlagBuilds: counts.promoted,
        alreadyOperatorBuilds: counts.alreadyOperator,
        outsideMakerBuilds: counts.outsideMaker,
        postCutoffNullBuilds: counts.postCutoffNull,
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
