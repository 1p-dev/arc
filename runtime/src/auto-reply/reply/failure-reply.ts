import { isFailoverError } from "../../agents/failover-error.js";
import { formatTerminalModelFailureForUser, isModelFallbackFailureError } from "../../agents/model-fallback-failure.js";
import {
  BILLING_ERROR_USER_MESSAGE,
  isBillingErrorMessage,
  isCompactionFailureError,
  isLikelyContextOverflowError,
} from "../../agents/pi-embedded-helpers.js";
import { REMOVED_ACCOUNT_ERROR_CODE } from "../../agents/routing/removed-account-refusal.js";
import { CONTACT_FAILURE_TEXT } from "../../canon/contact-failure.js";
import { CONTEXT_RECOVERY_PRESERVED_NOTICE } from "../../canon/displacement.js";
import { persistChatRequestFailureInSessionLane } from "../../gateway/chat-request-failure.js";
import { generateSecureUuid } from "../../infra/secure-random.js";
import { defaultRuntime } from "../../runtime.js";
import { type InboundTurnUseParams, inboundReaderIsContact } from "./inbound-turn-use.js";

export { CONTACT_FAILURE_TEXT };

/**
 * What a chat reads when its run failed before any reply. `message` is the error's own words, cleaned for people.
 * `contact`: the turn is an outside contact's, or nobody can say whose. The owner
 * reads the full reason on the chat's card (`recordContactFailure`). A contact who may run `/compact` there
 * (`mayCommand`) still reads that a chat too long for its model needs it: it is the one failure they can repair.
 */
export function failureReplyText(error: unknown, message: string, contact: boolean, mayCommand?: boolean): string {
  const billing = isBillingErrorMessage(message);
  const tooLong = !billing && (isLikelyContextOverflowError(message) || isCompactionFailureError(message));
  if (tooLong && (!contact || mayCommand)) {
    return CONTEXT_RECOVERY_PRESERVED_NOTICE;
  }
  if (contact) {
    return CONTACT_FAILURE_TEXT;
  }
  if (isModelFallbackFailureError(error)) {
    return formatTerminalModelFailureForUser(error);
  }
  // Already says what to edit, in the words a message stopped on arrival gets.
  if (isFailoverError(error) && error.code === REMOVED_ACCOUNT_ERROR_CODE) {
    return message;
  }
  return billing
    ? BILLING_ERROR_USER_MESSAGE
    : `⚠️ Agent failed before reply: ${message.replace(/\.\s*$/, "")}.\nLogs: 1p logs --follow`;
}

/**
 * Why a contact's message failed, on a card in the chat for its owner. A channel's run shows nothing in the web app by
 * itself, and neither the contact nor the agent answering them may read the reason. In the chat's own lane, so before
 * its next turn.
 */
export function recordContactFailure(params: {
  sessionKey: string | undefined;
  runId: string;
  error: unknown;
  message: string;
}): void {
  const { sessionKey, runId, error } = params;
  if (!sessionKey) {
    return;
  }
  const write = async () => {
    const kept = await persistChatRequestFailureInSessionLane({
      sessionKey,
      message: "",
      idempotencyKey: runId,
      rawError: params.message,
      failure: error,
      cardOnly: true,
    });
    if (!kept.ok) {
      throw new Error(kept.error ?? "not written");
    }
  };
  void write().catch((err: unknown) =>
    defaultRuntime.error(`The reason a contact's message failed isn't in its chat ${sessionKey}: ${String(err)}`),
  );
}

/** What the sender of a command reads when it failed: `shown` for the owner. A contact's reason goes on the owner's card. */
export function commandFailureText(
  message: InboundTurnUseParams,
  failure: { shown: string; reason: string; error?: unknown; runId?: string },
): string {
  if (!inboundReaderIsContact(message)) {
    return failure.shown;
  }
  recordContactFailure({
    sessionKey: message.sessionKey,
    runId: failure.runId ?? generateSecureUuid(),
    error: failure.error,
    message: failure.reason,
  });
  return CONTACT_FAILURE_TEXT;
}

/**
 * A run's replies as an outside contact reads them. Its error texts are left out; a run with no answer (one that ended
 * in an error reply, not a throw) says `text` once in their place.
 */
export function withContactReplies<
  T extends { payloads?: Array<{ text?: string; isError?: boolean; isReasoning?: boolean }> },
>(run: T, answered: boolean, text: string = CONTACT_FAILURE_TEXT): T {
  const said = run.payloads?.find((payload) => payload.isError);
  if (!run.payloads || !said) {
    return run;
  }
  const hasAnswer = answered && run.payloads.some((payload) => !payload.isError && !payload.isReasoning);
  return {
    ...run,
    payloads: run.payloads.flatMap((payload) => {
      if (!payload.isError) {
        return [payload];
      }
      return payload === said && !hasAnswer ? [{ ...payload, text }] : [];
    }),
  };
}
