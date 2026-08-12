// One-time (idempotent) boot migration for per-agent registration files.
//
// "dual" mode (OPENCLAW_AGENT_FILES=1):
// - Split agents.list[] into <state>/agents/<id>/agent.json (verbatim copies;
//   the array stays in place as the rollback artifact).
// - Rematerialize: any file-only agent (left behind by a delete on an older
//   build, or by running "only" mode previously) is appended back into the
//   array so the on-disk config and the files are in lockstep again.
//
// "only" mode (OPENCLAW_AGENT_FILES=only):
// - Split as above, then PRUNE agents.list from openclaw.json -- the files
//   become the sole store. Before pruning, the full list is saved to a
//   standing backup file next to the config (openclaw-agents-backup.json,
//   never deleted) in addition to the regular .bak ring snapshot.
//
// Config edits here are RAW structural edits of the on-disk document (JSON5
// parse of the file text, touch only agents.list, atomic write). The resolved
// config object is never written back -- that would bake resolved ${VAR} /
// secret values into disk. Idempotent: a second boot in either mode writes
// nothing.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import JSON5 from "json5";
import { normalizeAgentId } from "../routing/session-key.js";
import {
  type AgentEntry,
  agentFilesMode,
  listAgentEntryFiles,
  writeAgentEntryFileIfChanged,
} from "./agent-files.js";
import { maintainConfigBackups } from "./backup-rotation.js";
import type { OpenClawConfig } from "./types.js";

export const AGENTS_BACKUP_BASENAME = "openclaw-agents-backup.json";

export type AgentFilesMigrationResult = {
  total: number;
  written: number;
  prunedFromConfig: number;
  rematerialized: number;
  divergence: string[];
};

type MigrationLogger = Pick<typeof console, "info" | "warn">;

function writeFileAtomicSync(filePath: string, content: string): void {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, "utf-8");
  fs.renameSync(tmp, filePath);
}

/** Read the RAW on-disk config document (unresolved ${VAR} refs preserved). */
function readRawConfigDoc(configPath: string): Record<string, any> | null {
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, "utf-8");
  } catch {
    return null;
  }
  const parsed = JSON5.parse(raw);
  return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, any>) : null;
}

export async function migrateAgentsListToFiles(params: {
  config: OpenClawConfig;
  configPath: string;
  env?: NodeJS.ProcessEnv;
  logger?: MigrationLogger;
}): Promise<AgentFilesMigrationResult | null> {
  const env = params.env ?? process.env;
  const logger = params.logger ?? console;
  const mode = agentFilesMode(env);
  if (mode === "off") {
    return null;
  }

  const list = Array.isArray(params.config.agents?.list) ? params.config.agents.list : [];
  const entries = list.filter((entry) => entry?.id);

  let written = 0;
  let backedUp = false;
  const ensureBackup = async () => {
    if (backedUp) return;
    backedUp = true;
    await maintainConfigBackups(params.configPath, fsp).catch(() => {});
  };
  for (const entry of entries) {
    try {
      // Snapshot the config into the .bak ring before the first file write.
      await ensureBackup();
      if (writeAgentEntryFileIfChanged(entry, env)) {
        written += 1;
      }
    } catch (err) {
      logger.warn(
        `agent-files-migration: failed to write agent file for "${entry.id}": ${String(err)}`,
      );
    }
  }

  // Self-verify: every array entry must now have a matching valid file;
  // file-only agents are surfaced (and rematerialized in dual mode below).
  const divergence: string[] = [];
  const files = listAgentEntryFiles(env);
  for (const issue of files.issues) {
    divergence.push(`invalid-file: ${issue}`);
  }
  const fileById = new Map(files.entries.map((entry) => [normalizeAgentId(entry.id), entry]));
  const arrayIds = new Set<string>();
  for (const entry of entries) {
    const id = normalizeAgentId(entry.id);
    arrayIds.add(id);
    if (!fileById.has(id)) {
      divergence.push(`missing-file: ${entry.id}`);
    }
  }
  const fileOnly: AgentEntry[] = [...fileById.entries()]
    .filter(([id]) => !arrayIds.has(id))
    .map(([, entry]) => entry);
  if (mode === "dual") {
    // In "only" mode file-only agents are the steady state, not divergence.
    for (const entry of fileOnly) {
      divergence.push(`file-only: ${entry.id}`);
    }
  }

  // Raw structural config edits (only agents.list is touched; resolved
  // values never reach disk).
  let prunedFromConfig = 0;
  let rematerialized = 0;
  try {
    if (mode === "only" && divergence.length > 0) {
      logger.warn(
        "agent-files-migration: keeping agents.list because file verification found divergence; fix the reported entries and retry",
      );
    } else if (mode === "only") {
      const rawDoc = readRawConfigDoc(params.configPath);
      const rawList = rawDoc?.agents?.list;
      if (rawDoc && Array.isArray(rawList) && rawList.length > 0) {
        await ensureBackup();
        // Standing backup, intentionally left in place forever: the exact
        // agents.list that was removed from openclaw.json, restorable by
        // copying it back under agents.list (or by booting in "1" mode,
        // which rematerializes from the files).
        const backupPath = path.join(path.dirname(params.configPath), AGENTS_BACKUP_BASENAME);
        writeFileAtomicSync(
          backupPath,
          `${JSON.stringify(
            {
              savedAt: new Date().toISOString(),
              note: "agents.list pruned from openclaw.json by agent-files migration (OPENCLAW_AGENT_FILES=only). Authoritative copies live in <state>/agents/<id>/agent.json.",
              agents: rawList,
            },
            null,
            2,
          )}\n`,
        );
        delete rawDoc.agents.list;
        writeFileAtomicSync(params.configPath, `${JSON.stringify(rawDoc, null, 2)}\n`);
        prunedFromConfig = rawList.length;
      }
    } else if (mode === "dual" && fileOnly.length > 0) {
      const rawDoc = readRawConfigDoc(params.configPath);
      if (rawDoc) {
        if (!rawDoc.agents || typeof rawDoc.agents !== "object") rawDoc.agents = {};
        if (!Array.isArray(rawDoc.agents.list)) rawDoc.agents.list = [];
        const rawIds = new Set(
          rawDoc.agents.list
            .map((entry: { id?: string }) => (entry?.id ? normalizeAgentId(entry.id) : ""))
            .filter(Boolean),
        );
        const toAdd = fileOnly.filter((entry) => !rawIds.has(normalizeAgentId(entry.id)));
        if (toAdd.length > 0) {
          await ensureBackup();
          rawDoc.agents.list.push(...toAdd);
          writeFileAtomicSync(params.configPath, `${JSON.stringify(rawDoc, null, 2)}\n`);
          rematerialized = toAdd.length;
        }
      }
    }
  } catch (err) {
    logger.warn(
      `agent-files-migration: config ${mode === "only" ? "prune" : "rematerialize"} failed: ${String(err)}`,
    );
  }

  logger.info(
    `agent-files-migration: mode=${mode}, ${written} written, ${entries.length} config entries` +
      (prunedFromConfig > 0
        ? `, pruned ${prunedFromConfig} from openclaw.json (standing backup: ${AGENTS_BACKUP_BASENAME})`
        : "") +
      (rematerialized > 0 ? `, rematerialized ${rematerialized} into openclaw.json` : "") +
      `, divergence: ${divergence.length > 0 ? divergence.join("; ") : "none"}`,
  );
  return { total: entries.length, written, prunedFromConfig, rematerialized, divergence };
}
