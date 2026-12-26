/** A share in a chat on a coding harness starts no turn: what arrives waits for the operator's next typed message. */

import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { harnessSystemEntryRefusal } from "../../acp/harness-system-notice.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { getShareRosterMember } from "../store-roster.js";
import { noteShareChatArrival, wakeShareChatNow } from "../wake.js";
import { settleInboundShareSet } from "./arrival-settle.js";
import { receiveShareSend } from "./arrival.js";
import { HARNESS_SHARE_NOTE, readHarnessShareTakeIn } from "./harness-take-in.js";
import {
  armOperatorJoinWake,
  landAcceptedSet,
  MEMBER_ID,
  MEMBER_KEY,
  memberAnnouncement,
  setupShareFilesWorld,
  type ShareFilesWorld,
  T0,
} from "./share-files.test-helpers.js";
import { setShareAlwaysRow, takeShareJoinWake } from "./wake-cards.js";
import { startShareWakeLifecycle } from "./wake-lifecycle.js";
import { readShareChatWakeState } from "./wake-state.js";
import { deliverDueShareWake } from "./wake-timer.js";

const OWNER = { kind: "operator" as const, connection: { personDriven: true, owner: true } };

let world: ShareFilesWorld;

afterEach(() => {
  world?.dispose();
});

async function chatOn(harness: boolean, role: "owner" | "member" = "owner"): Promise<void> {
  world = await setupShareFilesWorld({ role });
  world.harnessChat.value = harness;
}

async function sendLands(reason: "send" | "join" = "send") {
  const sender = getShareRosterMember(world.share().localId, MEMBER_ID);
  if (!sender) {
    throw new Error("no member");
  }
  const announced = memberAnnouncement(world, { reason });
  const answer = await receiveShareSend({ share: world.share(), sender, body: announced.body });
  landAcceptedSet(world, announced.setId, announced.content);
  await settleInboundShareSet(announced.setId);
  return answer;
}

async function wordsArrive() {
  return await noteShareChatArrival({
    sessionKey: world.sessionKey,
    shareLocalId: world.share().localId,
    senderParticipantId: MEMBER_ID,
    kind: "message",
    steered: false,
  });
}

const cards = () => readShareChatWakeState(world.sessionKey, T0)?.cards ?? [];

describe("a share in a chat on a coding harness", () => {
  it("Wake now starts no turn and says why; an ordinary chat starts one", async () => {
    await chatOn(true);
    await sendLands();
    expect(await wakeShareChatNow({ authority: OWNER, sessionKey: world.sessionKey })).toMatchObject({
      ok: false,
      code: "harness_chat_no_wake",
    });
    expect(world.effects.turns).toEqual([]);
    expect(cards()).toHaveLength(1);
    expect(readShareChatWakeState(world.sessionKey, T0)?.harnessChat).toBe(true);

    world.harnessChat.value = false;
    expect(readShareChatWakeState(world.sessionKey, T0)).not.toHaveProperty("harnessChat");
    await wakeShareChatNow({ authority: OWNER, sessionKey: world.sessionKey });
    expect(world.effects.turns).toHaveLength(1);
  });

  it.each([
    { harness: true, turns: 0, waiting: 1 },
    { harness: false, turns: 1, waiting: 0 },
  ])("the operator's join starts $turns turns with harness=$harness", async ({ harness, turns, waiting }) => {
    await chatOn(harness, "member");
    fs.rmSync(path.join(world.root, "docs/agreement.md"));
    await armOperatorJoinWake(world);
    await sendLands("join");
    expect(world.effects.turns).toHaveLength(turns);
    expect(world.effects.bells).toHaveLength(waiting);
    expect(await takeShareJoinWake(world.sessionKey, world.share().localId, T0)).toBeNull();
    if (harness) {
      expect(cards()[0]?.sends).toMatchObject([{ filename: "agreement.md", count: 1 }]);
    }
  });

  it("Always starts nothing: the sender hears waiting and the card stands", async () => {
    await chatOn(true);
    await setShareAlwaysRow({
      sessionKey: world.sessionKey,
      shareLocalId: world.share().localId,
      senderKey: MEMBER_KEY,
      by: "operator",
      now: T0,
    });
    expect(await sendLands()).toEqual({ ok: true, verdict: "waiting" });
    expect(await wordsArrive()).toBe("waiting");
    expect(await deliverDueShareWake(world.sessionKey, T0)).toBe("nothing");
    expect(world.effects.doors).toEqual([]);
    expect(cards()).toHaveLength(1);
  });

  it("the harness's door refuses a share's wake that was already queued", () => {
    expect(harnessSystemEntryRefusal([{ type: "share-wake" }])).toContain("A share starts no turn");
    expect(harnessSystemEntryRefusal([{ type: "lock" }])).toBeUndefined();
  });
});

describe("what the operator's typed message takes in", () => {
  it("carries fixed words when files wait, and clears the card only once the prompt goes", async () => {
    await chatOn(true);
    expect(readHarnessShareTakeIn(world.sessionKey)).toBeNull();
    await sendLands();
    const takeIn = readHarnessShareTakeIn(world.sessionKey);
    expect(takeIn?.note).toBe(HARNESS_SHARE_NOTE);
    expect(cards()).toHaveLength(1);
    await takeIn?.sent();
    expect(cards()).toEqual([]);
    expect(readHarnessShareTakeIn(world.sessionKey)).toBeNull();
  });

  it("carries no note for a member's words alone", async () => {
    await chatOn(true);
    await wordsArrive();
    const takeIn = readHarnessShareTakeIn(world.sessionKey);
    expect(takeIn).not.toBeNull();
    expect(takeIn).not.toHaveProperty("note");
  });

  it.each([
    { harness: true, left: 1 },
    { harness: false, left: 0 },
  ])("a turn's start alone leaves $left cards with harness=$harness", async ({ harness, left }) => {
    await chatOn(harness);
    // The event is dated by the real clock, so the send lands before it.
    world.now.value = Date.now() - 60_000;
    await sendLands();
    const stop = startShareWakeLifecycle();
    try {
      emitAgentEvent({
        runId: "run-share-harness",
        sessionKey: world.sessionKey,
        stream: "lifecycle",
        data: { phase: "start" },
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(cards()).toHaveLength(left);
    } finally {
      stop();
    }
  });
});
