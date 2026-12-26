/**
 * A gone member's wake bell comes down with its card (live sharing check F5,
 * 2026-10-26): the bell `share-wake:<chat>:<sender>:<since>` stayed pending
 * after the member was removed and after the share ended, because only a turn
 * start took a wake bell down, and a chat whose share has closed returns before
 * it looks.
 *
 * Driven through core's real removal, end and expiry sweep with this lane's
 * real hooks installed (`installShareFiles`), over a real 1p.db; the bell
 * itself is the world's recorder.
 *
 * The Opus review of the live fixes added two: a member row the clock expires
 * (the sweep) took no bell down (R1), and a bell two shares of one chat hold,
 * whose key names no share, came down when one share let go of it (R2).
 */

import { afterEach, describe, expect, it } from "vitest";
import { loadA2aInstanceIdentity } from "../../a2a/identity.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { shareJoinedBellKey } from "../bell.js";
import { settleShareDeliveries } from "../deliveries.js";
import { keepShareMessage } from "../kept-messages.js";
import { shareMemberProvenance } from "../labels.js";
import { closeOwnedShare, removeOwnedShareMember } from "../membership.js";
import { ownerShareRow, rosterRow, shareUuid } from "../sharing.test-helpers.js";
import { listShareRoster } from "../store-roster.js";
import { getShareByLocalId, insertShare, runShareTransaction, updateShareInTransaction } from "../store.js";
import { runShareSweep } from "../sweep.js";
import { noteShareChatArrival } from "../wake.js";
import { setShareFilesConsumer, shareFilesConsumer } from "./consumer-instance.js";
import { installShareFiles, uninstallShareFiles } from "./install.js";
import {
  MEMBER_ID,
  MEMBER_KEY,
  SHARE_AGENT,
  setupShareFilesWorld,
  T0,
  type ShareFilesWorld,
} from "./share-files.test-helpers.js";
import { listShareWakeRows, shareWakeBellKey } from "./wake-cards.js";
import { stopShareWakeTimer } from "./wake-timer.js";

const OTHER_KEY = "member-key-1";

let world: ShareFilesWorld;

afterEach(async () => {
  await settleShareDeliveries();
  stopShareWakeTimer();
  uninstallShareFiles();
  world?.dispose();
});

/** This lane's real hooks over the world, its recording component standing in for the gateway's. */
function installHooks(): void {
  const fake = shareFilesConsumer();
  installShareFiles();
  setShareFilesConsumer(fake);
}

/** Words from one sender in one share of the world's chat, at `at`: its card appears and rings. */
async function wordsArrive(shareLocalId: string, participantId: string, at: number): Promise<void> {
  world.now.value = at;
  expect(
    await noteShareChatArrival({
      sessionKey: world.sessionKey,
      shareLocalId,
      senderParticipantId: participantId,
      kind: "message",
      steered: false,
    }),
  ).toBe("waiting");
}

/** Two members, each with words waiting on its card and its bell rung. */
async function twoCardsWaiting(): Promise<{ jakeBell: string; otherBell: string }> {
  world = await setupShareFilesWorld({ memberCount: 2 });
  installHooks();
  const share = world.share();
  const other = listShareRoster(share.localId).find((member) => member.keyId === OTHER_KEY);
  if (!other) {
    throw new Error("no second member");
  }
  for (const [participantId, at] of [
    [MEMBER_ID, T0],
    [other.participantId, T0 + 5],
  ] as const) {
    await wordsArrive(share.localId, participantId, at);
  }
  const jakeBell = shareWakeBellKey(world.sessionKey, MEMBER_KEY, T0);
  const otherBell = shareWakeBellKey(world.sessionKey, OTHER_KEY, T0 + 5);
  expect(world.effects.bells.map((bell) => bell.dedupeKey)).toEqual([jakeBell, otherBell]);
  world.now.value = T0 + 1_000;
  return { jakeBell, otherBell };
}

function bellSinceBySender(): Record<string, number | null> {
  return Object.fromEntries(listShareWakeRows(world.sessionKey).map((row) => [row.senderKey, row.bellSince]));
}

describe("a gone member's wake bell comes down with its card (the second live journey, F5)", () => {
  it("removing a member takes down its bell and clears its card, and leaves the other member's standing", async () => {
    const { jakeBell, otherBell } = await twoCardsWaiting();
    const removed = await removeOwnedShareMember(world.share(), MEMBER_ID, "operator", T0 + 1_000);
    expect(removed.ok).toBe(true);
    expect(world.effects.cancelled.map((cancel) => cancel.dedupeKey)).toEqual([jakeBell]);
    expect(world.effects.cancelled.map((cancel) => cancel.dedupeKey)).not.toContain(otherBell);
    expect(bellSinceBySender()).toMatchObject({ [MEMBER_KEY]: null, [OTHER_KEY]: T0 + 5 });
    const jakeRow = listShareWakeRows(world.sessionKey).find((row) => row.senderKey === MEMBER_KEY);
    expect(jakeRow).toMatchObject({ waitingMessages: 0, waitingSince: null });
  });

  it("ending the share takes down every member's bell", async () => {
    const { jakeBell, otherBell } = await twoCardsWaiting();
    const ended = await closeOwnedShare(world.share(), "ended", "operator", T0 + 1_000);
    expect(ended.ok).toBe(true);
    expect(world.effects.cancelled.map((cancel) => cancel.dedupeKey).toSorted()).toEqual(
      [jakeBell, otherBell].toSorted(),
    );
    expect(bellSinceBySender()).toMatchObject({ [MEMBER_KEY]: null, [OTHER_KEY]: null });
  });
});

