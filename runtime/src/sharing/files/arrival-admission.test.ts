/**
 * What one member may leave waiting in one chat (security review finding 8):
 * 50 waiting arrivals, words and sends together, or 256 KiB of waiting words,
 * past which its next arrival is refused `busy` before anything is written.
 * The words' size reaches the card through `noteShareArrival`'s byte count
 * (core's member route passes the size it asked the admission with).
 */

import { afterEach, describe, expect, it } from "vitest";
import { getShareRosterMember } from "../store-roster.js";
import { noteShareChatArrival } from "../wake.js";
import { admitShareArrivalNow, SHARE_WAITING_ARRIVALS_MAX, SHARE_WAITING_BYTES_MAX } from "./arrival-admission.js";
import { MEMBER_ID, setupShareFilesWorld, T0, type ShareFilesWorld } from "./share-files.test-helpers.js";
import { clearShareChatOnTurnStart } from "./wake-lifecycle.js";

let world: ShareFilesWorld;

afterEach(() => {
  world?.dispose();
});

async function arrive(kind: "message" | "send", bytes: number) {
  return await noteShareChatArrival({
    sessionKey: world.sessionKey,
    shareLocalId: world.share().localId,
    senderParticipantId: MEMBER_ID,
    kind,
    steered: false,
    bytes,
  });
}

function admit(kind: "message" | "send", bytes: number) {
  const share = world.share();
  const sender = getShareRosterMember(share.localId, MEMBER_ID);
  if (!sender) {
    throw new Error("the member is not on the roster");
  }
  return admitShareArrivalNow({ share, sender, kind, bytes });
}

describe("what a member may leave waiting in a chat", () => {
  it("256 KiB of waiting words refuse that member's next words busy, until a turn takes them in", async () => {
    world = await setupShareFilesWorld();
    await arrive("message", SHARE_WAITING_BYTES_MAX - 10);
    expect(admit("message", 10)).toEqual({ ok: true });
    expect(admit("message", 11)).toEqual({ ok: false, reason: "busy" });
    await clearShareChatOnTurnStart(world.sessionKey, T0 + 10);
    expect(admit("message", 32 * 1024)).toEqual({ ok: true });
  });

  it("a send's announcement never counts toward the words a member may leave waiting", async () => {
    world = await setupShareFilesWorld();
    await arrive("send", SHARE_WAITING_BYTES_MAX * 2);
    expect(admit("message", 32 * 1024)).toEqual({ ok: true });
  });

  it("fifty waiting arrivals refuse the next, a send as much as words", async () => {
    world = await setupShareFilesWorld();
    for (let index = 0; index < SHARE_WAITING_ARRIVALS_MAX; index += 1) {
      await arrive("message", 1);
    }
    expect(admit("message", 1)).toEqual({ ok: false, reason: "busy" });
    expect(admit("send", 0)).toEqual({ ok: false, reason: "busy" });
  });
});
