/**
 * The detached sender (planning/shared-documents/LOG.md, the ruling of
 * 2026-10-26 22:50, rule three): no tool call or RPC awaits a push to another
 * instance. Ending, expiring, removing, a member's leave, a settings change and
 * the answer to a join request write their local state, record what they owe
 * (a member's `next_push_at`, a refusal's attempts, a leave's `leave_next_at`),
 * start this sender and return. The sender makes the calls, each bounded by the
 * pairing call's ten seconds (`client.ts`), and the sweep runs the same
 * delivery for whatever is still owed, so a restart loses nothing a row holds.
 *
 * One run per share at a time in this process: a start and the sweep for the
 * same share queue behind each other, so a newcomer's first ack is seen once
 * and its approval finishes once (its documents are offered once).
 *
 * The three per-owe senders live here, rather than beside the acts that owe
 * them, so the acts can start this sender without an import cycle; `answer.ts`
 * and `membership.ts` still export them under the names LOG.md fixed.
 */

import { createSubsystemLogger } from "../logging/subsystem.js";
import { postShareVerbToAddress } from "./client.js";
import { nextPushAt } from "./decide.js";
import { fetchShareMemberFace } from "./faces.js";
import { shareFilesHooks } from "./files-hooks.js";
import { appendShareNotice } from "./notices.js";
import { giveUpRosterPush, pushRosterTo, pushRosterToMembers } from "./roster-push.js";
import {
  findApprovedShareRequestForParticipant,
  listOwedShareRefusals,
  recordShareRefusalAttempt,
} from "./store-requests.js";
import {
  getShareRosterMember,
  listOwedRosterPushes,
  listShareRoster,
  markRosterPushDueInTransaction,
} from "./store-roster.js";
import type { ShareRecord, ShareRequestRecord, ShareRosterMember } from "./store-rows.js";
import { getShareByLocalId, runShareTransaction, updateShareInTransaction } from "./store.js";
import { SHARE_LEAVE_GIVE_UP_MS, SHARE_REFUSAL_MAX_ATTEMPTS, SHARE_WIRE_VERSION } from "./types.js";
import type { SignedShareRoster } from "./wire.js";

const log = createSubsystemLogger("sharing");

/**
 * What one run delivered. A roster push that reached its member and one that
 * missed are counted apart (the second live journey, O3: one `pushed` count
 * read a push answered 500 as a member reached).
 */
export type ShareDeliveryCounts = { reached: number; missed: number; refusals: number; leaves: number };

/** The tail of each share's queue, so runs for one share never overlap. */
const queues = new Map<string, Promise<unknown>>();
/** Every detached run and tell, so a test or a shutdown can wait for them. */
const inFlight = new Set<Promise<unknown>>();

function track(work: Promise<unknown>): void {
  inFlight.add(work);
  void work.finally(() => inFlight.delete(work));
}

function queued<T>(shareLocalId: string, work: () => Promise<T>): Promise<T> {
  const next = (queues.get(shareLocalId) ?? Promise.resolve()).catch(() => undefined).then(work);
  const tail = next.catch(() => undefined);
  queues.set(shareLocalId, tail);
  void tail.then(() => {
    if (queues.get(shareLocalId) === tail) {
      queues.delete(shareLocalId);
    }
  });
  return next;
}

/** Start delivering what one share owes, detached: the caller has written its state and returns at once. */
export function startShareDeliveries(shareLocalId: string, now: number): void {
  track(
    runShareDeliveries(shareLocalId, now, { sweep: false }).catch((error: unknown) => {
      log.warn(`evt=share-deliveries-failed share_local=${shareLocalId}: ${String(error)}`);
    }),
  );
}

/**
 * Deliver what one share owes at `now`, after any run already queued for it.
 * `sweep` adds the refusal's second and last attempt, which only the sweep makes.
 */
