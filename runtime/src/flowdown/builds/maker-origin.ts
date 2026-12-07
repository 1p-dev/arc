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
    return prior ? heldOutsideOrigin(prior, patching) : null;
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
