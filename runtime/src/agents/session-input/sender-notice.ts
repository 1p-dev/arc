/**
 * The word a teammate's sender gets when its message was finally dropped (T-1206).
 *
 * A teammate message the target could not take (every model failing, past the outage retries in `outage-retry.ts`,
 * or any other failure past its attempts) was dropped with a notice in the TARGET's chat only. The sender had been
 * told "accepted" and carried on, so a worker's result or a lead's instruction was lost unless someone noticed (6 Dec
 * 2026). The sender now gets a `team-chat-undelivered` input in its own chat: which message, to whom, why, and that it
 * may send it again. It starts a turn with the sender's ordinary tools, so it can.
 *
 * It carries no team-chat record of its own, so its own failure can never send another notice: nothing loops. Its
 * idempotency key is the dropped delivery's, so a retried drop says it once.
 */

import { RUN_RESULT_SYSTEM_ENTRY_TYPE } from "../../run-notice/notice.js";
import type { DeliverSessionInputParams, QueuedSessionInput } from "./types.js";

export const SENDER_NOTICE_ENTRY_TYPE = "team-chat-undelivered" as const;
const MAX_ERROR_CHARS = 300;

/** The session to tell and the input to deliver to it, or null when the dropped item has no teammate sender. */
export function senderNoticeFor(item: QueuedSessionInput, attempts: number): DeliverSessionInputParams | null {
  const input = item.payload.input;
  if (input.kind !== "user") {
    return null;
  }
  const record = input.teamChat?.record;
  const sender = record?.fromSessionKey?.trim();
  if (!record || !sender || sender === item.sessionKey) {
    return null;
  }
  const which = record.headline ? `"${record.headline}"` : record.replyId ? `reply id ${record.replyId}` : "a message";
  const why = (item.lastError ?? "").replaceAll(/\s+/g, " ").trim().slice(0, MAX_ERROR_CHARS);
  return {
    sessionKey: sender,
    idempotencyKey: `${item.deliveryId}:sender-undelivered`,
    input: {
      kind: "system",
      type: SENDER_NOTICE_ENTRY_TYPE,
      severity: "warn",
      text:
        `Your message ${which} to ${record.toAgentId} (session ${item.sessionKey}) was not delivered: ` +
        `its turn failed ${attempts} time${attempts === 1 ? "" : "s"} and the message was dropped` +
        `${why ? ` (last error: ${why})` : ""}. Send it again if it is still needed.`,
      data: {
        source: "session-input",
        deliveryId: item.deliveryId,
        toSessionKey: item.sessionKey,
        toAgentId: record.toAgentId,
        ...(record.replyId ? { replyId: record.replyId } : {}),
        attempts,
      },
    },
  };
}

function readShortString(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const cleaned = value.replaceAll(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, maxChars) : undefined;
}

/**
 * The word a session's lead gets when a `run-result` notice for that session could not be delivered after all attempts
 * (T-1201). Carries `SENDER_NOTICE_ENTRY_TYPE` (not `run-result`, no `teamChat`), so its own failure can never loop.
 *
 * It carries the origin and scheduled jobs the failed notice carried. A notice that carried no origin names only fields
 * of fixed shape (status, commit, exit code) and the notice id.
 */
export function runNoticeFailureLeadNotice(params: {
  item: QueuedSessionInput;
  attempts: number;
  leadSessionKey?: string;
  sessionLabel?: string;
}): DeliverSessionInputParams | null {
  const { item, attempts } = params;
  const input = item.payload.input;
  if (input.kind !== "system" || input.type !== RUN_RESULT_SYSTEM_ENTRY_TYPE) {
    return null;
  }
  const lead = params.leadSessionKey?.trim();
  if (!lead || lead.toLowerCase() === item.sessionKey.trim().toLowerCase()) {
    return null;
  }
  const data = input.data ?? {};
  const origin = input.origin;
  const endpointId = readShortString(data.endpointId, 80);
  const status = readShortString(data.status, 32);
  const check = origin ? readShortString(data.check, 80) : undefined;
  const runner = origin ? readShortString(data.runner, 40) : undefined;
  const sha = readShortString(data.sha, 40);
  const logPath = origin ? readShortString(data.log, 300) : undefined;
  const rc = typeof data.rc === "number" && Number.isFinite(data.rc) ? data.rc : undefined;
  const facts = [
    status ? `status ${status}` : undefined,
    check,
    runner ? `on ${runner}` : undefined,
    sha ? `at ${sha}` : undefined,
    rc !== undefined ? `exit code ${rc}` : undefined,
    endpointId ? `notice ${endpointId}` : undefined,
  ].filter((part): part is string => Boolean(part));
  const who = params.sessionLabel?.trim() || item.sessionKey;
  const why = (item.lastError ?? "").replaceAll(/\s+/g, " ").trim().slice(0, MAX_ERROR_CHARS);
  return {
    sessionKey: lead,
    idempotencyKey: `${item.deliveryId}:run-notice-lead-failed`,
    steerMode: "interrupt",
    input: {
      kind: "system",
      type: SENDER_NOTICE_ENTRY_TYPE,
      ...(origin ? { origin } : {}),
      ...(input.scheduledJobs?.length ? { scheduledJobs: [...input.scheduledJobs] } : {}),
      ...(input.scheduledJobMakers ? { scheduledJobMakers: input.scheduledJobMakers } : {}),
      severity: "warn",
      text:
        `A run notice for ${who} (session ${item.sessionKey}) could not be delivered` +
        `${facts.length ? ` (${facts.join(", ")})` : ""}: its turn failed ${attempts} ` +
        `time${attempts === 1 ? "" : "s"} and the notice was dropped` +
        `${why ? ` (last error: ${why})` : ""}.` +
        `${logPath ? ` Run log: ${logPath}.` : ""} Check the run log and wake or replace the session.`,
      data: {
        source: "run-notice",
        deliveryId: item.deliveryId,
        targetSessionKey: item.sessionKey,
        ...(endpointId ? { endpointId } : {}),
        ...(status ? { status } : {}),
        attempts,
      },
    },
  };
}
