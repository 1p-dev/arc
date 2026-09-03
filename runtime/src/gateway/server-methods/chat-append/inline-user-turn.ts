/**
 * The `inline_user_turn_rejected` envelope `chat.appendMessage` puts on the
 * wire, and the reader for the same rejection raised by the durable queue.
 *
 * The limit itself is NOT here. `gateway/inline-user-turn-limit.ts` has owned
 * the 30 KiB cap, the manifest-aware text extraction and the refusal sentence
 * since 2026-08-03, and `plugin/src/rpc/chat.ts` carried byte-identical copies
 * of all of them plus both constants -- two copies of one cap on one request
 * path, which the split of chat-append made visible. The copies are gone; this
 * module now owns only what is genuinely local to the RPC: the payload envelope
 * and the reader for the error the durable queue throws.
 *
 * The whole envelope is a contract:
 * `useChatSync:readInlineUserTurnRejection` reads `error`,
 * `details.inlineUserTurnRejected`, `details.code`, `details.attemptedBytes`
 * and `details.limitBytes`, and accepts them from either the frame error or the
 * payload.
 */

import {
  buildInlineUserTurnRejectionDetails,
  formatInlineUserTurnRejection,
  INLINE_USER_TURN_REJECTED_CODE,
  type InlineUserTurnRejection,
} from "../../inline-user-turn-limit.js";

export {
  extractInlineUserTextForLimit,
  formatInlineUserTurnRejection,
  getInlineUserTurnRejection,
  INLINE_USER_TURN_LIMIT_BYTES,
  INLINE_USER_TURN_REJECTED_CODE,
  type InlineUserTurnRejection,
} from "../../inline-user-turn-limit.js";

export function respondInlineUserTurnRejection(
  respond: (ok: boolean, payload: Record<string, unknown>) => void,
  rejection: InlineUserTurnRejection,
): void {
  respond(false, {
    error: INLINE_USER_TURN_REJECTED_CODE,
    message: formatInlineUserTurnRejection(rejection),
    details: buildInlineUserTurnRejectionDetails(rejection),
  });
}

export function readInlineUserTurnRejection(
  error: unknown,
): { message: string; attemptedBytes: number; limitBytes: number } | undefined {
  if (!error || typeof error !== "object" || Array.isArray(error)) {
    return undefined;
  }
  const record = error as Record<string, unknown>;
  if (record.code !== INLINE_USER_TURN_REJECTED_CODE) {
    return undefined;
  }
  const details = record.details;
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    return undefined;
  }
  const attemptedBytes = (details as Record<string, unknown>).attemptedBytes;
  const limitBytes = (details as Record<string, unknown>).limitBytes;
  if (
    typeof attemptedBytes !== "number" ||
    !Number.isSafeInteger(attemptedBytes) ||
    attemptedBytes < 0 ||
    typeof limitBytes !== "number" ||
    !Number.isSafeInteger(limitBytes) ||
    limitBytes < 0
  ) {
    return undefined;
  }
  return {
    message:
      typeof record.message === "string" && record.message.trim() ? record.message : "Inline user text is too large.",
    attemptedBytes,
    limitBytes,
  };
}
