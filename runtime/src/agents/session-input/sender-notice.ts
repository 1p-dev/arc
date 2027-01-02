/**
 * The word a teammate's sender gets when its message was finally dropped (T-1206).
 *
 * A teammate message the target could not take (every model failing, past the outage retries in `outage-retry.ts`,
 * or any other failure past its attempts) was dropped with a notice in the TARGET's chat only. The sender had been
 * told "accepted" and carried on, so a worker's result or a lead's instruction was lost unless
 * someone noticed. The sender now gets a `team-chat-undelivered` input in its own chat: which
 * message, to whom, why, and that it
 * may send it again. It starts a turn with the sender's ordinary tools, so it can.
 *
 * It carries no team-chat record of its own, so its own failure can never send another notice: nothing loops. Its
 * idempotency key is the dropped delivery's, so a retried drop says it once.
 */

import type { AgentRunWorkKind } from "../../infra/agent-run-work.js";
import { RUN_RESULT_SYSTEM_ENTRY_TYPE } from "../../run-notice/notice.js";
import { failureTextForChat } from "../run-failure-for-chat.js";
import type { DeliverSessionInputParams, QueuedSessionInput } from "./types.js";

export const SENDER_NOTICE_ENTRY_TYPE = "team-chat-undelivered" as const;
const MAX_ERROR_CHARS = 300;

/** The item's last error, as the chat that is told of it may read it. */
function whyFor(readerSessionKey: string, item: QueuedSessionInput): string {
  const error = failureTextForChat(item.lastError ?? "", readerSessionKey);
  return error.replaceAll(/\s+/g, " ").trim().slice(0, MAX_ERROR_CHARS);
}

/** Who sent the item, when a teammate in another session did, and how the notice names the message. */
function teammateSenderOf(item: QueuedSessionInput) {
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
  return { record, sender, which };
}

function stoppedPartwayPhrase(work: AgentRunWorkKind): string {
  switch (work) {
    case "tool":
      return "after running a tool";
    case "answer":
      return "after part of an answer was written";
    case "unobservable":
      return "after starting";
  }
}

/** The session to tell and the input to deliver to it, or null when the dropped item has no teammate sender. */
export function senderNoticeFor(
  item: QueuedSessionInput,
  attempts: number,
  opts?: { stoppedPartway?: AgentRunWorkKind },
): DeliverSessionInputParams | null {
  const from = teammateSenderOf(item);
  if (!from) {
    return null;
  }
  const { record, sender, which } = from;
  const stoppedPartway = opts?.stoppedPartway;
  // A trusted contact's chat is told that the message was not delivered, and nothing of the chat it was for.
  if (record.fromContact) {
    return {
      sessionKey: sender,
      idempotencyKey: `${item.deliveryId}:sender-undelivered`,
      input: {
        kind: "system",
        type: SENDER_NOTICE_ENTRY_TYPE,
        severity: "warn",
        text: stoppedPartway
          ? "The reply to the operator stopped partway and will not be repeated automatically. Check before sending it again."
          : "The message to the operator was not delivered. It can be sent again when the person asks.",
        data: {
          source: "session-input",
          ...(record.replyId ? { replyId: record.replyId } : {}),
          ...(stoppedPartway ? { stoppedPartway } : {}),
        },
      },
    };
  }
  const why = whyFor(sender, item);
  return {
    sessionKey: sender,
    idempotencyKey: `${item.deliveryId}:sender-undelivered`,
    input: {
      kind: "system",
      type: SENDER_NOTICE_ENTRY_TYPE,
      severity: "warn",
      text: stoppedPartway
        ? `Your message ${which} to ${record.toAgentId} (session ${item.sessionKey}) started a turn, but it stopped partway ` +
          `${stoppedPartwayPhrase(stoppedPartway)}${why ? ` (error: ${why})` : ""}. ` +
          "Arc will not run it again by itself because part of the work may already be done. " +
          "Check that chat before sending a follow-up."
        : `Your message ${which} to ${record.toAgentId} (session ${item.sessionKey}) was not delivered: ` +
          `its turn failed ${attempts} time${attempts === 1 ? "" : "s"} and the message was dropped` +
          `${why ? ` (last error: ${why})` : ""}. Send it again if it is still needed.`,
      data: {
        source: "session-input",
        deliveryId: item.deliveryId,
        toSessionKey: item.sessionKey,
        toAgentId: record.toAgentId,
        ...(record.replyId ? { replyId: record.replyId } : {}),
        ...(stoppedPartway ? { stoppedPartway } : {}),
        attempts,
      },
    },
  };
}

/**
 * How an overloaded provider ended a teammate's turn: the turn waited the overload out once and its second try failed
 * too (`after-wait`), or it failed with no wait, after it had written words or called a tool (`partway`) or before it
 * had done anything (`at-once`).
 */
