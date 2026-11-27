import { confirmReasonRequiredMessage, confirmRequiredMessage } from "../confirm/call.js";
import { cleanConfirmReason } from "../confirm/reason.js";
import { recordConfirmedCall } from "../confirm/record.js";
import { consumeConfirmToken, issueConfirmToken, type ConfirmBinding, type ConfirmRefusal } from "../confirm/tokens.js";
import type { HarnessPermissionRefusal } from "./settings.js";
import type { HarnessCreator } from "./start.js";

/**
 * The confirm step for a harness agent's settings (A-1127-07), in the words and shape every tool's confirm takes
 * (`agents/confirm/call.ts`). As its settings are checked (`settings.ts`), a call that can confirm notes what it would
 * do that asks one: a move to another computer, a read-only agent let to write again, anything on a paired computer,
 * an MCP server that uses a secret. Here, once every other check has passed and before anything is written, the call
 * is answered `confirm_required` with a token, or, sent again with the token and a reason, goes ahead and is
 * recorded (a Confirmed notice in the chat and a log line).
 *
 * The token is bound to this call's own arguments and to what it would do, so a token for one change never makes
 * another, and a change that would now do something else asks again.
 */

export const HARNESS_SETTINGS_CONFIRM_KIND = "harness:settings";

/**
 * Whether the call goes ahead (null), or the refusal to answer: `confirm_required` with a token, or
 * `confirm_reason_required` for a token sent without a reason (that token is not spent). `target` names the agent
 * the call makes or changes, as the facts say it. `now` is for tests.
 */
export function harnessSettingsConfirmRefusal(
  editor: HarnessCreator,
  target: string,
  now: number = Date.now(),
): HarnessPermissionRefusal | null {
  if (editor.kind !== "agent" || !editor.confirm || editor.confirm.items.length === 0) {
    return null;
  }
  const confirm = editor.confirm;
  if (confirm.state.confirmed) {
    return null;
  }
  const items = [...new Set(confirm.items)];
  const facts = `for ${target}, this ${confirm.tool} call would ${items.join(", and ")}`;
  const sessionKey = editor.sessionKey?.trim() ?? "";
  const binding: ConfirmBinding = {
    kind: HARNESS_SETTINGS_CONFIRM_KIND,
    sessionKey,
    runId: editor.runId ?? "",
    parts: { tool: confirm.tool, call: confirm.call },
    fingerprint: JSON.stringify([target, items]),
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
      void recordConfirmedCall({
        kind: HARNESS_SETTINGS_CONFIRM_KIND,
        tool: confirm.tool,
        summary: `the change to ${target} (${items.join("; ")})`,
        reason,
        sessionKey,
        runId: editor.runId ?? "",
        data: { target, changes: items },
      });
      return null;
    }
    const { ok: _ok, ...why } = spent;
    refused = why;
  }
  const { token } = issueConfirmToken(binding, now);
  return answer(
    "confirm_required",
    confirmRequiredMessage({
      facts,
      tool: confirm.tool,
      token,
      intent: "make this change",
      factsChanged: "what the call would change is not what it was when that token was issued",
      ...(refused ? { refused } : {}),
    }),
  );
}

/** The refusal as the harness tools answer one: the code, and the sentence after it. */
function answer(error: string, text: string): HarnessPermissionRefusal {
  return { ok: false, error, message: text.slice(error.length + 2) };
}
