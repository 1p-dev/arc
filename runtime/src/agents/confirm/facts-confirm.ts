// One confirm step for a tool call whose facts can change between the ask and the yes: the token is bound to the
// call's own arguments and to a fingerprint of the facts the agent was shown, so a change in between asks again. It
// answers in the words every tool's confirm takes (`call.ts`) and records the confirmed call (a Confirmed notice in
// the chat and a log line). Used by the `providers` tool's set_billing, disconnect and use_plan; the older confirms
// (retarget, link_router_key, agent_use) carry their own copy of the same steps.

import { type ToolCallConfirm, confirmReasonRequiredMessage, confirmRequiredMessage } from "./call.js";
import { cleanConfirmReason } from "./reason.js";
import { recordConfirmedCall } from "./record.js";
import { type ConfirmBinding, type ConfirmRefusal, consumeConfirmToken, issueConfirmToken } from "./tokens.js";

export type FactsConfirmVerdict =
  | { ok: true; reason: string; recordConfirmed: () => void }
  | { ok: false; error: "confirm_required" | "confirm_reason_required"; message: string };

export type FactsConfirmRequest = {
  /** What is being confirmed (`providers:set-billing`): one kind's token never confirms another. */
  kind: string;
  confirm: ToolCallConfirm;
  sessionKey: string;
  runId: string;
  /** The facts the agent was shown, as they stand now. */
  fingerprint: string;
  /** What this call would do and why it is asked, after "this <tool> call would ...". */
  facts: string;
  /** What the Confirmed notice says the agent confirmed, after "that this would ...". */
  summary: string;
  /** After "If you mean to": "set it", "disconnect it". */
  intent: string;
  /** After "one line on why": "you are changing how it bills". */
  why: string;
  /** Why a token was refused because the facts changed. */
  factsChanged: string;
  /** Plain facts for the notice and the log; never a secret. */
  data: Record<string, unknown>;
};

export function factsConfirm(request: FactsConfirmRequest, now: number = Date.now()): FactsConfirmVerdict {
  const { confirm } = request;
  const sessionKey = request.sessionKey.trim();
  const binding: ConfirmBinding = {
    kind: request.kind,
    sessionKey,
    runId: request.runId,
    parts: { tool: confirm.tool, call: confirm.call },
    fingerprint: request.fingerprint,
  };
  let refused: ConfirmRefusal | undefined;
  if (confirm.presented) {
    const reason = cleanConfirmReason(confirm.presented.reason);
    if (!reason) {
      return answer("confirm_reason_required", confirmReasonRequiredMessage({ tool: confirm.tool, why: request.why }));
    }
    const spent = consumeConfirmToken(confirm.presented.token, binding, now);
    if (spent.ok) {
      confirm.state.confirmed = true;
      return {
        ok: true,
        reason,
        recordConfirmed: () =>
          void recordConfirmedCall({
            kind: request.kind,
            tool: confirm.tool,
            summary: `that this would ${request.summary}`,
            reason,
            sessionKey,
            runId: request.runId,
            data: request.data,
          }),
      };
    }
    const { ok: _ok, ...why } = spent;
    refused = why;
  }
  const { token } = issueConfirmToken(binding, now);
  return answer(
    "confirm_required",
    confirmRequiredMessage({
      facts: `this ${confirm.tool} call would ${request.facts}`,
      tool: confirm.tool,
      token,
      intent: request.intent,
      factsChanged: request.factsChanged,
      ...(refused ? { refused } : {}),
    }),
  );
}

function answer(error: "confirm_required" | "confirm_reason_required", text: string): FactsConfirmVerdict {
  return { ok: false, error, message: text.slice(error.length + 2) };
}
