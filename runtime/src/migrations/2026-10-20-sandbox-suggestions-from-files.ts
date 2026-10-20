/**
 * Every agent's old SUGGESTIONS.md, imported once as rows marked `imported`
 * (operator ruling, 2026-10-20, item A6 of the public sandbox audit).
 *
 * `suggestion_record` stopped writing the file in the same release; from then
 * on the owner reads suggestions only through `agent_suggestions`, fenced as a
 * visitor's words. This brings the entries written before the change across,
 * so nothing the owner had not read yet is lost.
 *
 * WHAT IS READ. For every registered agent, its workspace and, for a jailed
 * agent whose sandbox was a per-agent copy, that copy
 * (`legacySuggestionsDirs`). Bounded, symlink-refusing and untrusted throughout
 * (`agents/sandbox/suggestions/legacy-file.ts`). The reads are asynchronous, so
 * they are `prepare`'s; `run` makes the inserts inside the runner's
 * transaction.
 *
 * THE FILE STAYS. It is left where it is, still hidden from the jail and kept
 * out of the jail upload and its signature, because the previous image is a
 * rollback candidate and reads it. Removing the left-over files, and then the
 * guards that hide them, is a later step (TODO.md).
 *
 * ONCE. The marker makes it once; the ids, derived from each entry's content,
 * make a second run add nothing even without the marker.
 */
import fs from "node:fs/promises";
import { listAgentIds } from "../agents/agent-scope.js";
import {
  type ImportedSuggestion,
  legacySuggestionsDirs,
  parseLegacySuggestions,
  readLegacySuggestionsFile,
} from "../agents/sandbox/suggestions/legacy-file.js";
import { insertImportedSandboxSuggestions, storedSandboxSuggestionIds } from "../agents/sandbox/suggestions/store.js";
import { resolvePlayerOneConfigPath } from "../canon/paths.js";
import type { PlayerOneConfig } from "../config/config.js";
import { readConfigSourceForProjection } from "../config/io.js";
import { composeAgentsIntoConfig } from "../config/mutate.js";
import type { PlayerOneMigration, PlayerOneMigrationContext, PlayerOneMigrationLogger } from "./types.js";

export const SANDBOX_SUGGESTIONS_FROM_FILES_ID = "2026-10-20-sandbox-suggestions-from-files";

/** What `prepare` read: the rows each agent's files make, and what it could not bring. */
export type SuggestionsFromFilesPrepared = {
  rows: ImportedSuggestion[];
  /** Agents with a file read only in part because it was past the size bound. */
  truncated: string[];
  /** Agents whose sandbox kept per-chat or shared copies, which are not read. */
  unattributed: string[];
};

function readPrepared(context: PlayerOneMigrationContext): SuggestionsFromFilesPrepared | undefined {
  const value = context.prepared as SuggestionsFromFilesPrepared | undefined;
  return value && Array.isArray(value.rows) ? value : undefined;
}

async function readComposedConfig(): Promise<PlayerOneConfig> {
  const configPath = resolvePlayerOneConfigPath();
  try {
    await fs.access(configPath);
  } catch {
    return composeAgentsIntoConfig({});
  }
  return readConfigSourceForProjection(configPath) as PlayerOneConfig;
}

export function createSandboxSuggestionsFromFilesMigration(
  deps: { config?: () => Promise<PlayerOneConfig>; nowMs?: () => number } = {},
): PlayerOneMigration {
  return {
    id: SANDBOX_SUGGESTIONS_FROM_FILES_ID,
    introducedIn: "4.0.10",
    kind: "boot-once",
    prepare: async ({ log }: { log: PlayerOneMigrationLogger }): Promise<SuggestionsFromFilesPrepared> => {
      const config = await (deps.config ?? readComposedConfig)();
      const nowMs = (deps.nowMs ?? Date.now)();
      const prepared: SuggestionsFromFilesPrepared = { rows: [], truncated: [], unattributed: [] };
      for (const agentId of listAgentIds(config)) {
        let found: ReturnType<typeof legacySuggestionsDirs>;
        try {
          found = legacySuggestionsDirs(config, agentId);
        } catch {
          // An agent with no workspace here (one that runs on another
          // instance) never had a file here either.
          continue;
        }
        if (found.unattributed) {
          prepared.unattributed.push(agentId);
        }
        for (const dir of found.dirs) {
          const file = await readLegacySuggestionsFile(dir);
          if (!file) {
            continue;
          }
          if (file.truncated) {
            prepared.truncated.push(agentId);
          }
          prepared.rows.push(...parseLegacySuggestions({ agentId, file, nowMs }));
        }
      }
      log.info(
        `${SANDBOX_SUGGESTIONS_FROM_FILES_ID}: ${prepared.rows.length} entr${prepared.rows.length === 1 ? "y" : "ies"} read from old suggestion files`,
      );
      return prepared;
    },
    run: (context) => {
      const prepared = readPrepared(context);
      if (!prepared) {
        throw new Error("not prepared: the old suggestion files were not read on this boot");
      }
      const inserted = insertImportedSandboxSuggestions(context.db, prepared.rows);
      context.log.info(
        `${SANDBOX_SUGGESTIONS_FROM_FILES_ID}: ${inserted} imported as untrusted rows; the files are left in place`,
      );
      if (prepared.truncated.length > 0) {
        context.log.warn(
          `${SANDBOX_SUGGESTIONS_FROM_FILES_ID}: only the newest part of an oversized file was imported for ${prepared.truncated.join(", ")}`,
        );
      }
      if (prepared.unattributed.length > 0) {
        context.log.warn(
          `${SANDBOX_SUGGESTIONS_FROM_FILES_ID}: per-chat or shared sandbox copies were not read for ${prepared.unattributed.join(", ")}`,
        );
      }
    },
    verify: (context) => {
      const prepared = readPrepared(context);
      if (!prepared) {
        return false;
      }
      const ids = prepared.rows.map((row) => row.id);
      return ids.length === 0 || storedSandboxSuggestionIds(context.db, ids).size === new Set(ids).size;
    },
  };
}

export const migration: PlayerOneMigration = createSandboxSuggestionsFromFilesMigration();
