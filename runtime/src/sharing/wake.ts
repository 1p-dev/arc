/**
 * The wake card, Always and the chat's budget (private-repo/1p/plans/shared-documents/ D9,
 * D27, Q2, Q11, Q16; lanes/files-and-wake.md L1, L11; findings 6, 9, 11, 25).
 *
 * Nothing a member sends starts a turn unless the operator chose so: an
 * arrival lands silently and stands on the card, the bell rings once per card,
 * and only a sender this chat always wakes for, in that share, may start a
 * turn, within one a minute and the daily limit. A trashed chat starts nothing.
 * Wake now is the operator's press and starts a turn only in an idle chat.
 *
 * Turning Always on and raising the daily limit widen: a person's connection
 * or an approved card. Turning Always off and lowering the limit narrow, and
 * the chat's own agent may do both, with a `share-notice` saying so.
 */

import { requireNarrowing, requirePerson, requireWidening } from "./authority.js";
import { bellQuoted } from "./bell-text.js";
import { shareChatAppPath } from "./bell.js";
import { SHARE_DAILY_WAKE_LIMIT_RULE, isShareDailyWakeLimit } from "./budget.js";
import type { ShareArrivalVerdict, ShareFilesRpcAnswer } from "./files-hooks.js";
import {
  readShareChatBudget,
  reserveShareRemoteTurn,
  setShareWakeDue,
  writeShareChatBudgetLimit,
} from "./files/budget-store.js";
import { shareFilesDeps } from "./files/deps.js";
import {
  SHARE_WAKE_ANYONE,
  clearShareAlwaysForChat,
  clearShareAlwaysRow,
  readShareAlways,
  recordShareArrival,
  setShareAlwaysRow,
  shareWakeBellKey,
} from "./files/wake-cards.js";
import { deliverShareRemoteWake, deliverShareSystemWake } from "./files/wake-delivery.js";
import { liveSharesOfChat } from "./files/wake-state.js";
import { armShareWakeTimer } from "./files/wake-timer.js";
import { shareMemberAuthorName } from "./labels.js";
import { appendShareNotice } from "./notices.js";
import { findShareRosterMemberByKey, getShareRosterMember } from "./store-roster.js";
import { getShareByLocalId } from "./store.js";
import type { ShareAuthority, ShareRefusal } from "./types.js";

function refuse(code: ShareRefusal["code"], message: string): ShareRefusal {
  return { ok: false, code, message };
}

/** A connection that is not a person's asked to widen (finding 6): the RPC's own answer. */
const HUMAN_REQUIRED: ShareRefusal = {
  ok: false,
  code: "human_confirmation_required",
  message: "Only a person, on their own page, can do that.",
};

/**
 * A member's words or a send arrived in a share chat. Steered into a running
 * turn, it is taken up already; otherwise it stands on the card, and Always
 * for that sender in that share asks the budget for a turn.
 */
