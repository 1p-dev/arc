/**
 * The arrival side's `refused` and `failed` share-announcement entries reach a
 * chat without its session lane (private-repo/1p/plans/shared-documents/details/build-log.md,
 * "### live-fixes", Left).
 *
 * A refusal is written from the member route before it answers, so through the
 * lane append the member's call waited behind whatever turn the chat was
 * running. Each case holds the chat's real lane the way a running turn does and
 * proves the entry comes back anyway. The delivery is `deliverPassiveSystemEntry`
 * itself, with only the steer and the append played: the append queues in the
 * held lane, as the real one does, so an entry that falls back to it hangs.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveSessionLane } from "../../agents/pi-embedded-runner/lanes.js";
import { deliverPassiveSystemEntry } from "../../agents/session-input/passive-entry.js";
import { enqueueCommandInLane } from "../../process/command-queue.js";
import { getShareRosterMember } from "../store-roster.js";
import type { ShareRosterMember } from "../store-rows.js";
import { SHARE_DOCUMENT_MAX_BYTES } from "../types.js";
import { settleInboundShareSet } from "./arrival-settle.js";
import { receiveShareSend } from "./arrival.js";
import { setShareFilesDepsForTests, shareFilesDeps } from "./deps.js";
import {
  MEMBER_ID,
  memberAnnouncement,
  setupShareFilesWorld,
  type ShareFilesWorld,
} from "./share-files.test-helpers.js";

let world: ShareFilesWorld;

afterEach(() => {
  world?.dispose();
});

function member(): ShareRosterMember {
  const found = getShareRosterMember(world.share().localId, MEMBER_ID);
  if (!found) {
    throw new Error("no member");
  }
  return found;
}

/** Rejects instead of hanging, so a regression fails with a reason. */
function within<T>(work: Promise<T>, ms = 2_000): Promise<T> {
  return Promise.race([
    work,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`still waiting after ${ms} ms`)), ms)),
  ]);
}

/**
 * Holds the chat's real lane and delivers through the real passive delivery;
 * returns what was steered, and a release for the held turn.
 */
function holdTheChatsTurn() {
  let endTurn: () => void = () => {};
  const lane = resolveSessionLane(world.sessionKey);
  const turn = enqueueCommandInLane(
    lane,
    () =>
      new Promise<void>((resolve) => {
        endTurn = resolve;
      }),
  );
  const steered: Array<{ type: string; data?: unknown }> = [];
  const steer = vi.fn((_sessionId: string, input: { type: string; data?: unknown }) => {
    steered.push(input);
    return true;
  });
  const append = vi.fn((params: unknown) => enqueueCommandInLane(lane, async () => ({ ok: true, params })));
  const fakes = shareFilesDeps();
  setShareFilesDepsForTests({
    ...fakes,
    deliverPassive: async (params, mayInject) =>
      await deliverPassiveSystemEntry(params, {
        ...((await mayInject()) ? { steer: steer as never } : { steer: () => false }),
        append: append as never,
        resolveSessionId: () => ({ sessionId: "sess-arrival", canonicalKey: world.sessionKey }),
      }),
  });
  return {
    steered,
    append,
    release: async () => {
      endTurn();
      await turn;
    },
  };
}

describe("an arrival's refused and failed entries never wait behind the chat's running turn", () => {
  it("the member route's refusal returns at once and the refused entry lands as steered", async () => {
    world = await setupShareFilesWorld();
    const held = holdTheChatsTurn();
    try {
      const size = SHARE_DOCUMENT_MAX_BYTES + 1;
      const announced = memberAnnouncement(world);
      const body: Record<string, unknown> = {
        ...announced.body,
        size,
        offer: { ...(announced.body.offer as object), totalBytes: size },
      };
      await expect(within(receiveShareSend({ share: world.share(), sender: member(), body }))).resolves.toEqual({
        ok: false,
        reason: "too_large",
      });
      expect(held.steered).toEqual([
        expect.objectContaining({ type: "share-announcement", data: expect.objectContaining({ event: "refused" }) }),
      ]);
      expect(held.append).not.toHaveBeenCalled();
    } finally {
      await held.release();
    }
  });

  it("a failed set's settle returns at once and the failed entry lands as steered", async () => {
    world = await setupShareFilesWorld();
    const announced = memberAnnouncement(world);
    await expect(
      receiveShareSend({ share: world.share(), sender: member(), body: announced.body }),
    ).resolves.toMatchObject({ ok: true });
    const set = world.recorded.sets.get(announced.setId);
    if (!set) {
      throw new Error("no set");
    }
    set.state = "failed";
    set.reason = "hash_mismatch";
    const held = holdTheChatsTurn();
    try {
      await within(settleInboundShareSet(announced.setId));
      expect(held.steered).toEqual([
        expect.objectContaining({ type: "share-announcement", data: expect.objectContaining({ event: "failed" }) }),
      ]);
      expect(held.append).not.toHaveBeenCalled();
    } finally {
      await held.release();
    }
  });
});
