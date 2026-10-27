/**
 * A gone member's wake bell comes down with its card (the second live journey,
 * F5, engram/inbox/2026-10-26-sharing-live-journey-2.md): on mai the bell
 * `share-wake:<chat>:<sender>:<since>` stayed pending after the member was
 * removed and after the share ended, because only a turn start took a wake
 * bell down, and a chat whose share has closed returns before it looks.
 *
 * Driven through core's real removal, end and expiry sweep with this lane's
 * real hooks installed (`installShareFiles`), over a real 1p.db; the bell
 * itself is the world's recorder.
 *
 * The Opus review of the live fixes added one: a member row the clock expires
 * (the sweep) took no bell down (R1).
 */

import { afterEach, describe, expect, it } from "vitest";
import { settleShareDeliveries } from "../deliveries.js";
import { closeOwnedShare, removeOwnedShareMember } from "../membership.js";
import { listShareRoster } from "../store-roster.js";
import { runShareTransaction, updateShareInTransaction } from "../store.js";
import { runShareSweep } from "../sweep.js";
import { noteShareChatArrival } from "../wake.js";
import { setShareFilesConsumer, shareFilesConsumer } from "./consumer-instance.js";
import { installShareFiles, uninstallShareFiles } from "./install.js";
import { MEMBER_ID, MEMBER_KEY, setupShareFilesWorld, T0, type ShareFilesWorld } from "./share-files.test-helpers.js";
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
    expect(world.effects.cancelled).toEqual([{ dedupeKey: ownerBell, reason: "the share closed" }]);
    expect(bellSinceBySender()).toMatchObject({ [MEMBER_KEY]: null });
  });
});
