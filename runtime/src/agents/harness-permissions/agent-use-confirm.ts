import { type ToolCallConfirm, confirmReasonRequiredMessage, confirmRequiredMessage } from "../confirm/call.js";
import { cleanConfirmReason } from "../confirm/reason.js";
import { recordConfirmedCall } from "../confirm/record.js";
import { consumeConfirmToken, issueConfirmToken, type ConfirmBinding, type ConfirmRefusal } from "../confirm/tokens.js";

/**
 * The confirm step an agent takes to turn an account's "Let my agents use it" switch OFF (A-1127-11, canon `agent-use.ts`;
 * turning it on is the operator's yes on a card since 7 Dec 2026),
 * a sibling of the harness settings' (`confirm.ts`, `harness:settings`) in the words and shape every tool's confirm
 * takes (`agents/confirm/call.ts`). Every agent call to set it asks: the first answer is `confirm_required` with a
 * token, and the same call sent again with the token and a reason goes ahead and is recorded (a Confirmed notice in the
 * chat and a log line). The operator sets it from Accounts with no step.
 *
 * The token is bound to this call's own arguments and to what it would do (the account, on or off), so a token for one
 * change never makes another.
 */

export const HARNESS_AGENT_USE_CONFIRM_KIND = "harness:agent-use";

export type AgentUseConfirmVerdict =
  /**
   * Go ahead: `by` is what the account records as who set it, the confirming session and its why. `recordConfirmed`
   * writes the Confirmed notice and its log line: called once the switch is stored, so a failed write leaves none.
   */
  | { ok: true; by: string; recordConfirmed: () => void }
  | { ok: false; error: "confirm_required" | "confirm_reason_required"; message: string };

/**
 * Whether the agent's call to set `profileId`'s switch to `allowed` goes ahead, or the answer that asks it to confirm.
 * `account` names it as the agent's list does. `now` is for tests.
 */
export function harnessAgentUseConfirmRefusal(
  params: {
    confirm: ToolCallConfirm;
    sessionKey: string;
    runId: string;
    profileId: string;
    account: string;
    /**
     * The account id the chat's record of the confirm names: a sandboxed caller's stand-in, with `profileId` kept for
     * the operator's card. `profileId` when left out.
     */
    recordedProfileId?: string;
    /** Off only: turning the switch on is the operator's yes on a card (`tools/account-use-card.ts`), never a token. */
    allowed: false;
  },
  now: number = Date.now(),
): AgentUseConfirmVerdict {
  const { confirm, profileId, allowed } = params;
  const sessionKey = params.sessionKey.trim();
  const does = "stop your agents using";
  const binding: ConfirmBinding = {
    kind: HARNESS_AGENT_USE_CONFIRM_KIND,
    sessionKey,
    runId: params.runId,
    parts: { tool: confirm.tool, call: confirm.call },
    fingerprint: JSON.stringify([profileId, allowed]),
  };
  let refused: ConfirmRefusal | undefined;
  if (confirm.presented) {
    const reason = cleanConfirmReason(confirm.presented.reason);
    if (!reason) {
      return answer(
        "confirm_reason_required",
        confirmReasonRequiredMessage({ tool: confirm.tool, why: "you are making this change" }),
      );
    }
    const spent = consumeConfirmToken(confirm.presented.token, binding, now);
    if (spent.ok) {
      confirm.state.confirmed = true;
      const recordConfirmed = () =>
        void recordConfirmedCall({
          kind: HARNESS_AGENT_USE_CONFIRM_KIND,
          tool: confirm.tool,
          summary: `that this would ${does} ${params.account}`,
          ...(params.recordedProfileId ? { operatorSummary: `that this would ${does} ${profileId}` } : {}),
          reason,
          sessionKey,
          runId: params.runId,
          data: { profileId: params.recordedProfileId ?? profileId, allowed },
        });
      return { ok: true, by: `${sessionKey || "an agent"}: ${reason}`, recordConfirmed };
    }
    const { ok: _ok, ...why } = spent;
    refused = why;
  }
  const { token } = issueConfirmToken(binding, now);
  return answer(
    "confirm_required",
    confirmRequiredMessage({
      facts: `this ${confirm.tool} call would ${does} ${params.account}, whose provider's terms may want a person driving it`,
      tool: confirm.tool,
      token,
      intent: "make this change",
      factsChanged: "what the call would change is not what it was when that token was issued",
      ...(refused ? { refused } : {}),
    }),
  );
}

function answer(error: "confirm_required" | "confirm_reason_required", text: string): AgentUseConfirmVerdict {
  return { ok: false, error, message: text.slice(error.length + 2) };
}