export type OverloadedTurnEnd = "after-wait" | "partway" | "at-once";

const OVERLOADED_TURN_WORDS: Record<OverloadedTurnEnd, { what: string; workMayBeDone: boolean }> = {
  "after-wait": {
    // Not "no answer": the second try may have sent one with a tool before the overload ended it.
    what:
      "arrived, but its turn did not finish: the AI provider was overloaded, and a second try after a short wait " +
      "failed too.",
    workMayBeDone: true,
  },
  partway: {
    what: "arrived, but its turn stopped partway: the AI provider was overloaded.",
    workMayBeDone: true,
  },
  "at-once": { what: "arrived but got no answer: the AI provider was overloaded.", workMayBeDone: false },
};

/**
 * The word a teammate's sender gets when its message was read but an overloaded provider ended the turn
 * (`pi-embedded-runner/run/router-rest-wait.ts`). The message is in the target's transcript, so nothing sends it again:
 * the sender decides. It carries no team-chat record, as above, so its own turn never sends another of these notices,
 * also when that turn waits the same overload out and fails.
 *
 * `idempotencyKey` is the ended run's own (`sessionEndIdempotencyKey`): when the sender leads the target, the runtime
 * also tells it that the run died, and whichever is queued first is the one it gets. So the turn this starts is news of
 * the target too (`childSessionKey`, `resolveRunStarter`): when it ends well, the sender's own lead is not told, unless
 * that lead is the target. When it dies, the lead gets the usual line (`session-end-notice.ts`).
 */
export function unansweredNoticeFor(
  item: QueuedSessionInput,
  idempotencyKey: string,
  end: OverloadedTurnEnd,
): DeliverSessionInputParams | null {
  const from = teammateSenderOf(item);
  if (!from) {
    return null;
  }
  const { record, sender, which } = from;
  // A trusted contact's message stays in the operator's chat for the operator to read. The contact's own chat is
  // told nothing of the turn there.
  if (record.fromContact) {
    return null;
  }
  const { what, workMayBeDone } = OVERLOADED_TURN_WORDS[end];
  return {
    sessionKey: sender,
    idempotencyKey,
    input: {
      kind: "system",
      type: SENDER_NOTICE_ENTRY_TYPE,
      severity: "warn",
      text:
        `Your message ${which} to ${record.toAgentId} (session ${item.sessionKey}) ${what} ` +
        "Arc will not try again by itself. The message is still in that chat" +
        `${workMayBeDone ? ", and part of the work may already be done" : ""}. ` +
        "If you still need an answer, wait a few minutes, then send a short follow-up there instead of the whole " +
        "message again.",
      data: {
        source: "session-input",
        reason: `overloaded-${end}`,
        // Its turn may wait the overload out (`waitsOutRouterRest`), so the overload it tells of does not lose it too.
        unanswered: true,
        deliveryId: item.deliveryId,
        toSessionKey: item.sessionKey,
        childSessionKey: item.sessionKey,
        toAgentId: record.toAgentId,
        ...(record.replyId ? { replyId: record.replyId } : {}),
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
  stoppedPartway?: AgentRunWorkKind;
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
  const why = whyFor(lead, item);
  return {
    sessionKey: lead,
    idempotencyKey: `${item.deliveryId}:run-notice-lead-failed`,
    steerMode: "interrupt",
    input: {
      kind: "system",
      type: SENDER_NOTICE_ENTRY_TYPE,
      ...(origin ? { origin } : {}),
      ...(input.ownerAuthorityWithheld ? { ownerAuthorityWithheld: true as const } : {}),
      ...(input.scheduledJobs?.length ? { scheduledJobs: [...input.scheduledJobs] } : {}),
      ...(input.scheduledJobMakers ? { scheduledJobMakers: input.scheduledJobMakers } : {}),
      severity: "warn",
      text: params.stoppedPartway
        ? `A run notice for ${who} (session ${item.sessionKey}) started a turn` +
          `${facts.length ? ` (${facts.join(", ")})` : ""}, but it stopped partway ${stoppedPartwayPhrase(params.stoppedPartway)}` +
          `${why ? ` (error: ${why})` : ""}. Arc will not run it again by itself.` +
          `${logPath ? ` Run log: ${logPath}.` : ""} Check the session before waking or replacing it.`
        : `A run notice for ${who} (session ${item.sessionKey}) could not be delivered` +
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
        ...(params.stoppedPartway ? { stoppedPartway: params.stoppedPartway } : {}),
        ...(input.ownerAuthorityWithheld ? { ownerAuthorityWithheld: true } : {}),
        attempts,
      },
    },
  };
}
