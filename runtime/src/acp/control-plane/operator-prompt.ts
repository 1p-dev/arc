/**
 * When an ACP coding harness is sent the host's rules: the install-neutral
 * guard and the operator packages' added skills (private-repo/1p/plans/install-extensions/,
 * open question 2).
 *
 * A harness runs its own agent loop with its own system prompt, so the rules
 * lead the first prompt of every harness session Player One starts
 * (prependHostRules). The harness keeps that prompt in its own
 * history, which a reconnect or a resume replays, so later turns are not sent
 * it again. `acp.operatorPromptPending` carries "the next turn reaches a
 * harness session that has not had it" across turns and gateway restarts.
 */

import type { SessionAcpMeta } from "../../config/sessions/types.js";
import { hasHostRules } from "../../plugins/operator-extensions/first-prompt.js";
import type { OperatorExtension } from "../../plugins/operator-extensions/load.js";
import type { AcpRuntimeHandle } from "../runtime/types.js";

type OperatorPromptPendingField = Pick<SessionAcpMeta, "operatorPromptPending">;

/** The meta field for a pending value: the key is present only while the text is pending. */
export function operatorPromptPendingField(pending: boolean | undefined): OperatorPromptPendingField {
  return pending ? { operatorPromptPending: true } : {};
}

/** Keeps a pending text through a rewrite of the meta. */
export function carryOperatorPromptPending(meta: SessionAcpMeta | undefined): OperatorPromptPendingField {
  return operatorPromptPendingField(meta?.operatorPromptPending);
}

/** A newly initialized session is pending unless it resumed an existing harness session. */
export function operatorPromptOnInit(params: {
  resumed: boolean;
  packages: readonly OperatorExtension[];
}): OperatorPromptPendingField {
  return operatorPromptPendingField(!params.resumed && hasHostRules(params.packages));
}

/**
 * The pending value a re-ensured handle's meta keeps. When resuming the stored
 * harness session failed and the manager fell back to another harness session,
 * that session has not had the text, so it is pending again. A fallback handle
 * that names no session id is counted as another session: sent twice rather
 * than never.
 */
export function operatorPromptOnEnsure(params: {
  previous: SessionAcpMeta;
  failedResumeSessionId: string | undefined;
  ensured: Pick<AcpRuntimeHandle, "backendSessionId" | "agentSessionId">;
  packages: readonly OperatorExtension[];
}): OperatorPromptPendingField {
  const failed = params.failedResumeSessionId;
  const replaced =
    failed !== undefined &&
    params.ensured.backendSessionId?.trim() !== failed &&
    params.ensured.agentSessionId?.trim() !== failed;
  return operatorPromptPendingField(
    params.previous.operatorPromptPending === true || (replaced && hasHostRules(params.packages)),
  );
}

/**
 * The pending value once a turn has ended, or undefined to leave it as it is.
 * A turn that carried the text clears it once it reached the harness: the
 * runtime streamed any event for a turn that completed, or output for one that
 * failed. A turn the runtime never started (aborted before its prompt was
 * spawned) or one that failed before any output keeps it, so the text is sent
 * twice rather than never. A oneshot session's harness session is closed after
 * every turn and its next turn starts a fresh one, so it is pending again.
 */
export function operatorPromptPendingAfterTurn(params: {
  mode: SessionAcpMeta["mode"];
  carried: boolean;
  delivered: boolean;
  packages: readonly OperatorExtension[];
}): boolean | undefined {
  if (params.mode === "oneshot" && hasHostRules(params.packages)) {
    return true;
  }
  if (params.carried && params.delivered) {
    return false;
  }
  return undefined;
}
