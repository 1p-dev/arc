import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getShareRosterMember } from "../store-roster.js";
import type { ShareRosterMember } from "../store-rows.js";
import { settleInboundShareSet } from "./arrival-settle.js";
import { receiveShareSend } from "./arrival.js";
import { finishShareJoinWakesOnTurnEnd } from "./join-wake.js";
import {
  MEMBER_ID,
  landAcceptedSet,
  memberAnnouncement,
  setupShareFilesWorld,
  T0,
  type ShareFilesWorld,
} from "./share-files.test-helpers.js";
import { armShareJoinWakeRow, takeShareJoinWake } from "./wake-cards.js";

/**
 * The join wake starts a turn only while a first copy is still to make, and
 * never queued behind a turn that may make it (the sharing log, 2026-10-27:
 * on instance.example.com a join wake queued behind the turn that already took the files
 * in started a turn that answered NO_REPLY).
 */

let world: ShareFilesWorld;

afterEach(() => {
  world?.dispose();
});

const COPY = "docs/agreement.md";

function owner(): ShareRosterMember {
  const found = getShareRosterMember(world.share().localId, MEMBER_ID);
  if (!found?.isOwner) {
    throw new Error("no owner row");
  }
  return found;
}

async function memberWorldWithoutCopy(): Promise<ShareFilesWorld> {
  const made = await setupShareFilesWorld({ role: "member" });
  fs.rmSync(path.join(made.root, COPY));
  await armShareJoinWakeRow(made.sessionKey, made.share().localId, T0);
  return made;
}

async function ownerJoinSendLands() {
  const announced = memberAnnouncement(world, { reason: "join" });
  const answer = await receiveShareSend({ share: world.share(), sender: owner(), body: announced.body });
  expect(answer.ok).toBe(true);
  landAcceptedSet(world, announced.setId, announced.content);
  await settleInboundShareSet(announced.setId);
}

function joinTurns() {
  return world.effects.turns.filter(
    (turn) => (turn.input as { data?: { reason?: string } } | undefined)?.data?.reason === "joined",
  );
}

async function stillArmed(): Promise<boolean> {
  return await takeShareJoinWake(world.sessionKey, world.share().localId, T0);
}

describe("the join wake", () => {
  it("starts one turn when the owner's join send lands in an idle chat with no copy yet", async () => {
    world = await memberWorldWithoutCopy();
    await ownerJoinSendLands();
    expect(joinTurns()).toHaveLength(1);
    expect(await stillArmed()).toBe(false);
  });

  it("starts nothing when every document already has a copy here, and is spent", async () => {
    world = await setupShareFilesWorld({ role: "member" });
    await armShareJoinWakeRow(world.sessionKey, world.share().localId, T0);
    await ownerJoinSendLands();
    expect(joinTurns()).toEqual([]);
    expect(await stillArmed()).toBe(false);
  });

  it("is held while a turn runs, and skipped at its end when that turn made the copy", async () => {
    world = await memberWorldWithoutCopy();
    world.runActive.value = true;
    await ownerJoinSendLands();
    expect(joinTurns()).toEqual([]);

    // The running turn took the files in and made the first copy.
    world.writeFile(COPY, "clause one\nclause two\n");
    world.runActive.value = false;
    await finishShareJoinWakesOnTurnEnd(world.sessionKey);
    expect(joinTurns()).toEqual([]);
    expect(await stillArmed()).toBe(false);
  });

  it("is held while a turn runs, and starts at its end when the copy is still missing", async () => {
    world = await memberWorldWithoutCopy();
    world.runActive.value = true;
    await ownerJoinSendLands();
    world.runActive.value = false;
    await finishShareJoinWakesOnTurnEnd(world.sessionKey);
    expect(joinTurns()).toHaveLength(1);
  });

  it("stays armed through a turn that ends before the owner's join send has landed", async () => {
    world = await memberWorldWithoutCopy();
    await finishShareJoinWakesOnTurnEnd(world.sessionKey);
    expect(joinTurns()).toEqual([]);
    expect(await stillArmed()).toBe(true);
  });
});
