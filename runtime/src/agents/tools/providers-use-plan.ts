/**
 * `providers` action=use_plan (A-1201-11): the agent's "Use this plan" from the Player One Provider card. It brings
 * back a Player One AI plan the operator removed, through `providers.plans.use`, which clears the removal and runs one
 * plan check. The operator removed that plan on purpose, so the call goes through the confirm step
 * (`agents/confirm/facts-confirm.ts`), bound to the plan id: a token for one plan never brings back another.
 */

import { isValidPlayerOnePlanId } from "../../canon/player-one-plans.js";
import type { LoopbackGatewayClient } from "../../gateway/loopback/client.js";
import { toolCallConfirmOf } from "../confirm/call.js";
import { factsConfirm } from "../confirm/facts-confirm.js";

export const PROVIDERS_USE_PLAN_CONFIRM_KIND = "providers:use-plan";

const SANDBOXED = "providers action=use_plan is not available to a sandboxed session.";

export type UsePlanToolContext = { sessionKey: string; runId: string; sandboxed?: boolean };

type Client = Pick<LoopbackGatewayClient, "request">;

export async function executeUsePlan(
  params: Record<string, unknown>,
  ctx: UsePlanToolContext,
  client: Client,
  now: () => number = Date.now,
) {
  if (ctx.sandboxed) {
    return { status: "error", error: "sandboxed", message: SANDBOXED };
  }
  const planId = typeof params.planId === "string" ? params.planId.trim() : "";
  if (!isValidPlayerOnePlanId(planId)) {
    return {
      status: "error",
      error: "invalid_params",
      message:
        "use_plan needs `planId`: the id of a Player One AI plan the operator removed (discover with provider 'player-one-provider' lists the plans; a removed one has account 'removed').",
    };
  }
  const verdict = factsConfirm(
    {
      kind: PROVIDERS_USE_PLAN_CONFIRM_KIND,
      confirm: toolCallConfirmOf("providers", params),
      sessionKey: ctx.sessionKey,
      runId: ctx.runId,
      fingerprint: `player-one-plan:${planId}`,
      facts: `bring Player One AI back on the plan ${planId}, which the operator removed: its account is added again and Arc may use it`,
      summary: `bring Player One AI back on the plan ${planId}`,
      intent: "bring it back",
      why: "the operator removed this plan on purpose",
      factsChanged: "the plan changed since that token was issued; ask again for this plan",
      data: { planId },
    },
    now(),
  );
  if (!verdict.ok) {
    return { status: "error", error: verdict.error, message: verdict.message };
  }
  const result = await client.request<Record<string, unknown>>("providers.plans.use", { planId });
  verdict.recordConfirmed();
  return {
    status: "ok",
    check: result,
    note:
      result?.status === "no-source"
        ? "This install has no Player One AI plans to bring back: they come with Player One Cloud."
        : "The plan check ran (`check`). A plan listed with account 'connected' is in use again; one the platform no longer lists cannot come back.",
  };
}
