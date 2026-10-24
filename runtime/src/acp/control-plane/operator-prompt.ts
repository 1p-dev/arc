/**
 * When an ACP coding harness is sent the install's operator text
 * (planning/install-extensions, open question 2).
 *
 * A harness runs its own agent loop with its own system prompt, so the
 * operator text leads the first prompt of every harness session Player One
 * starts (prependOperatorPrompt). The harness keeps that prompt in its own
 * history, which a reconnect or a resume replays, so later turns are not sent
 * it again. `acp.operatorPromptPending` carries "the next turn reaches a
 * harness session that has not had it" across turns and gateway restarts.
 */

import type { SessionAcpMeta } from "../../config/sessions/types.js";
import { hasOperatorPrompt } from "../../plugins/operator-extensions/first-prompt.js";
import type { OperatorExtension } from "../../plugins/operator-extensions/load.js";

type OperatorPromptPendingField = Pick<SessionAcpMeta, "operatorPromptPending">;

/** The meta field for a pending value: the key is present only while the text is pending. */
export function operatorPromptPendingField(pending: boolean | undefined): OperatorPromptPendingField {
  return pending ? { operatorPromptPending: true } : {};
}

/** Keeps a pending text through a rewrite of the meta. */
export function carryOperatorPromptPending(meta: SessionAcpMeta | undefined): OperatorPromptPendingField {
  return operatorPromptPendingField(meta?.operatorPromptPending);
}

/** A newly initialised session is pending unless it resumed an existing harness session. */
export function operatorPromptOnInit(params: {
  resumed: boolean;
  packages: readonly OperatorExtension[];
}): OperatorPromptPendingField {
  return operatorPromptPendingField(!params.resumed && hasOperatorPrompt(params.packages));
}

/**
 * The pending value once a turn has ended, or undefined to leave it as it is.
 * A turn that carried the text clears it once the turn completed or the harness
 * produced output; one that failed before any output keeps it, so the text is
 * sent twice rather than never. A oneshot session's harness session is closed
 * after every turn and its next turn starts a fresh one, so it is pending again.
 */
export function operatorPromptPendingAfterTurn(params: {
  mode: SessionAcpMeta["mode"];
  carried: boolean;
  delivered: boolean;
  packages: readonly OperatorExtension[];
}): boolean | undefined {
  if (params.mode === "oneshot" && hasOperatorPrompt(params.packages)) {
    return true;
  }
  if (params.carried && params.delivered) {
    return false;
  }
  return undefined;
}