export async function runShareDeliveries(
  shareLocalId: string,
  now: number,
  options: { sweep: boolean },
): Promise<ShareDeliveryCounts> {
  return await queued(shareLocalId, async () => {
    const counts: ShareDeliveryCounts = { reached: 0, missed: 0, refusals: 0, leaves: 0 };
    const share = getShareByLocalId(shareLocalId);
    if (!share) {
      return counts;
    }
    if (share.role === "owner") {
      const pushes = await pushOwedRosters(share, now);
      counts.reached = pushes.reached;
      counts.missed = pushes.missed;
      counts.refusals = await deliverOwedRefusals(share, now, options.sweep);
    } else if (isLeaveOwed(share, now)) {
      await deliverOwedLeave(share, now);
      counts.leaves = 1;
    }
    return counts;
  });
}

/** Wait until every detached run and tell started so far has finished. Tests and shutdown. */
export async function settleShareDeliveries(): Promise<void> {
  while (inFlight.size > 0) {
    await Promise.allSettled(inFlight);
  }
}

/** The roster pushes this share owes at `now`, four at a time; a newcomer's first ack finishes its approval. */
async function pushOwedRosters(share: ShareRecord, now: number): Promise<{ reached: number; missed: number }> {
  const counts = { reached: 0, missed: 0 };
  if (share.state !== "active" && share.state !== "ended" && share.state !== "expired") {
    return counts;
  }
  const owed = listOwedRosterPushes(now).filter((member) => member.shareLocalId === share.localId);
  for (let index = 0; index < owed.length; index += 4) {
    const outcomes = await Promise.all(
      owed.slice(index, index + 4).map((member) => pushOwedRoster(share, member, now)),
    );
    counts.reached += outcomes.filter((outcome) => outcome === "reached").length;
    counts.missed += outcomes.filter((outcome) => outcome === "missed").length;
  }
  return counts;
}

async function pushOwedRoster(
  share: ShareRecord,
  member: ShareRosterMember,
  now: number,
): Promise<"reached" | "missed" | "given_up"> {
  // A closed share's final roster is given up seven days after it closed (review item 16).
  if (share.state !== "active" && now - (share.endedAt ?? now) >= SHARE_LEAVE_GIVE_UP_MS) {
    await giveUpRosterPush(share, member.participantId);
    return "given_up";
  }
  const firstAck = member.ackedRosterNumber === 0;
  // A newcomer still `asked` takes its first roster only with its welcome, on a retry as on the first try.
  const welcome = firstAck ? findApprovedShareRequestForParticipant(share.localId, member.participantId) : null;
  const acked = await pushRosterTo(share, member, {
    now,
    ...(welcome ? { welcome: { requestId: welcome.requestId } } : {}),
  });
  if (acked && firstAck && share.state === "active") {
    await onNewMemberAcked(share, member.participantId, now);
  }
  return acked ? "reached" : "missed";
}

/**
 * The newcomer acked its first roster (finding 20): only now do the others
 * hear of it (owed first, so a restart still tells them), its face is fetched
 * from its roster address (finding 14), files-and-wake offers it the
 * documents, and the owner's chat reads that it joined (O1).
 *
 * "The others" are the members that hold a roster already. Another newcomer
 * still owed its first roster is left to the owed sender, which carries its
 * welcome and finishes its approval when it acks; this push carries none, so
 * an `asked` member refused it `not_on_roster` and waited out the backoff
 * (the share-mesh e2e, two approvals in a row, after the second live
 * journey's F3 fix). A run is queued behind this one for them.
 */
