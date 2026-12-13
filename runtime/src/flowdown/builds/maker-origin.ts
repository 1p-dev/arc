/**
 * WHO WROTE A FLOW, as the runtime recorded it (Frank, 24 Nov 2026; trust point 5).
 *
 * A flow that the operator or one of their agents wrote is inside, even when something outside fires it (a webhook,
 * an incoming email): the outside message is only its input. So a flow's messages are stamped by its MAKER, never by
 * its trigger:
 *
 * - The maker is the origin of the turn that built it (`readRunTurnOrigin` of the building run), recorded on the build
 *   row (`flow_builds.makerOrigin`) at the one write, `createFlowBuild`, from the compiler's in-process admission
 *   (`runtime/build-admission.ts`) or the patching tool's own run. A JSON caller cannot make an admission, and no
 *   caller's params, trigger payload or compiled artifact is read for it.
 * - A run is judged by the build it runs (`flow_runs.buildId`), read here from the store.
 * - Only the operator's origin stamps a flow's message (`flowMakerOriginStamp`), and only on a call that proved it is
 *   the run (a runtime grant bound to the run id). Every other maker, a build that records none (every build older than
 *   the column), and a store that will not read, stamp nothing: the message is outside.
 */

import type { DatabaseSync } from "node:sqlite";
import { getOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import {
  heldOutsideOrigin,
  isMessageOrigin,
  type MessageOrigin,
  moreOutsideOrigin,
  type TurnOrigin,
  turnIsInside,
} from "../../sessions/message-origin.js";
import { FLOW_SOURCE_CHANNEL } from "../../sessions/remote-author.js";

/**
 * Pure. The maker a build records from the turn that built it: that turn's origin, none when it has none or would not
 * read. An operator origin is recorded only for a turn POSITIVELY inside (`turnIsInside`): a system entry whose
 * origin only its chat's door gave is not one, so it records none.
 */
export function flowBuildMakerOriginOfTurn(turn: TurnOrigin | undefined): MessageOrigin | null {
  if (!turn || turn.unreadable === true || turn.origin === undefined) {
    return null;
  }
  if (turn.origin === "operator") {
    return turnIsInside(turn) ? "operator" : null;
  }
  return turn.origin;
}

/**
 * Pure. The maker of a build patched or instantiated from another: the operator's only when the flow's maker and the
 * patching turn both are, so an operator's patch cannot make a flow somebody outside wrote inside, and an outside
 * patch makes it outside.
 */
export function patchedFlowMakerOrigin(
  prior: MessageOrigin | null | undefined,
  patching: MessageOrigin | null | undefined,
): MessageOrigin | null {
  if (prior !== "operator") {
    if (prior) {
      return heldOutsideOrigin(prior, patching);
    }
    return patching && patching !== "operator" ? patching : null;
  }
  return patching ?? null;
}

/**
 * Pure. A run's maker: its build's, capped by its starter's origin when the run records one (an app's start is `api`),
 * so a starter outside cannot borrow an inside build's maker.
 */
export function cappedRunMakerOrigin(
  buildMaker: MessageOrigin | undefined,
  starter: MessageOrigin | undefined,
): MessageOrigin | undefined {
  if (buildMaker === undefined || starter === undefined) {
    return buildMaker;
  }
  return moreOutsideOrigin(buildMaker, starter);
}

/** The starter origin a run records (`flow_runs.starterOrigin`); undefined for none, an unknown run, or no store. */
export function readFlowRunStarterOrigin(runId: string | undefined): MessageOrigin | undefined {
  const id = runId?.trim();
  if (!id) {
    return undefined;
  }
  try {
    const row = getOrchestrationDb().prepare("SELECT starterOrigin FROM flow_runs WHERE id = ?").get(id) as
      | { starterOrigin?: unknown }
      | undefined;
    return isMessageOrigin(row?.starterOrigin) ? row.starterOrigin : undefined;
  } catch {
    return undefined;
  }
}

/** The parent run id a run records (`flow_runs.parentRunId`); undefined for none, an unknown run, or no store. */
export function readFlowRunParentId(runId: string | undefined): string | undefined {
  const id = runId?.trim();
  if (!id) {
    return undefined;
  }
  try {
    const row = getOrchestrationDb().prepare("SELECT parentRunId FROM flow_runs WHERE id = ?").get(id) as
      | { parentRunId?: unknown }
      | undefined;
    return typeof row?.parentRunId === "string" && row.parentRunId.trim() ? row.parentRunId.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a buildless run (acceptance smoke or an owner's explicit-artifact `flow.runs.start`)
 * was explicitly stamped `"operator"` by the runtime on `flow_runs.starterOrigin`.
 * Any run referencing a build (`buildId` non-empty) returns false so builds always decide their
 * own maker via `readFlowRunMakerOrigin`.
 */
export function isOperatorBuildlessFlowRun(runId: string | undefined): boolean {
  const id = runId?.trim();
  if (!id) {
    return false;
  }
  try {
    const row = getOrchestrationDb()
      .prepare("SELECT buildId, starterOrigin FROM flow_runs WHERE id = ?")
      .get(id) as { buildId?: unknown; starterOrigin?: unknown } | undefined;
    if (!row) {
      return false;
    }
    const hasBuild = typeof row.buildId === "string" && row.buildId.trim().length > 0;
    return !hasBuild && row.starterOrigin === "operator";
  } catch {
    return false;
  }
}

/** The recorded maker of the build a run runs, capped by its starter; undefined for none, an unknown run, or no store. */
export function readFlowRunMakerOrigin(runId: string | undefined): MessageOrigin | undefined {
  const id = runId?.trim();
  if (!id) {
    return undefined;
  }
  try {
    const row = getOrchestrationDb()
      .prepare(
        "SELECT b.makerOrigin AS makerOrigin, r.starterOrigin AS starterOrigin FROM flow_runs r " +
          "JOIN flow_builds b ON b.id = r.buildId WHERE r.id = ?",
      )
      .get(id) as { makerOrigin?: unknown; starterOrigin?: unknown } | undefined;
    return cappedRunMakerOrigin(
      isMessageOrigin(row?.makerOrigin) ? row.makerOrigin : undefined,
      isMessageOrigin(row?.starterOrigin) ? row.starterOrigin : undefined,
    );
  } catch {
    return undefined;
  }
}

/**
 * Pure. The origin a flow's message carries: the operator's for a run the operator's turn built, on a call that proved
 * it is that run; nothing otherwise, which is outside.
 */
export function flowMakerOriginStamp(
  makerOrigin: MessageOrigin | null | undefined,
  provedRun: boolean,
): { origin?: "operator" } {
  return provedRun && makerOrigin === "operator" ? { origin: "operator" } : {};
}

/**
 * What the runtime holds for a flow's message a plugin states an origin on (`gateway/server-plugins.ts`,
 * `narrowPluginStatedProvenance`): the target session's report, with the origin the flow's run earns by its recorded
 * maker in place of the report's empty one, and never more than the report's own where it has one. A stated origin is
 * narrowed by this, so the plugin's word adds nothing the store does not show.
 */
export function flowRunHeldTurn(
  report: TurnOrigin,
  flowRunId: string | undefined,
  readMaker: (runId: string | undefined) => MessageOrigin | undefined = readFlowRunMakerOrigin,
): TurnOrigin {
  if (!flowRunId) {
    return report;
  }
  const maker = readMaker(flowRunId) === "operator" ? ("operator" as const) : undefined;
  const { origin: reported, ...rest } = report;
  const origin = reported === undefined ? maker : moreOutsideOrigin(reported, maker);
  return { ...rest, ...(origin ? { origin } : {}) };
}

/**
 * A flow's message as its provenance: the flow's name and run, under the flow's tag (#770), with the operator's origin only
 * as `flowMakerOriginStamp` gives it.
 */
export function flowInputProvenance(args: { runId: string; flowName: string; origin?: "operator" }): InputProvenance {
  return {
    kind: "internal_system",
    sourceChannel: FLOW_SOURCE_CHANNEL,
    flow: { name: args.flowName, runId: args.runId },
    // Only a run the operator's turn built, on a call that proved it is the run (`flowdown/builds/maker-origin.ts`).
    ...(args.origin === "operator" ? { origin: "operator" as const } : {}),
  };
}

/**
 * The provenance of a flow run's message: the flow's, with the operator's origin only for a run of a build the
 * operator's turn made (`flow_builds.makerOrigin`), on a call that proved it is that run. Never from the trigger, the
 * call's params or the artifact: a webhook or an email that fires the flow is its input.
 */
export function flowRunInputProvenance(run: { id: string; flowName: string }, provedRun: boolean): InputProvenance {
  return flowInputProvenance({
    runId: run.id,
    flowName: run.flowName,
    ...flowMakerOriginStamp(readFlowRunMakerOrigin(run.id), provedRun),
  });
}

/**
 * Release timestamp of v4.0.38 (the first release carrying PR #208 / `flow_builds.makerOrigin`).
 * Builds created before this cutoff could never have recorded `makerOrigin`; NULL rows created
 * on or after this cutoff are intentionally outside (`flowBuildMakerOriginOfTurn` returning null
 * on door-default/unreadable turns) and must NOT be promoted on upgrade.
 */
export const PRE_MAKER_ORIGIN_CUTOFF_ISO = "2026-11-26T03:33:05.000Z";

export type FlowBuildOwnerUpgradeSummary = {
  total: number;
  promoted: number;
  alreadyOperator: number;
  outsideMaker: number;
  /** Builds created on or after #208's release whose `makerOrigin` is NULL (stay outside). */
  postCutoffNull: number;
  triggersTotal: number;
};

function countScalar(db: DatabaseSync, sql: string, ...args: string[]): number {
  const row = db.prepare(sql).get(...args) as { n?: unknown } | undefined;
  return typeof row?.n === "number" ? row.n : Number(row?.n ?? 0);
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName) as
    | { ok?: unknown }
    | undefined;
  return row?.ok === 1;
}

/**
 * Read-only dry-run count for the one-time flow build owner-origin upgrade migration (Design Gate item 14).
 * Promotes only NULL/empty `makerOrigin` builds created before #208 shipped (`PRE_MAKER_ORIGIN_CUTOFF_ISO`);
 * later NULL builds are reported separately in `postCutoffNull` and stay outside.
 * Triggers (webhook, schedule, app) inherit their run's maker origin from their build (`readFlowRunMakerOrigin`),
 * so flagging `flow_builds.makerOrigin` covers every trigger attached to those builds.
 */
export function countFlowBuildsForOwnerUpgrade(
  db: DatabaseSync = getOrchestrationDb(),
  cutoffIso: string = PRE_MAKER_ORIGIN_CUTOFF_ISO,
): FlowBuildOwnerUpgradeSummary {
  if (!tableExists(db, "flow_builds")) {
    return { total: 0, promoted: 0, alreadyOperator: 0, outsideMaker: 0, postCutoffNull: 0, triggersTotal: 0 };
  }
  const total = countScalar(db, "SELECT COUNT(*) AS n FROM flow_builds");
  const promoted = countScalar(
    db,
    "SELECT COUNT(*) AS n FROM flow_builds WHERE (makerOrigin IS NULL OR TRIM(makerOrigin) = '') AND createdAt < ?",
    cutoffIso,
  );
  const postCutoffNull = countScalar(
    db,
    "SELECT COUNT(*) AS n FROM flow_builds WHERE (makerOrigin IS NULL OR TRIM(makerOrigin) = '') AND createdAt >= ?",
    cutoffIso,
  );
  const alreadyOperator = countScalar(db, "SELECT COUNT(*) AS n FROM flow_builds WHERE makerOrigin = 'operator'");
  const outsideMaker = countScalar(
    db,
    "SELECT COUNT(*) AS n FROM flow_builds WHERE makerOrigin IS NOT NULL AND TRIM(makerOrigin) != '' AND makerOrigin != 'operator'",
  );
  const triggersTotal = tableExists(db, "flow_trigger_state")
    ? countScalar(db, "SELECT COUNT(*) AS n FROM flow_trigger_state")
    : 0;
  return { total, promoted, alreadyOperator, outsideMaker, postCutoffNull, triggersTotal };
}

/**
 * One-time upgrade backfill for existing flow builds (Design Gate item 14):
 * sets ONLY `makerOrigin = 'operator'` on pre-#208 rows (`createdAt < cutoffIso`)
 * where `makerOrigin` is NULL or empty. Recorded outside makers and post-#208 NULL rows
 * stay untouched and are counted separately.
 */
export function applyFlowBuildsOwnerUpgrade(
  db: DatabaseSync = getOrchestrationDb(),
  cutoffIso: string = PRE_MAKER_ORIGIN_CUTOFF_ISO,
): FlowBuildOwnerUpgradeSummary {
  const before = countFlowBuildsForOwnerUpgrade(db, cutoffIso);
  if (before.promoted > 0) {
    db.prepare(
      "UPDATE flow_builds SET makerOrigin = 'operator' WHERE (makerOrigin IS NULL OR TRIM(makerOrigin) = '') AND createdAt < ?",
    ).run(cutoffIso);
  }
  return before;
}