describe("a gone member's words that were still kept go with it", () => {
  // The members' words only: the share's own lines are kept beside them (`entry_json`).
  const keptOf = () =>
    getPlayerOneDb()
      .prepare("SELECT idempotency_key AS id FROM share_messages_kept WHERE entry_json IS NULL ORDER BY id")
      .all();

  it("its own when it is removed, and everyone's when the share ends", async () => {
    world = await setupShareFilesWorld({ memberCount: 2 });
    installHooks();
    const share = world.share();
    const members = listShareRoster(share.localId).filter((member) => !member.isSelf);
    for (const member of members) {
      await keepShareMessage(
        {
          shareLocalId: share.localId,
          sessionKey: world.sessionKey,
          text: "words",
          provenance: shareMemberProvenance(share.shareId, member),
          idempotencyKey: member.participantId,
        },
        T0,
      ).save();
    }
    expect(keptOf()).toHaveLength(2);

    await removeOwnedShareMember(share, MEMBER_ID, "operator", T0 + 1_000);
    expect(keptOf()).toEqual(
      members.filter((member) => member.participantId !== MEMBER_ID).map((member) => ({ id: member.participantId })),
    );

    await closeOwnedShare(world.share(), "ended", "operator", T0 + 2_000);
    expect(keptOf()).toEqual([]);
  });
});

describe("a member row the clock expires takes its bells down (the Opus review of the live fixes, R1)", () => {
  it("the sweep's expiry of a member row, before any final roster, takes down the owner's bell and clears its card", async () => {
    world = await setupShareFilesWorld({ role: "member" });
    installHooks();
    const share = world.share();
    // On a member's row the world's other member is the owner.
    await wordsArrive(share.localId, MEMBER_ID, T0);
    const ownerBell = shareWakeBellKey(world.sessionKey, MEMBER_KEY, T0);
    expect(world.effects.bells.map((bell) => bell.dedupeKey)).toEqual([ownerBell]);
    await runShareTransaction((database) =>
      updateShareInTransaction(database, share.localId, { expiresAt: T0 + 500 }, T0),
    );
    world.now.value = T0 + 1_000;
    await runShareSweep(T0 + 1_000);
    expect(world.share().state).toBe("expired");
    // The member's joined bell comes down with it (the third live journey, O8).
    expect(world.effects.cancelled).toEqual([
      { dedupeKey: ownerBell, reason: "the share closed" },
      { dedupeKey: shareJoinedBellKey(share.shareId), reason: "the share closed" },
    ]);
    expect(bellSinceBySender()).toMatchObject({ [MEMBER_KEY]: null });
  });
});

describe("a bell two shares of one chat hold stays up while a live share still holds it (the Opus review of the live fixes, R2)", () => {
  it("removing the member from one share keeps the bell the other share's card holds; removing it there takes it down", async () => {
    world = await setupShareFilesWorld();
    installHooks();
    const identity = loadA2aInstanceIdentity();
    if (!identity.ok) {
      throw new Error("no instance identity");
    }
    const first = world.share();
    const selfId = first.selfParticipantId ?? "";
    // A second share bound to the same chat, with the same member: the same instance key, its own participant id.
    const second = ownerShareRow({
      localSessionKey: world.sessionKey,
      agentId: SHARE_AGENT,
      selfParticipantId: selfId,
      ownerParticipantId: selfId,
      ownerKeyId: identity.identity.keyId,
      ownerPublicKey: identity.identity.publicKey,
    });
    const secondMemberId = shareUuid();
    await insertShare(second, [
      rosterRow({ participantId: selfId, keyId: identity.identity.keyId, isSelf: true, isOwner: true }),
      rosterRow({ participantId: secondMemberId, keyId: MEMBER_KEY, address: "https://member.example" }),
    ]);
    // Its words in both shares land in the same millisecond, so both cards hold one bell.
    await wordsArrive(first.localId, MEMBER_ID, T0);
    await wordsArrive(second.localId, secondMemberId, T0);
    const bell = shareWakeBellKey(world.sessionKey, MEMBER_KEY, T0);
    expect(new Set(world.effects.bells.map((rung) => rung.dedupeKey))).toEqual(new Set([bell]));

    world.now.value = T0 + 1_000;
    expect((await removeOwnedShareMember(first, MEMBER_ID, "operator", T0 + 1_000)).ok).toBe(true);
    expect(world.effects.cancelled).toEqual([]);
    const secondRow = listShareWakeRows(world.sessionKey).find((row) => row.shareLocalId === second.localId);
    expect(secondRow?.bellSince).toBe(T0);

    const secondShare = getShareByLocalId(second.localId);
    if (!secondShare) {
      throw new Error("no second share");
    }
    expect((await removeOwnedShareMember(secondShare, secondMemberId, "operator", T0 + 2_000)).ok).toBe(true);
    expect(world.effects.cancelled.map((cancel) => cancel.dedupeKey)).toEqual([bell]);
  });
});
