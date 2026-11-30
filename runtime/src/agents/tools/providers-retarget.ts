/**
 * `providers` action=retarget (router plan B-7): the agent equivalent of `providers.retarget`. Moves every place that
 * names one provider connection (routing chains, the provider order, harness pools, chat pins and their accounts,
 * 1p.json model values and keys) onto another, in one step. Cron jobs and harness agents' models are listed for their
 * own writers.
 *
 * Open to every agent but a sandboxed session. The first call is the dry run: the plan, and `confirm_required` with a
 * token bound to it (`agents/providers/retarget/confirm.ts`). The same call with `confirm` and `reason` applies exactly
 * that plan, and is recorded. `dryRun: true` answers the plan alone.
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import { toolCallConfirmOf } from "../confirm/call.js";
import { emitCatalogChanged } from "../providers/events.js";
import { retargetConfirm } from "../providers/retarget/confirm.js";
import { applyRetarget, planRetarget, type RetargetStores } from "../providers/retarget/retarget.js";
import { keptToChangeLine, type RetargetPlan } from "../providers/retarget/types.js";

const log = createSubsystemLogger("agents/providers-retarget");

const SANDBOXED = "providers action=retarget is not available to a sandboxed session.";

export type RetargetToolContext = { sessionKey: string; runId: string; agentId: string; sandboxed?: boolean };

function err(code: string, message: string, plan?: RetargetPlan) {
  return { status: "error", error: code, message, ...(plan ? { plan } : {}) };
}

const PLAN_NOTE =
  "`references` is every place that names `from`, each with what it becomes (`after: null` is cleared or dropped). `kept` is what is left on purpose: the connection and its accounts, which Remove takes out after the move. `unmatchedModels` are models the references name that `to` does not list: a chat or route on one would not answer until it is changed. `targetAccounts` and `warnings` say how the target's accounts bill and whether failover reaches them.";

export async function executeRetarget(
  params: Record<string, unknown>,
  ctx: RetargetToolContext,
  stores: RetargetStores,
) {
  if (ctx.sandboxed) {
    return err("sandboxed", SANDBOXED);
  }
  const from = typeof params.provider === "string" ? params.provider.trim() : "";
  const to = typeof params.to === "string" ? params.to.trim() : "";
  if (!from || !to) {
    return err(
      "invalid_params",
      "retarget needs `provider` (the old connection's id) and `to` (the connection to move its references onto).",
    );
  }
  const plan = await planRetarget(stores, { from, to });
  if (params.dryRun === true) {
    return { status: "ok", plan, note: PLAN_NOTE };
  }
  if (plan.blockers.length > 0) {
    return err("blocked", plan.blockers.join("; "), plan);
  }
  if (plan.references.length === 0) {
    return { status: "ok", plan, note: `Nothing names ${from} any more: nothing to move.` };
  }
  const verdict = retargetConfirm({
    confirm: toolCallConfirmOf("providers", params),
    sessionKey: ctx.sessionKey,
    runId: ctx.runId,
    plan,
  });
  if (!verdict.ok) {
    return { ...err(verdict.error, verdict.message, plan), note: PLAN_NOTE };
  }
  const result = await applyRetarget(stores, { from, to, fingerprint: plan.fingerprint });
  if (!result.ok) {
    if (result.applied.length > 0) {
      // Some passes wrote before one stopped: the Confirmed notice and the log say what moved.
      verdict.recordConfirmed();
      emitCatalogChanged("providers.retarget");
    }
    return { ...err(result.error, result.message, result.plan), moved: result.applied };
  }
  verdict.recordConfirmed();
  emitCatalogChanged("providers.retarget");
  log.info(
    `evt=providers-retarget-by-agent agent=${ctx.agentId} session=${ctx.sessionKey} from=${from} to=${to} references=${result.applied.length}`,
  );
  return {
    status: "ok",
    from,
    to,
    moved: result.applied,
    kept: result.plan.kept,
    unmatchedModels: result.plan.unmatchedModels,
    targetAccounts: result.plan.targetAccounts,
    warnings: result.plan.warnings,
    note: [
      `Moved ${result.applied.length} reference(s) from ${from} to ${to}.`,
      keptToChangeLine(result.plan),
      `${from}'s connection and accounts are still there: remove them with action=disconnect once nothing else needs them.`,
    ]
      .filter(Boolean)
      .join(" "),
  };
}
