/**
 * The entries core writes into a share chat: the `share-notice` strip a person
 * reads and the `share-request` card (D5, D6, U3).
 *
 * Passive, never a turn: a notice is steered into the chat's running turn when
 * there is one and recorded when it is idle (`deliverPassiveSystemEntry`, as the
 * panels notices are); a request card never joins an owner turn. Never the session-lane append: the share tool writes these
 * from inside that chat's own turn, and a lane append there waits on the turn
 * that is waiting on the tool, which is how `share end` hung on mai
 * (private-repo/1p/plans/shared-documents/details/build-log.md, the ruling of 2026-10-26 22:50).
 *
 * The text is composed from local facts; every peer string, filename and path
 * in it is JSON-quoted and every member is named by the foreign-agent marker
 * (findings 5 and 26), so nothing a member chose reads as an instruction.
 */

import {
  deliverPassiveSystemEntry,
  type PassiveEntryDeps,
  type PassiveEntryOutcome,
  type PassiveEntryStamp,
  refuseSteer,
} from "../agents/session-input/passive-entry.js";
import type { AppendSystemEntryParams } from "../gateway/system-entry.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { shareFilesHooks } from "./files-hooks.js";
import { keepShareLine } from "./kept-messages.js";
import { shareMemberModelMarker, type ShareMemberNaming } from "./labels.js";
import { SHARE_MEMBER_INPUT } from "./member-input.js";
import type { ShareNoticeBy, ShareNoticeEntryData, ShareNoticeEvent, ShareRequestEntryData } from "./types.js";

const log = createSubsystemLogger("sharing");

let passiveDeps: PassiveEntryDeps = {};

/** For tests: the steer, the append and the session lookup the delivery uses. Null restores the real ones. */
export function setShareNoticeDepsForTests(deps: PassiveEntryDeps | null): void {
  passiveDeps = deps ?? {};
}

/** One entry into a chat, steered or recorded; a failure is logged and never fails the act it reports. */
async function deliverShareEntry(
  params: AppendSystemEntryParams & { idempotencyKey: string },
  stamp: PassiveEntryStamp,
  failure: string,
  causedBy?: string,
): Promise<PassiveEntryOutcome> {
  try {
    const joins =
      causedBy === undefined ||
      (await shareFilesHooks().reserveShareInjection({ sessionKey: params.sessionKey, senderKey: causedBy }));
    return await deliverPassiveSystemEntry(params, joins ? passiveDeps : { ...passiveDeps, steer: refuseSteer }, stamp);
  } catch (error) {
    log.warn(`${failure}: ${String(error)}`);
    return "skipped";
  }
}

const NOTICE_SENTENCES: Record<ShareNoticeEvent, string> = {
  "share-created": "This chat shared files",
  asked: "Asked to join a share; waiting for the owner",
  joined: "Joined a share",
  refused: "The owner said no to joining a share",
  "member-joined": "A member joined the share",
  "member-approved": "A request to join the share was approved",
  "member-left": "A member left the share",
  "member-removed": "A member was removed from the share",
  removed: "This instance was removed from the share",
  left: "Left the share",
  "link-rotated": "The share's link was rotated; the old link no longer works",
  "requests-expired": "Pending join requests expired",
  "document-on": "A document is shared again",
  "document-off": "A document is no longer shared",
  "document-added": "A document was added to the share",
  "document-dropped": "A document was dropped from the share",
  "share-ended": "The share ended",
  "share-expired": "The share expired",
  "share-paused": "The share is paused while this chat is in Trash",
  "always-on": "A member's arrivals now wake this chat",
  "always-off": "A member's arrivals no longer wake this chat",
  "wake-limit": "The chat's daily limit on turns members start changed",
};

/**
 * The share a notice is about: its quoted name and its id, or its id alone
 * while the name is not known yet (a member's ask before the first roster, and
 * a leave of that ask), so no line reads `share ""` (the second live journey, O2).
 */
function shareNamed(shareName: string, shareId: string): string {
  return shareName.trim() ? `share ${JSON.stringify(shareName)} (id ${shareId})` : `share (id ${shareId})`;
}