export async function noteShareChatArrival(params: {
  sessionKey: string;
  shareLocalId: string;
  senderParticipantId: string;
  kind: "message" | "send";
  steered: boolean;
  bytes?: number;
}): Promise<ShareArrivalVerdict> {
  const deps = shareFilesDeps();
  const now = deps.now();
  const share = getShareByLocalId(params.shareLocalId);
  const sender = share ? getShareRosterMember(share.localId, params.senderParticipantId) : null;
  if (!share || !sender || sender.isSelf) {
    return "waiting";
  }
  if (params.steered) {
    deps.emitChanged({ shareId: share.shareId, sessionKey: params.sessionKey });
    return "taken_up";
  }
  const name = shareMemberAuthorName(sender);
  const card = await recordShareArrival({
    sessionKey: params.sessionKey,
    shareLocalId: share.localId,
    senderKey: sender.keyId,
    senderLabel: name,
    kind: params.kind,
    // Only words count toward the 256 KiB a member may leave waiting (finding 8); a send's
    // announcement is counted among the 50 waiting arrivals and its file by the arrival caps.
    bytes: params.kind === "message" ? (params.bytes ?? 0) : 0,
    now,
  });
  // The bell (and so Telegram) only for an arrival that waits for the person: one Always takes
  // up starts or queues a turn within the minute, and a bell rung for it then came down a second
  // later, which the operator found "annoying" on every arrival (2026-10-27).
  const waiting = async (): Promise<"waiting"> => {
    if (card.cardAppeared) {
      await deps
        .ask({
          question: `A foreign agent, ${bellQuoted(name, "a member")}, left something for your agent in a shared chat.`,
          context: JSON.stringify({ shareId: share.shareId, sessionKey: params.sessionKey }),
          source: { kind: "agent", agentId: share.agentId, sessionKey: params.sessionKey },
          urgency: "normal",
          expectReply: false,
          action: { kind: "open_path", path: shareChatAppPath(params.sessionKey), label: "Open" },
          dedupeKey: shareWakeBellKey(params.sessionKey, sender.keyId, now),
        })
        .catch(() => undefined);
    }
    return "waiting";
  };
  deps.emitChanged({ shareId: share.shareId, sessionKey: params.sessionKey });
  if (shareFilesDeps().isChatPaused(params.sessionKey)) {
    // A trashed chat keeps no Always, so a restore never turns it back on by itself (finding 25).
    await clearShareAlwaysForChat(params.sessionKey, now);
    return await waiting();
  }
  if (!readShareAlways(params.sessionKey, share.localId, sender.keyId) || deps.isHarnessChat(params.sessionKey)) {
    return await waiting();
  }
  if (deps.isRunActive(params.sessionKey)) {
    // The running turn keeps its own boundary; one wake follows it within the minute.
    await setShareWakeDue(params.sessionKey, now + 60_000, now);
    armShareWakeTimer(now + 60_000);
    return "taken_up";
  }
  const reserved = await reserveShareRemoteTurn(params.sessionKey, now);
  if (reserved.verdict === "start") {
    const woke = await deliverShareRemoteWake({
      sessionKey: params.sessionKey,
      shareLocalId: share.localId,
      senderParticipantId: sender.participantId,
      now,
    });
    return woke ? "taken_up" : await waiting();
  }
  if (reserved.verdict === "later") {
    armShareWakeTimer(reserved.dueAt);
    return "taken_up";
  }
  if (reserved.noticeDue) {
    await deps
      .ask({
        question: "A shared chat used its daily wakes; members' arrivals wait until you look.",
        context: JSON.stringify({ sessionKey: params.sessionKey, resetsAt: reserved.resetsAt }),
        source: { kind: "agent", agentId: share.agentId, sessionKey: params.sessionKey },
        urgency: "normal",
        expectReply: false,
        action: { kind: "open_path", path: shareChatAppPath(params.sessionKey), label: "Open" },
        dedupeKey: `share-wake-spent:${params.sessionKey}:${reserved.resetsAt}`,
      })
      .catch(() => undefined);
  }
  return await waiting();
}

/** `shares.wake`: the operator's Wake now (Q2, Q11). A person's alone; idle chats only. */
export async function wakeShareChatNow(params: {
  authority: ShareAuthority;
  sessionKey: string;
}): Promise<ShareFilesRpcAnswer> {
  const allowed = requirePerson(params.authority);
  if (!allowed.ok) {
    return refuse("human_confirmation_required", "Only a person, on their own page, can wake the chat.");
  }
  if (liveSharesOfChat(params.sessionKey).length === 0) {
    return refuse("share_not_found", "This chat holds no live share.");
  }
  const deps = shareFilesDeps();
  if (deps.isHarnessChat(params.sessionKey)) {
    return refuse(
      "harness_chat_no_wake",
      "This chat runs on a coding harness, so a share starts no turn here. Files are taken in with the operator's next message.",
    );
  }
  if (deps.isRunActive(params.sessionKey)) {
    return { ok: true, delivered: false, reason: "turn_running" };
  }
  const delivered = await deliverShareSystemWake({
    sessionKey: params.sessionKey,
    reason: "wake_now",
    // The owner's own press is the owner's turn; any other person-driven connection's is not.
    origin: params.authority.kind === "operator" && params.authority.connection.owner === true ? "operator" : "api",
    idempotencyKey: `share-wake-now:${params.sessionKey}:${Math.floor(deps.now() / 1000)}`,
  });
  return delivered ? { ok: true, delivered: true } : { ok: true, delivered: false, reason: "nothing_waiting" };
}

function chatShare(sessionKey: string, shareId: string) {
  return liveSharesOfChat(sessionKey).find((share) => share.shareId === shareId) ?? null;
}

