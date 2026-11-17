/**
 * The sessions that reported to a position's last holder come under the
 * session that took the position over (Frank, 2026-11-17: in test 3 the old
 * manager's five workers appeared nowhere in its replacement's view of the
 * tree, which could not message them or learn they had finished). A holder
 * that died with workers still running can be replaced for that reason.
 *
 * Each direct report, every row whose lead (`leadKeyOf`) is the old holder,
 * is moved through the move lane's own writer and follow-up
 * (`sessions/arc-move-store.ts` `writeArcMove`, `teammate-move.ts`
 * `followArcMove`), in the one queue every move takes: its `reportsTo` names
 * the new holder, its runs report to the new holder, and it is told once, by
 * an `arc-moved` entry. Its division and role stay. The new holder takes the
 * old one's place, so the branch below a report keeps its depth and root and
 * is not written again.
 *
 * The move's own refusals that still apply are kept: a report is not moved
 * under a new holder that is below it (a loop, if a manager moved the new
 * session under one meanwhile), in another project, or sandboxed or opened by
 * another instance. A report that moved meanwhile is left where it went.
 * Each of those is named.
 */
import { sessionIndexGet } from "../../chat-catalog/session-index.js";
import { loadConfig } from "../../config/config.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readArcBranch, runArcMoveSerially, writeArcMove } from "../../sessions/arc-move-store.js";
import type { ArcMovePlan } from "../../sessions/arc-move.js";
import { isA2aSessionKeyShape } from "../../sessions/session-key-utils.js";
import { readLeadEntryFromStore } from "../../sessions/session-lineage-stamp.js";
import { leadKeyOf, resolveLineageChain } from "../../sessions/session-lineage.js";
import { isSessionAncestor } from "../../sessions/session-subtree.js";
import { resolveSandboxRuntimeStatus } from "../sandbox/runtime-status.js";
import { followArcMove } from "./teammate-move.js";

const log = createSubsystemLogger("agents/team-chat");

/** A report, by its key and the label it has, for the entry to name it. */
export type PositionReport = { sessionKey: string; label?: string };

/** The reports that now report to the new holder, and those that could not be moved. */
export type ReportsRepointed = { moved: PositionReport[]; notMoved: PositionReport[] };

/** The checks a move makes on the session a report goes under, and what each reads. */
export type RepointDeps = {
  isBelow: (ancestorKey: string, sessionKey: string) => boolean;
  projectOf: (sessionKey: string) => string | undefined;
  /** A sandboxed session or a chat another instance opened, which manages nothing of the operator's. */
  isClosed: (sessionKey: string) => boolean;
};

const DEFAULT_DEPS: RepointDeps = {
  isBelow: (ancestorKey, sessionKey) => isSessionAncestor({ ancestorKey, sessionKey }),
  projectOf: (sessionKey) => sessionIndexGet(sessionKey)?.projectId,
  isClosed: (sessionKey) =>
    isA2aSessionKeyShape(sessionKey) || resolveSandboxRuntimeStatus({ cfg: loadConfig(), sessionKey }).sandboxed,
};

/** Move every direct report of `fromKey` under `toKey`, which took its position over. Never throws. */
export async function repointPositionReports(params: {
  fromKey: string;
  toKey: string;
  /** The start's own key, so a retried start tells each report once. */
  idempotencyKey: string;
  deps?: Partial<RepointDeps>;
}): Promise<ReportsRepointed> {
  const { fromKey, toKey } = params;
  const deps: RepointDeps = { ...DEFAULT_DEPS, ...params.deps };
  return await runArcMoveSerially(async () => {
    const done: ReportsRepointed = { moved: [], notMoved: [] };
    let reports: string[];
    let place: { rootKey: string; depth: number };
    let closed: boolean;
    try {
      reports = readArcBranch(fromKey)
        .filter((node) => node.depth === 1)
        .map((node) => node.key);
      if (reports.length === 0) {
        return done;
      }
      const above = resolveLineageChain({ sessionKey: toKey, read: readLeadEntryFromStore, trustStamps: false });
      place = { rootKey: above.rootKey, depth: above.depth + 1 };
      closed = deps.isClosed(toKey);
    } catch (error) {
      log.warn("the reports of a position's last holder could not be read", {
        evt: "position-reports-not-read",
        from: fromKey,
        error: formatErrorMessage(error),
      });
      return done;
    }
    const toProject = deps.projectOf(toKey);
    for (const sessionKey of reports) {
      const row = loadSessionEntry(sessionKey).entry;
      const report: PositionReport = { sessionKey, ...(row?.label?.trim() ? { label: row.label.trim() } : {}) };
      const project = deps.projectOf(sessionKey);
      if (
        closed ||
        sessionKey === toKey ||
        deps.isBelow(sessionKey, toKey) ||
        (project !== undefined && toProject !== undefined && project !== toProject)
      ) {
        done.notMoved.push(report);
        continue;
      }
      const plan: ArcMovePlan = {
        sessionKey,
        from: { manager: fromKey, division: row?.arcTeam ?? null },
        to: { manager: toKey, division: row?.arcTeam ?? null },
        ...(row?.role ? { role: row.role } : {}),
        depth: place.depth,
      };
      let written = false;
      let below: string[] = [];
      try {
        // The branch below keeps its depth and root when the report does, as it
        // does when the new holder sits where the old one sat: not written again.
        const samePlace = row?.spawnDepth === place.depth && row?.rootSessionKey === place.rootKey;
        const branch = samePlace ? [] : readArcBranch(sessionKey);
        below = branch.map((node) => node.key);
        written = await writeArcMove({ plan, rootKey: place.rootKey, branch });
      } catch (error) {
        // The row is written first: a write that failed after it still moved the report.
        written = leadKeyOf(loadSessionEntry(sessionKey).entry) === toKey;
        log.warn("a report's move under a position's new holder did not finish", {
          evt: "position-report-move-failed",
          session: sessionKey,
          moved: written,
          error: formatErrorMessage(error),
        });
      }
      if (!written) {
        done.notMoved.push(report);
        continue;
      }
      done.moved.push(report);
      // Its runs and credential follow at once; the notice is queued behind any
      // turn the report is running, so it is not waited for here, holding the
      // move queue and the start, until that turn ends (review of step 5).
      void followArcMove({ plan, rootKey: place.rootKey, below }, `${params.idempotencyKey}:${sessionKey}`).catch(
        (error: unknown) => {
          log.warn("a report that came under a position's new holder was not told", {
            evt: "position-report-not-told",
            session: sessionKey,
            error: formatErrorMessage(error),
          });
        },
      );
    }
    log.info("a position's reports came under its new holder", {
      evt: "position-reports-repointed",
      from: fromKey,
      to: toKey,
      moved: done.moved.length,
      notMoved: done.notMoved.length,
    });
    return done;
  });
}
