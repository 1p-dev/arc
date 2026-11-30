// providers.retarget (router plan B-7): the confirm step an agent takes to
// apply a retarget, in the words and shape every tool's confirm takes
// (`agents/confirm/call.ts`), a sibling of `providers` action=agent_use's.
//
// The first call is the dry run: it answers with the plan and
// `confirm_required` carrying a token. The token is bound to this call's own
// arguments and to the plan's fingerprint, so it applies exactly the dry run
// the agent was shown: a reference that moved in between asks again. The same
// call sent again with the token and a reason applies it, and is recorded (a
// Confirmed notice in the chat and a log line). It moves where chats bill, so
// every agent call asks; none is refused for it (D-1130-own-setup-is-a-yes).

import { type ToolCallConfirm, confirmReasonRequiredMessage, confirmRequiredMessage } from "../../confirm/call.js";
import { cleanConfirmReason } from "../../confirm/reason.js";
import { recordConfirmedCall } from "../../confirm/record.js";
import {
  consumeConfirmToken,
  issueConfirmToken,
  type ConfirmBinding,
  type ConfirmRefusal,
} from "../../confirm/tokens.js";
import { keptToChangeLine, type RetargetPlan } from "./types.js";

export const PROVIDERS_RETARGET_CONFIRM_KIND = "providers:retarget";

export type RetargetConfirmVerdict =
  | { ok: true; reason: string; recordConfirmed: () => void }
  | { ok: false; error: "confirm_required" | "confirm_reason_required"; message: string };

export function retargetConfirm(
  params: { confirm: ToolCallConfirm; sessionKey: string; runId: string; plan: RetargetPlan },
  now: number = Date.now(),
): RetargetConfirmVerdict {
  const { confirm, plan } = params;
  const sessionKey = params.sessionKey.trim();
  const binding: ConfirmBinding = {
    kind: PROVIDERS_RETARGET_CONFIRM_KIND,
    sessionKey,
    runId: params.runId,
    parts: { tool: confirm.tool, call: confirm.call },
    fingerprint: plan.fingerprint,
  };
  const what = `move ${plan.references.length} reference(s) from ${plan.from} to ${plan.to}`;
  const cost = plan.warnings.length > 0 ? `. On ${plan.to}: ${plan.warnings.join("; ")}` : "";
  const left = keptToChangeLine(plan);
  const leftOut = left ? `. ${left.replace(/\.$/, "")}` : "";
  let refused: ConfirmRefusal | undefined;
  if (confirm.presented) {
    const reason = cleanConfirmReason(confirm.presented.reason);
    if (!reason) {
      return answer(
        "confirm_reason_required",
        confirmReasonRequiredMessage({ tool: confirm.tool, why: "you are moving these references" }),
      );
    }
    const spent = consumeConfirmToken(confirm.presented.token, binding, now);
    if (spent.ok) {
      confirm.state.confirmed = true;
      const recordConfirmed = () =>
        void recordConfirmedCall({
          kind: PROVIDERS_RETARGET_CONFIRM_KIND,
          tool: confirm.tool,
          summary: `that this would ${what}, which changes which account those chats and routes bill`,
          reason,
          sessionKey,
          runId: params.runId,
          data: { from: plan.from, to: plan.to, references: plan.references.length, fingerprint: plan.fingerprint },
        });
      return { ok: true, reason, recordConfirmed };
    }
    const { ok: _ok, ...why } = spent;
    refused = why;
  }
  const { token } = issueConfirmToken(binding, now);
  return answer(
    "confirm_required",
    confirmRequiredMessage({
      facts: `this ${confirm.tool} call would ${what} (the plan beside this answer lists each one), which changes which account those chats and routes bill${cost}${leftOut}`,
      tool: confirm.tool,
      token,
      intent: "move them",
      factsChanged: "the references changed since that token was issued; read the new plan",
      ...(refused ? { refused } : {}),
    }),
  );
}

function answer(error: "confirm_required" | "confirm_reason_required", text: string): RetargetConfirmVerdict {
  return { ok: false, error, message: text.slice(error.length + 2) };
}
