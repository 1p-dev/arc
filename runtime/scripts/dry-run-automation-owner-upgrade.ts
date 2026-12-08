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
import { summarizeDashboardHarnessRowsForOwnerUpgrade } from "../src/acp/dashboard-harness-origin-migration.js";
import {
  type AgentLocalResourceEntry,
  resolveAgentLocalResourcePrincipalFromEntry,
} from "../src/canon/agent-local-resource-principal.js";
import { playerOneStatePath } from "../src/canon/paths.js";
import type { SessionEntry } from "../src/config/sessions/types.js";
import { classifyCronJobForOwnerUpgrade } from "../src/cron/origin-migration.js";
import type { CronJob, CronStoreFile } from "../src/cron/types.js";
import { countFlowBuildsForOwnerUpgrade, PRE_MAKER_ORIGIN_CUTOFF_ISO } from "../src/flowdown/builds/maker-origin.js";
import { countJobsForOwnerUpgrade } from "../src/jobs/store/job-origin-migration.js";
import { AUTOMATION_OWNER_ORIGIN_MIGRATION_ID } from "../src/migrations/2026-12-07-automation-owner-origin.js";
import { playerOneMigrationMarkerKey } from "../src/migrations/index.js";
import { resolveOrchestrationDbPath } from "../src/player-one-db/orchestration-store-path.js";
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

