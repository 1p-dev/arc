import {
  applyCatalogueLineageRepair,
  planCatalogueLineageRepair,
  readCatalogueLineageRows,
  type CatalogueLineageFix,
} from "../chat-catalog/catalogue-branch.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

const log = createSubsystemLogger("session-lineage-backfill");

/** How many keys the log names. */
const LOGGED_FIXES = 10;

/**
 * Put each catalogue row that has no sessions.db row under the root and at the
 * depth its catalogue lead chain gives (`chat-catalog/catalogue-branch.ts`).
 * A move or a detach before A-1125-11 re-rooted only the rows sessions.db
 * holds, so such a row stayed in its old tree. A row sessions.db stamps is the
 * lineage sweep's, which logs a stamp its chain disproves rather than writing
 * over it, and is left alone here too. Runs after that sweep on every boot;
 * the second run finds nothing. `dryRun` answers what it would write.
 */
export function repairCatalogueLineage(params: { dryRun?: boolean } = {}): CatalogueLineageFix[] {
  const fixes = planCatalogueLineageRepair(readCatalogueLineageRows(), (key) => !hasStoreRow(key));
  if (fixes.length === 0 || params.dryRun) {
    return fixes;
  }
  applyCatalogueLineageRepair(fixes);
  log.info(
    `catalogue lineage: ${fixes.length} catalogue-only row(s) moved under the root their lead chain gives: ` +
      fixes
        .slice(0, LOGGED_FIXES)
        .map((fix) => `${fix.key} ${fix.fromRoot ?? "-"}@${fix.fromDepth} -> ${fix.toRoot}@${fix.toDepth}`)
        .join(", "),
    { evt: "catalogue-lineage-repaired", count: fixes.length },
  );
  return fixes;
}

function hasStoreRow(sessionKey: string): boolean {
  try {
    return loadSessionEntry(sessionKey).entry !== undefined;
  } catch {
    // A store that will not read proves nothing: leave the row as it is.
    return true;
  }
}
