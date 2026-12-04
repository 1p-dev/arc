import { sessionIndexSetLineage } from "../chat-catalog/session-index.js";
import { loadConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import { SessionStore } from "../config/sessions.js";
import { dbGetMeta, dbSetMeta, sessionsDbReady } from "../config/sessions/sessions-db.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { resolveGatewaySessionStoreTargets } from "../gateway/session-utils.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { leadKeyOf } from "./session-lineage.js";

const log = createSubsystemLogger("session-lineage-backfill");

/** Done-marker stored in `sessions_meta` (sessions.db) so later boots skip the full scan. */
function repairDoneMetaKey(): string {
  return `harness_subagent_root_repair:v1:done:${resolveStateDir(process.env)}`;
}

/** How many keys the log names. */
const LOGGED_FIXES = 10;

/** One harness subagent the repair re-roots. */
export type HarnessSubagentRootFix = {
  key: string;
  storePath: string;
  leadKey: string;
  fromRoot: string | null;
  toRoot: string;
  depth: number;
};

/**
 * Pure. Where a harness subagent belongs: its harness chat's root (the chat's
 * stored root when the chat has a lead, else the chat itself), one level below
 * the chat. Undefined when its row says nothing to change, or the chat's own row
 * proves nothing (no row, or a lead and no stored root yet).
 */
export function decideHarnessSubagentRoot(params: {
  entry: Pick<SessionEntry, "harnessSubagent" | "reportsTo" | "spawnedBy" | "parentSessionKey" | "rootSessionKey">;
  parent:
    | Pick<SessionEntry, "reportsTo" | "spawnedBy" | "parentSessionKey" | "rootSessionKey" | "spawnDepth">
    | undefined;
}): { leadKey: string; root: string; depth: number } | undefined {
  const { entry, parent } = params;
  const leadKey = entry.harnessSubagent ? leadKeyOf(entry) : null;
  if (!leadKey || !parent) {
    return undefined;
  }
  const parentHasLead = leadKeyOf(parent) !== null;
  const root = parentHasLead ? parent.rootSessionKey?.trim() : leadKey;
  if (!root || root === entry.rootSessionKey) {
    return undefined;
  }
  const parentDepth = parentHasLead && typeof parent.spawnDepth === "number" ? parent.spawnDepth : 0;
  return { leadKey, root, depth: parentDepth + 1 };
}

/**
 * Re-root the harness subagents an earlier build stamped at their harness chat
 * rather than at the chat's root (A-1125-13, 25 Nov 2026: `resolveRootSessionKey`
 * takes a harness chat, whose key is no helper's, as its own root, so a harness
 * chat in an arc put every subagent out of the arc's tree). The lineage sweep
 * logs a sessions.db stamp its chain disproves and keeps it, so these needed a
 * repair of their own; it touches only rows a harness subagent's recorder wrote
 * (`harnessSubagent`). It writes the row through the store's partial update, as
 * a move does, and the catalogue's row. Runs after the sweep on every boot; the
 * second run finds nothing. `dryRun` answers what it would write.
 */
export async function repairHarnessSubagentRoots(
  params: { dryRun?: boolean; force?: boolean } = {},
): Promise<HarnessSubagentRootFix[]> {
  const doneKey = repairDoneMetaKey();
  if (!params.dryRun && !params.force && sessionsDbReady() && dbGetMeta(doneKey) !== undefined) {
    return [];
  }
  const fixes: HarnessSubagentRootFix[] = [];
  for (const target of resolveGatewaySessionStoreTargets(loadConfig())) {
    SessionStore.forEach(target.storePath, (row) => {
      if (!row.entry.harnessSubagent) {
        return;
      }
      const parentKey = leadKeyOf(row.entry);
      const decided = decideHarnessSubagentRoot({
        entry: row.entry,
        parent: parentKey ? loadSessionEntry(parentKey).entry : undefined,
      });
      if (decided) {
        fixes.push({
          key: row.sessionKey,
          storePath: target.storePath,
          leadKey: decided.leadKey,
          fromRoot: row.entry.rootSessionKey ?? null,
          toRoot: decided.root,
          depth: decided.depth,
        });
      }
    });
  }
  if (params.dryRun) {
    return fixes;
  }
  if (fixes.length > 0) {
    for (const fix of fixes) {
      await SessionStore.update(fix.storePath, fix.key, async (current) =>
        current.rootSessionKey === fix.toRoot ? null : { rootSessionKey: fix.toRoot, spawnDepth: fix.depth },
      );
      sessionIndexSetLineage(fix.key, { leadKey: fix.leadKey, rootKey: fix.toRoot, depth: fix.depth });
    }
    log.info(
      `harness subagents: ${fixes.length} row(s) moved under their harness chat's root: ` +
        fixes
          .slice(0, LOGGED_FIXES)
          .map((fix) => `${fix.key} ${fix.fromRoot ?? "-"} -> ${fix.toRoot}@${fix.depth}`)
          .join(", "),
      { evt: "harness-subagent-root-repaired", count: fixes.length },
    );
  }
  if (sessionsDbReady()) {
    try {
      dbSetMeta(doneKey, JSON.stringify({ doneAt: new Date().toISOString(), fixed: fixes.length }));
    } catch {
      // Failing to persist the done-marker only costs repeating the scan on the next boot.
    }
  }
  return fixes;
}
