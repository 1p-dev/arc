/**
 * The member's "You joined the share" bell (`share-joined:<shareId>`, rung by
 * `ringShareJoinedBell` when the first roster arrives) was never taken down:
 * on host.example.com it stayed pending after the owner ended the share and was
 * cancelled by hand (the third live journey, O8,
 * engram/inbox/2026-10-27-sharing-live-journey-3.md). The end, the expiry, a
 * removal and a leave now take it down, through the same cancel the wake
 * bells use.
 *
 * Driven through core's real roster receive, leave and expiry sweep with this
 * lane's real hooks installed (`installShareFiles`), over a real 1p.db, the
 * owner's rosters signed with a real owner key; the bell is the world's
 * recorder.
 */

import { afterEach, describe, expect, it } from "vitest";
import { createA2aTestKeys, type A2aTestKeys } from "../../a2a/a2a.test-helpers.js";
import { loadA2aInstanceIdentity } from "../../a2a/identity.js";
import { shareJoinedBellKey } from "../bell.js";
import { settleShareDeliveries } from "../deliveries.js";
import { leaveMemberShare } from "../membership.js";
import { receiveRosterOnMember } from "../roster-receive.js";
import { buildRosterBody, signRoster } from "../roster.js";
import { listShareRoster } from "../store-roster.js";
import { runShareTransaction, updateShareInTransaction } from "../store.js";
import { runShareSweep } from "../sweep.js";
import { setShareFilesConsumer, shareFilesConsumer } from "./consumer-instance.js";
import { installShareFiles, uninstallShareFiles } from "./install.js";
import { MEMBER_ID, setupShareFilesWorld, T0, type ShareFilesWorld } from "./share-files.test-helpers.js";
import { stopShareWakeTimer } from "./wake-timer.js";

let world: ShareFilesWorld;
let owner: A2aTestKeys;

afterEach(async () => {
  await settleShareDeliveries();
  stopShareWakeTimer();
  uninstallShareFiles();
  world?.dispose();
});

/** This instance holds a share it joined, the owner's key real; this lane's real hooks are installed. */
async function joinedShare(): Promise<void> {
  owner = createA2aTestKeys();
  world = await setupShareFilesWorld({ role: "member", ownerKeys: owner });
  const fake = shareFilesConsumer();
  installShareFiles();
  // The world's recording component stands in for the transfer component the gateway would build.
  setShareFilesConsumer(fake);
  world.now.value = T0 + 1_000;
}

/** The owner's next roster, signed: in `state`, naming this instance unless it was removed. */
function ownerRoster(state: "active" | "ended" | "expired", { namesSelf }: { namesSelf: boolean }) {
  const identity = loadA2aInstanceIdentity();
  if (!identity.ok) {
    throw new Error("no instance identity");
  }
  const share = world.share();
  const members = listShareRoster(share.localId)
    .filter((member) => namesSelf || !member.isSelf)
    .map((member) => ({
      ...member,
      publicKey: member.isSelf ? identity.identity.publicKey : owner.publicKey,
    }));
  return signRoster(
    buildRosterBody({
      shareId: share.shareId,
      number: share.rosterNumber + 1,
      state,
      name: share.name,
      issuedAt: T0 + 1_000,
      expiresAt: null,
      ownerParticipantId: MEMBER_ID,
      ownerKeyId: owner.keyId,
      members,
      documents: [{ filename: "agreement.md", state: "on" }],
    }),
    owner.privateKeyPem,
  );
}

function joinedBellCancels(): Array<{ dedupeKey: string; reason: string }> {
  const key = shareJoinedBellKey(world.share().shareId);
  return world.effects.cancelled.filter((cancel) => cancel.dedupeKey === key);
}

describe("the member's joined bell comes down when this instance is no longer in the share (the third live journey, O8)", () => {
  it.each([["ended"], ["expired"]] as const)("the owner's %s roster takes it down", async (state) => {
    await joinedShare();
    const received = await receiveRosterOnMember({
      share: world.share(),
      signed: ownerRoster(state, { namesSelf: true }),
      now: T0 + 1_000,
    });
    expect(received.ok).toBe(true);
    expect(world.share().state).toBe(state);
    expect(joinedBellCancels()).toEqual([
      { dedupeKey: `share-joined:${world.share().shareId}`, reason: "the share closed" },
    ]);
  });

  it("the owner's roster that no longer names this instance (a removal) takes it down", async () => {
    await joinedShare();
    const received = await receiveRosterOnMember({
      share: world.share(),
      signed: ownerRoster("active", { namesSelf: false }),
      now: T0 + 1_000,
    });
    expect(received.ok).toBe(true);
    expect(world.share().state).toBe("removed");
    expect(joinedBellCancels()).toEqual([
      { dedupeKey: `share-joined:${world.share().shareId}`, reason: "this instance is no longer in the share" },
    ]);
  });

  it("leaving the share takes it down", async () => {
    await joinedShare();
    const left = await leaveMemberShare(world.share(), "operator", T0 + 1_000);
    expect(left.ok).toBe(true);
    expect(world.share().state).toBe("left");
    expect(joinedBellCancels()).toEqual([
      { dedupeKey: `share-joined:${world.share().shareId}`, reason: "this instance is no longer in the share" },
    ]);
  });

  it("the clock's expiry in the sweep, before any final roster, takes it down", async () => {
    await joinedShare();
    await runShareTransaction((database) =>
      updateShareInTransaction(database, world.share().localId, { expiresAt: T0 + 500 }, T0),
    );
    await runShareSweep(T0 + 1_000);
    expect(world.share().state).toBe("expired");
    expect(joinedBellCancels()).toEqual([
      { dedupeKey: `share-joined:${world.share().shareId}`, reason: "the share closed" },
    ]);
  });
});
