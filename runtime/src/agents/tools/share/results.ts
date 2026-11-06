/**
 * The `share` tool's three answers (private-repo/1p/plans/shared-documents/ D7, D28): a
 * widening act waits for the operator's card, a narrowing act is done, and a
 * refusal is a coded envelope whose sentence names the next step. The codes
 * are registered in `tool-refusal.ts`; a service refusal rides as
 * `share_refused` with the service's own code beside it.
 */

import type { TeamChatMessageDescriptor } from "../../../sessions/team-chat.js";
import type { ShareRefusal } from "../../../sharing/types.js";
import { jsonToolResult, toolRefusalResult } from "../registry/tool-result.js";

export const SHARE_TOOL_REFUSAL_CODES = [
  "share_unsupported_channel",
  "share_no_agent",
  "share_not_found",
  "share_member_unknown",
  "share_document_unknown",
  "share_invalid_link",
  "share_hop_limit",
  "share_ask_refused",
  "share_refused",
] as const;
export type ShareToolRefusalCode = (typeof SHARE_TOOL_REFUSAL_CODES)[number];

export function shareRefused(code: ShareToolRefusalCode, message: string) {
  return toolRefusalResult(code, message);
}

/** A service refusal, with its own code kept for the reader. */
export function shareServiceRefused(refusal: Pick<ShareRefusal, "code" | "message">) {
  return toolRefusalResult(
    "share_refused",
    `${refusal.message} (${refusal.code})`,
    JSON.stringify({ status: "error", error: "share_refused", code: refusal.code, message: refusal.message }, null, 2),
  );
}

export function shareWaiting(params: { requestId: string; question: string; alreadyAsked: boolean; message: string }) {
  return jsonToolResult({
    status: "waiting_for_operator",
    requestId: params.requestId,
    question: params.question,
    ...(params.alreadyAsked ? { alreadyAsked: true } : {}),
    note: params.message,
  });
}

export function shareDone(fields: Record<string, unknown>) {
  return jsonToolResult({ status: "done", ...fields });
}

/**
 * A done act that also draws teammate cards in this chat: the descriptors ride
 * the result's details, where the session guard writes them and takes them off
 * before the model reads the result (`words-card.ts`).
 */
export function shareDoneWithCards(fields: Record<string, unknown>, teamChatMessages: TeamChatMessageDescriptor[]) {
  if (teamChatMessages.length === 0) {
    return shareDone(fields);
  }
  const payload = { status: "done" as const, ...fields };
  return { ...jsonToolResult(payload), details: { ...payload, teamChatMessages } };
}