function createReadOnlySessionEntryReader(
  stateDir: string,
  sessionsDbPath: string,
): { readEntry: (sessionKey: string) => SessionEntry | undefined; close: () => void } {
  const jsonCache = new Map<string, Record<string, SessionEntry> | null>();
  const rowCache = new Map<string, SessionEntry | undefined>();
  let sessionsDb: DatabaseSync | null = null;
  let hasSessionsTable = false;
  if (fs.existsSync(sessionsDbPath)) {
    try {
      sessionsDb = new DatabaseSync(sessionsDbPath, { readOnly: true });
      const table = sessionsDb
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
        .get() as { ok?: unknown } | undefined;
      hasSessionsTable = table?.ok === 1;
    } catch {
      sessionsDb?.close();
      sessionsDb = null;
    }
  }
  const readEntry = (sessionKey: string): SessionEntry | undefined => {
    const key = sessionKey.trim();
    if (!key) {
      return undefined;
    }
    if (rowCache.has(key)) {
      return rowCache.get(key);
    }
    let found: SessionEntry | undefined;
    if (sessionsDb && hasSessionsTable) {
      try {
        const row = sessionsDb
          .prepare("SELECT data_json FROM sessions WHERE session_key = ? COLLATE NOCASE LIMIT 1")
          .get(key) as { data_json?: unknown } | undefined;
        if (typeof row?.data_json === "string") {
          const parsed = JSON.parse(row.data_json) as SessionEntry;
          if (parsed && typeof parsed === "object") {
            found = parsed;
          }
        }
      } catch {
        // Fall through to legacy sessions.json read-only lookup.
      }
    }
    if (!found) {
      const parsedKey = parseAgentSessionKey(key);
      if (parsedKey?.agentId) {
        if (!jsonCache.has(parsedKey.agentId)) {
          const storePath = path.join(stateDir, "agents", parsedKey.agentId, "sessions", "sessions.json");
          jsonCache.set(parsedKey.agentId, readJsonReadOnly<Record<string, SessionEntry>>(storePath));
        }
        const entries = jsonCache.get(parsedKey.agentId);
        found = entries?.[key] ?? entries?.[key.toLowerCase()];
      }
    }
    rowCache.set(key, found);
    return found;
  };
  return {
    readEntry,
    close: () => {
      sessionsDb?.close();
      sessionsDb = null;
    },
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

type ReadOnlyConfigShape = {
  cron?: { store?: string };
  session?: { dmScope?: string };
  agents?: {
    defaults?: { sandbox?: unknown };
    list?: Array<{ id?: string; runtime?: { type?: unknown } | null; sandbox?: unknown }>;
  };
};

function createReadOnlyLocalAgentChecker(stateDir: string, cfg: ReadOnlyConfigShape): (agentId: string) => boolean {
  const defaultSandbox = cfg.agents?.defaults?.sandbox;
  const byId = new Map<string, AgentLocalResourceEntry>();
  for (const entry of cfg.agents?.list ?? []) {
    if (typeof entry?.id === "string" && entry.id.trim()) {
      byId.set(entry.id.trim().toLowerCase(), {
        runtime: entry.runtime,
        sandbox: entry.sandbox ?? defaultSandbox,
      });
    }
  }
  const cache = new Map<string, boolean>();
  return (agentId: string): boolean => {
    const normalized = agentId.trim().toLowerCase();
    const cached = cache.get(normalized);
    if (cached !== undefined) {
      return cached;
    }
    const fromCfg = byId.get(normalized);
    const rawFile = readJsonReadOnly<{ agent?: AgentLocalResourceEntry } & AgentLocalResourceEntry>(
      path.join(stateDir, "agents", normalized, "agent.json"),
    );
    const fileEntry = rawFile?.agent && typeof rawFile.agent === "object" ? rawFile.agent : rawFile;
    const merged: AgentLocalResourceEntry | undefined =
      fromCfg || fileEntry
        ? {
            runtime: fileEntry?.runtime ?? fromCfg?.runtime,
            sandbox: fileEntry?.sandbox ?? fromCfg?.sandbox ?? defaultSandbox,
          }
        : defaultSandbox !== undefined
          ? { sandbox: defaultSandbox }
          : undefined;
    const isLocal = resolveAgentLocalResourcePrincipalFromEntry(merged) === "local";
    cache.set(normalized, isLocal);
    return isLocal;
  };
}

async function main(): Promise<void> {
  const stateDir = process.env.PLAYER_ONE_STATE_DIR?.trim() || path.dirname(playerOneStatePath("1p.db"));
  const cfgPath = process.env.PLAYER_ONE_CONFIG_PATH?.trim() || path.join(stateDir, "1p.json");
  const cfg = readJsonReadOnly<ReadOnlyConfigShape>(cfgPath) ?? {};
  const cronPath = cfg.cron?.store?.trim() || path.join(stateDir, "cron", "jobs.json");
  const orchestrationDbPath = resolveOrchestrationDbPath({ stateDir });
  const sessionsDbPath = path.join(stateDir, "sessions.db");
  const playerOneDbPath = path.join(stateDir, "1p.db");

  const sessionReader = createReadOnlySessionEntryReader(stateDir, sessionsDbPath);
  const readSessionOrigin = (sessionKey: string): MessageOrigin | undefined =>
    creatorOriginOfSessionRow(sessionKey, sessionReader.readEntry(sessionKey));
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

  const isLocalAgent = createReadOnlyLocalAgentChecker(stateDir, cfg);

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

  let jobsSummary = {
    path: orchestrationDbPath,
    exists: fs.existsSync(orchestrationDbPath),
    total: 0,
    wouldFlag: 0,
    alreadyOperator: 0,
    alreadyOutsideOrigin: 0,
    excluded: 0,
    excludedMissingCreator: 0,
    excludedLegacyDenial: 0,
    excludedOutsideCreator: 0,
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
      const jobCounts = countJobsForOwnerUpgrade(db, {
        readSessionEntry: sessionReader.readEntry,
        isLocalAgent,
        dmScope: cfg.session?.dmScope,
      });
      jobsSummary = {
        path: orchestrationDbPath,
        exists: true,
        total: jobCounts.total,
        wouldFlag: jobCounts.promoted,
        alreadyOperator: jobCounts.alreadyOperator,
        alreadyOutsideOrigin: jobCounts.alreadyOutsideOrigin,
        excluded: jobCounts.excluded,
        excludedMissingCreator: jobCounts.excludedMissingCreator,
        excludedLegacyDenial: jobCounts.excludedLegacyDenial,
        excludedOutsideCreator: jobCounts.excludedOutsideCreator,
      };
    } finally {
      db.close();
    }
  }

  let dashboardHarnessSummary = {
    path: sessionsDbPath,
    exists: fs.existsSync(sessionsDbPath),
    totalAcpRows: 0,
    wouldFlag: 0,
    alreadyOperator: 0,
    hasOtherOrigin: 0,
    hasStarter: 0,
    notDashboardKey: 0,
    externalChannel: 0,
    nonLocalOrHosted: 0,
    wouldFlagKeys: [] as string[],
  };

  if (dashboardHarnessSummary.exists) {
    const db = new DatabaseSync(sessionsDbPath, { readOnly: true });
    try {
      const table = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get() as
        | { ok?: unknown }
        | undefined;
      if (table?.ok === 1) {
        const rawRows = db
          .prepare(
            `SELECT session_key, data_json
               FROM sessions
              WHERE json_extract(data_json, '$.acp') IS NOT NULL
              ORDER BY agent_id ASC, session_key ASC`,
          )
          .all() as Array<{ session_key?: unknown; data_json?: unknown }>;
        const parsedRows: Array<{ sessionKey: string; entry: SessionEntry }> = [];
        for (const row of rawRows) {
          if (typeof row.session_key !== "string" || typeof row.data_json !== "string") {
            continue;
          }
          try {
            const entry = JSON.parse(row.data_json) as SessionEntry;
            if (entry && typeof entry === "object") {
              parsedRows.push({ sessionKey: row.session_key, entry });
            }
          } catch {
            // Skip malformed JSON rows without touching disk.
          }
        }
        const summary = summarizeDashboardHarnessRowsForOwnerUpgrade(parsedRows, {
          isLocalAgent,
        });
        dashboardHarnessSummary = {
          path: sessionsDbPath,
          exists: true,
          totalAcpRows: summary.totalAcpRows,
          wouldFlag: summary.promoted,
          alreadyOperator: summary.alreadyOperator,
          hasOtherOrigin: summary.hasOtherOrigin,
          hasStarter: summary.hasStarter,
          notDashboardKey: summary.notDashboardKey,
          externalChannel: summary.externalChannel,
          nonLocalOrHosted: summary.nonLocalOrHosted,
          wouldFlagKeys: summary.promotedKeys,
        };
      }
    } finally {
      db.close();
    }
  }

  const doneFlag = readDoneFlagReadOnly(playerOneDbPath);
  sessionReader.close();

  const report = {
    migrationId: AUTOMATION_OWNER_ORIGIN_MIGRATION_ID,
    doneFlagPresent: doneFlag,
    stores: {
      cron: cronSummary,
      flows: flowSummary,
      jobs: jobsSummary,
      dashboardHarnessSessions: dashboardHarnessSummary,
    },
  };

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

await main();
