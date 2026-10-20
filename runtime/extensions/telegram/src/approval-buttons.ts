import { EXEC_APPROVAL_ANSWER_LABELS, type ExecApprovalReplyDecision } from "player-one/plugin-sdk/infra-runtime";
import type { TelegramInlineButtons } from "./button-types.js";

const MAX_CALLBACK_DATA_BYTES = 64;

function fitsCallbackData(value: string): boolean {
  return Buffer.byteLength(value, "utf8") <= MAX_CALLBACK_DATA_BYTES;
}

/**
 * Once, Always and No on one row, as the web card offers them. Always is left
 * out where it would not be kept, so the caller passes the request's own
 * answers (`execApprovalAllowedDecisions`), and its own labels
 * (`execApprovalAnswerLabels`), so a delete's Always says what it saves. No
 * buttons at all when the id is too long for Telegram's callback data: the
 * message then carries the `/approve` line instead.
 */
export function buildTelegramExecApprovalButtons(
  approvalId: string,
  allowedDecisions: readonly ExecApprovalReplyDecision[] = ["allow-once", "allow-always", "deny"],
  labels: Readonly<Record<ExecApprovalReplyDecision, string>> = EXEC_APPROVAL_ANSWER_LABELS,
): TelegramInlineButtons | undefined {
  const allowOnce = `/approve ${approvalId} allow-once`;
  if (!allowedDecisions.includes("allow-once") || !fitsCallbackData(allowOnce)) {
    return undefined;
  }
  const row: Array<{ text: string; callback_data: string }> = [
    { text: labels["allow-once"], callback_data: allowOnce },
  ];
  const allowAlways = `/approve ${approvalId} allow-always`;
  if (allowedDecisions.includes("allow-always") && fitsCallbackData(allowAlways)) {
    row.push({ text: labels["allow-always"], callback_data: allowAlways });
  }
  const deny = `/approve ${approvalId} deny`;
  if (allowedDecisions.includes("deny") && fitsCallbackData(deny)) {
    row.push({ text: labels.deny, callback_data: deny });
  }
  return [row];
}