export async function onNewMemberAcked(share: ShareRecord, participantId: string, now: number): Promise<void> {
  await runShareTransaction((database) => markRosterPushDueInTransaction(database, share.localId, null, now));
  const newcomers = listShareRoster(share.localId)
    .filter((member) => !member.isSelf && member.ackedRosterNumber === 0 && member.participantId !== participantId)
    .map((member) => member.participantId);
  await pushRosterToMembers(share.localId, { now, except: new Set([participantId, ...newcomers]) });
  if (newcomers.length > 0) {
    startShareDeliveries(share.localId, now);
  }
  const member = getShareRosterMember(share.localId, participantId);
  if (member) {
    void fetchShareMemberFace(share, member);
    await appendShareNotice({
      sessionKey: share.localSessionKey,
      event: "member-joined",
      shareId: share.shareId,
      shareName: share.name,
      by: "operator",
      member,
      idempotencyKey: `share-notice:${share.shareId}:member-joined:${participantId}`,
      now,
    });
  }
  await shareFilesHooks().onShareMemberApproved({ shareLocalId: share.localId, participantId });
}

/** The refusals this share owes: the first attempt whenever it is due, the second and last only from the sweep. */
async function deliverOwedRefusals(share: ShareRecord, now: number, sweep: boolean): Promise<number> {
  let delivered = 0;
  for (const request of listOwedShareRefusals(SHARE_REFUSAL_MAX_ATTEMPTS)) {
    if (request.shareLocalId !== share.localId || (request.refusalAttempts > 0 && !sweep)) {
      continue;
    }
    await deliverShareRefusal(share, request, now, request.refusalAttempts > 0);
    delivered += 1;
  }
  return delivered;
}

/** Send one refusal to the asker's address; settled on success or on the last attempt (finding 21). */
export async function deliverShareRefusal(
  share: ShareRecord,
  request: ShareRequestRecord,
  now: number,
  lastAttempt: boolean,
): Promise<void> {
  const result = await postShareVerbToAddress({
    address: request.askerAddress,
    shareId: share.shareId,
    verb: "roster",
    body: { v: SHARE_WIRE_VERSION, kind: "refused", requestId: request.requestId },
    // The asker chose this address and the person refused it: no one vouched for it (LOG.md 23:55, correction 3).
    personApproved: false,
  });
  await recordShareRefusalAttempt(request.requestId, { settled: result.ok || lastAttempt, now });
  if (!result.ok && lastAttempt) {
    log.info(`evt=share-refusal-given-up share=${share.shareId}`);
  }
}

function isLeaveOwed(share: ShareRecord, now: number): boolean {
  return (
    share.role === "member" &&
    share.state === "left" &&
    share.leaveSettledAt === null &&
    share.leaveNextAt !== null &&
    share.leaveNextAt <= now
  );
}

/** Try the owed leave once more; settled on an answer or after seven days. */
export async function deliverOwedLeave(share: ShareRecord, now: number): Promise<void> {
  const result = await postShareVerbToAddress({
    address: share.ownerAddress,
    shareId: share.shareId,
    verb: "leave",
    body: { v: SHARE_WIRE_VERSION, at: now },
  });
  const settled =
    result.ok || result.reason === "not_on_roster" || now - (share.endedAt ?? now) >= SHARE_LEAVE_GIVE_UP_MS;
  await runShareTransaction((database) =>
    updateShareInTransaction(
      database,
      share.localId,
      settled
        ? { leaveSettledAt: now, leaveNextAt: null, leaveAttempts: share.leaveAttempts + 1 }
        : { leaveAttempts: share.leaveAttempts + 1, leaveNextAt: nextPushAt(share.leaveAttempts, now) },
      now,
    ),
  );
  if (!result.ok && settled) {
    log.info(`evt=share-leave-given-up share=${share.shareId}`);
  }
}

/** A removed member is off the roster, so it is told at the address it had, once, detached. */
export function tellRemovedShareMember(params: { address: string; shareId: string; signed: SignedShareRoster }): void {
  track(
    postShareVerbToAddress({
      address: params.address,
      shareId: params.shareId,
      verb: "roster",
      body: { v: SHARE_WIRE_VERSION, kind: "roster", roster: params.signed },
    }).then((result) => {
      if (!result.ok) {
        log.info(`evt=share-removed-tell-missed share=${params.shareId} reason=${result.reason}`);
      }
    }),
  );
}