/** `shares.roster.always` and an approved `share awake`: on widens, off narrows (finding 11). */
export async function setShareChatAlways(params: {
  authority: ShareAuthority;
  sessionKey: string;
  shareId: string;
  senderKey: string;
  on: boolean;
}): Promise<ShareFilesRpcAnswer> {
  const share = chatShare(params.sessionKey, params.shareId);
  if (!share) {
    return refuse("share_not_found", "That share is not live in this chat.");
  }
  const allowed = params.on ? requireWidening(params.authority) : requireNarrowing(params.authority, share);
  if (!allowed.ok) {
    return params.authority.kind === "operator" ? HUMAN_REQUIRED : allowed;
  }
  const anyone = params.senderKey === SHARE_WAKE_ANYONE;
  const member = anyone ? null : findShareRosterMemberByKey(share.localId, params.senderKey);
  if (!anyone && (!member || member.isSelf)) {
    return refuse("member_not_found", "Always names a member of this share, or anyone in it.");
  }
  const deps = shareFilesDeps();
  const now = deps.now();
  if (params.on) {
    await setShareAlwaysRow({
      sessionKey: params.sessionKey,
      shareLocalId: share.localId,
      senderKey: params.senderKey,
      by: params.authority.kind === "decision" ? "decision" : "operator",
      now,
    });
  } else {
    await clearShareAlwaysRow({
      sessionKey: params.sessionKey,
      shareLocalId: share.localId,
      senderKey: params.senderKey,
      now,
    });
  }
  await appendShareNotice({
    sessionKey: params.sessionKey,
    event: params.on ? "always-on" : "always-off",
    shareId: share.shareId,
    shareName: share.name,
    by: params.authority.kind === "agent" ? "agent" : "operator",
    ...(member ? { member } : {}),
    ...(anyone ? { detail: "anyone in this share" } : {}),
    idempotencyKey: `share-always:${share.localId}:${params.sessionKey}:${params.senderKey}:${params.on ? "on" : "off"}:${now}`,
    now,
  });
  deps.emitChanged({ shareId: share.shareId, sessionKey: params.sessionKey });
  return { ok: true, always: params.on };
}

/** The chat arm of `shares.update` and an approved wake-limit card (Q16): raising widens, lowering narrows. */
export async function setShareChatBudgetLimit(params: {
  authority: ShareAuthority;
  sessionKey: string;
  dailyWakeLimit: number | null;
}): Promise<ShareFilesRpcAnswer> {
  // Every caller's rule, before anything is classified or written (code review
  // AG-1, AG-3): a string compares false against the current limit and read as
  // narrowing, NaN binds as NULL (no limit) and a fraction as REAL, each a
  // widening with no person and no card, and the value lands in the notice.
  if (!isShareDailyWakeLimit(params.dailyWakeLimit)) {
    return refuse("invalid_settings", SHARE_DAILY_WAKE_LIMIT_RULE);
  }
  const shares = liveSharesOfChat(params.sessionKey);
  const first = shares[0];
  if (!first) {
    return refuse("share_not_found", "This chat holds no live share.");
  }
  const current = readShareChatBudget(params.sessionKey).dayLimit;
  const raising =
    params.dailyWakeLimit === null ? current !== null : current !== null && params.dailyWakeLimit > current;
  if (raising && params.authority.kind === "operator" && params.authority.connection.owner === false) {
    return HUMAN_REQUIRED;
  }
  const allowed = raising ? requireWidening(params.authority) : requireNarrowing(params.authority, first);
  if (!allowed.ok) {
    return params.authority.kind === "operator" ? HUMAN_REQUIRED : allowed;
  }
  const deps = shareFilesDeps();
  const now = deps.now();
  await writeShareChatBudgetLimit(params.sessionKey, params.dailyWakeLimit, now);
  await appendShareNotice({
    sessionKey: params.sessionKey,
    event: "wake-limit",
    shareId: first.shareId,
    shareName: first.name,
    by: params.authority.kind === "agent" ? "agent" : "operator",
    detail:
      params.dailyWakeLimit === null
        ? "members may start any number of turns a day here"
        : `members may start up to ${params.dailyWakeLimit} turns a day here`,
    idempotencyKey: `share-wake-limit:${params.sessionKey}:${now}`,
    now,
  });
  deps.emitChanged({ sessionKey: params.sessionKey });
  return { ok: true, dailyWakeLimit: params.dailyWakeLimit };
}

/**
 * The join wake: one turn when the first join send settles (U8). It is the operator's turn, for the operator's own join
 * (`operator-join.ts`), whatever the chat's last turn was. False when it could not start.
 */
export async function fireShareJoinWake(
  sessionKey: string,
  shareLocalId: string,
  operatorJoinId: string,
): Promise<boolean> {
  return await deliverShareSystemWake({
    sessionKey,
    reason: "joined",
    origin: "operator",
    idempotencyKey: `share-wake-joined:${shareLocalId}:${operatorJoinId}`,
  });
}