/** The model's text for a notice: the sentence, then each fact as quoted data. */
export function composeShareNoticeText(params: {
  event: ShareNoticeEvent;
  shareId: string;
  shareName: string;
  by: ShareNoticeBy;
  member?: ShareMemberNaming;
  documents?: ReadonlyArray<{ filename: string }>;
  detail?: string;
}): string {
  const parts = [`${NOTICE_SENTENCES[params.event]}: ${shareNamed(params.shareName, params.shareId)}`];
  if (params.member) {
    parts.push(`member ${shareMemberModelMarker(params.shareId, params.member)}`);
  }
  if (params.documents?.length) {
    parts.push(`documents ${params.documents.map((doc) => JSON.stringify(doc.filename)).join(", ")}`);
  }
  if (params.detail) {
    parts.push(params.detail);
  }
  parts.push(`by ${params.by}`);
  return `${parts.join("; ")}.`;
}

/** Write one `share-notice` into a chat. Best effort: a notice never fails the act it reports. */
export async function appendShareNotice(params: {
  sessionKey: string | null;
  event: ShareNoticeEvent;
  shareId: string;
  shareName: string;
  by: ShareNoticeBy;
  member?: ShareMemberNaming;
  documents?: ReadonlyArray<{ filename: string }>;
  detail?: string;
  /** The key of the member whose instance caused this: joining a running turn counts in that member's limit. */
  causedBy?: string;
  idempotencyKey: string;
  now?: number;
}): Promise<PassiveEntryOutcome> {
  if (!params.sessionKey) {
    return "skipped";
  }
  const data: ShareNoticeEntryData = {
    source: "share-notice",
    event: params.event,
    shareId: params.shareId,
    shareName: params.shareName,
    by: params.by,
    ...(params.member
      ? {
          member: {
            participantId: params.member.participantId,
            displayName: params.member.profile.displayName,
            installation: params.member.profile.installation,
            agentName: params.member.agent.name,
          },
        }
      : {}),
    ...(params.documents?.length ? { documents: params.documents.map((doc) => ({ filename: doc.filename })) } : {}),
    ...(params.detail ? { reason: params.detail } : {}),
  };
  const entry = {
    sessionKey: params.sessionKey,
    type: "share-notice" as const,
    text: composeShareNoticeText(params),
    data,
    idempotencyKey: params.idempotencyKey,
    ...(params.now !== undefined ? { now: params.now } : {}),
  };
  // It can wait behind a running turn, in memory, so it is kept until the chat holds it.
  const onSettled = await keepShareLine(params.shareId, entry);
  return await deliverShareEntry(
    entry,
    { ...SHARE_MEMBER_INPUT, ...(onSettled ? { onSettled } : {}) },
    `evt=share-notice-failed share=${params.shareId} event=${params.event}`,
    params.causedBy,
  );
}

/** The owner's join-request card, folded by request id in the UI (D6). Card-only for the model. */
export async function appendShareRequestEntry(params: {
  sessionKey: string | null;
  data: Omit<ShareRequestEntryData, "source" | "cardOnly">;
  now?: number;
}): Promise<PassiveEntryOutcome> {
  if (!params.sessionKey) {
    return "skipped";
  }
  const data: ShareRequestEntryData = { source: "share-request", ...params.data, cardOnly: true };
  const asker = data.asker;
  const text =
    `${JSON.stringify(asker.displayName)} (${JSON.stringify(asker.installation)}) asks to join share ` +
    `${JSON.stringify(data.shareName)} with agent ${JSON.stringify(asker.agentName)} from ${JSON.stringify(asker.host)}: ` +
    `${data.event}. The operator answers on the card.`;
  return await deliverShareEntry(
    {
      sessionKey: params.sessionKey,
      type: "share-request",
      text,
      data,
      rollupKey: `share-request:${data.requestId}`,
      modelContextLimit: 1,
      idempotencyKey: `share-request:${data.requestId}:${data.event}`,
      ...(params.now !== undefined ? { now: params.now } : {}),
    },
    // Whoever asks is not a member yet: the request waits like any other outside words.
    { messageOrigin: SHARE_MEMBER_INPUT.messageOrigin },
    `evt=share-request-entry-failed request=${data.requestId}`,
  );
}
