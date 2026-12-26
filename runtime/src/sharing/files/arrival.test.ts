import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { getShareSend, listShareSendRows, markShareSendsSeen } from "../sends.js";
import { getShareRosterMember, listShareRoster } from "../store-roster.js";
import type { ShareRosterMember } from "../store-rows.js";
import { settleInboundShareSet } from "./arrival-settle.js";
import { receiveShareSend } from "./arrival.js";
import { receivedSendBySet } from "./sends-queries.js";
import {
  MEMBER_ID,
  MEMBER_KEY,
  landAcceptedSet,
  memberAnnouncement,
  setupShareFilesWorld,
  sha256,
  T0,
  type ShareFilesWorld,
} from "./share-files.test-helpers.js";
import { armShareJoinWakeRow, setShareAlwaysRow, takeShareJoinWake } from "./wake-cards.js";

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

async function arrive(overrides: Record<string, unknown> & { content?: string } = {}) {
  const announced = memberAnnouncement(world, overrides);
  const answer = await receiveShareSend({ share: world.share(), sender: member(), body: announced.body });
  return { announced, answer };
}

async function arriveAndLand(overrides: Record<string, unknown> & { content?: string } = {}) {
  const { announced, answer } = await arrive(overrides);
  if (!answer.ok) {
    throw new Error(`refused: ${answer.reason}`);
  }
  const landed = landAcceptedSet(world, announced.setId, announced.content);
  await settleInboundShareSet(announced.setId);
  return { announced, landed };
}

function entryEvents(): string[] {
  return world.effects.entries.map((entry) => String((entry.data as { event?: string }).event));
}

describe("an arrival", () => {
  it("writes one silent announcement, rings the bell once, wakes nothing without Always, and the sender hears waiting", async () => {
    world = await setupShareFilesWorld();
    const { answer, announced } = await arrive();
    expect(answer).toEqual({ ok: true, verdict: "waiting" });
    landAcceptedSet(world, announced.setId, announced.content);
    await settleInboundShareSet(announced.setId);
    expect(entryEvents()).toEqual(["arrived"]);
    expect(world.effects.turns).toEqual([]);
    expect(world.effects.doors).toEqual([]);
    expect(world.effects.bells).toHaveLength(1);
    const row = getShareSend(world.share().localId, MEMBER_ID, announced.body.sendId as string);
    expect(row).toMatchObject({ state: "arrived", waiting: true, entryWritten: true });
    expect(row?.incomingPath).toMatch(/^shared\/[a-f0-9]{16}\/incoming\/[a-f0-9]{16}\/[a-f0-9]{16}\/agreement\.md$/);
  });

  it.each([
    ["behind", { builtOnSha256: sha256("clause one\n") }],
    ["in_sync", { content: "clause one\n", builtOnSha256: null }],
    ["diverged", { builtOnSha256: "e".repeat(64) }],
  ] as const)("the entry says %s from this side's own hashes", async (word, overrides) => {
    world = await setupShareFilesWorld();
    await arriveAndLand(overrides);
    expect((world.effects.entries[0]?.data as { sync?: string } | undefined)?.sync).toBe(word);
  });

  it("this side computes the diff the sender could not ship, from its own copy of the built-on bytes (L14)", async () => {
    world = await setupShareFilesWorld();
    const { announced } = await arriveAndLand();
    const row = getShareSend(world.share().localId, MEMBER_ID, announced.body.sendId as string);
    expect(row?.details).toMatchObject({ kind: "text", added: 1, removed: 0, computedBy: "receiver" });
  });

  it("an incoming base edited in place yields no receiver patch: the send stays unmeasured no_base_bytes (code review FB-A4)", async () => {
    world = await setupShareFilesWorld();
    const first = await arriveAndLand({ content: "base one\n" });
    fs.writeFileSync(path.join(world.root, first.landed), "EDITED BASE\n");
    const { announced } = await arriveAndLand({ content: "base one\nbase two\n", builtOnSha256: sha256("base one\n") });
    const row = getShareSend(world.share().localId, MEMBER_ID, announced.body.sendId as string);
    expect(row?.details).toMatchObject({ kind: "unmeasured", why: "no_base_bytes" });
  });

  it("a failed set writes a silent line naming share fetch, and wakes nothing", async () => {
    world = await setupShareFilesWorld();
    const { announced } = await arrive();
    const set = world.recorded.sets.get(announced.setId);
    if (!set) {
      throw new Error("no set");
    }
    set.state = "failed";
    set.reason = "hash_mismatch";
    await settleInboundShareSet(announced.setId);
    expect(entryEvents()).toEqual(["failed"]);
    expect(String(world.effects.entries[0]?.text)).toContain("share fetch");
    expect(world.effects.turns).toEqual([]);
    expect(world.effects.bells).toEqual([]);
  });

  it("fifty sends of one document from one sender while none is seen write three entries and one summary line (L16)", async () => {
    world = await setupShareFilesWorld();
    for (let index = 0; index < 50; index += 1) {
      await arriveAndLand({ content: `version ${index}\n` });
    }
    expect(entryEvents()).toEqual(["arrived", "arrived", "arrived", "more"]);
    // Every arrival keeps its row.
    expect(listShareSendRows(world.share().localId).filter((row) => row.direction === "received")).toHaveLength(50);
  });

  it("an older landed send a turn has seen gives way to the newest; an unseen one never does (L9)", async () => {
    world = await setupShareFilesWorld();
    const first = await arriveAndLand({ content: "one\n" });
    const second = await arriveAndLand({ content: "two\n" });
    expect(fs.existsSync(path.join(world.root, first.landed))).toBe(true);
    await markShareSendsSeen([world.share().localId], T0 + 1, T0 + 1);
    await arriveAndLand({ content: "three\n" });
    expect(fs.existsSync(path.join(world.root, first.landed))).toBe(false);
    expect(fs.existsSync(path.join(world.root, second.landed))).toBe(false);
    expect(
      getShareSend(world.share().localId, MEMBER_ID, first.announced.body.sendId as string)?.incomingPath,
    ).toBeNull();
  });

  it("with Always for that member in that share, the arrival starts one turn through the share door, as that member", async () => {
    world = await setupShareFilesWorld();
    await setShareAlwaysRow({
      sessionKey: world.sessionKey,
      shareLocalId: world.share().localId,
      senderKey: MEMBER_KEY,
      by: "operator",
      now: T0,
    });
    await arriveAndLand();
    expect(world.effects.doors).toHaveLength(1);
    const door = world.effects.doors[0] as {
      input: { kind: string; text: string; inputProvenance: { kind: string; remoteAuthor: { peerId: string } } };
    };
    expect(door.input.kind).toBe("user");
    expect(door.input.inputProvenance.kind).toBe("remote_peer");
    expect(door.input.inputProvenance.remoteAuthor.peerId).toBe(`share:${world.share().shareId}:${MEMBER_ID}`);
    expect(door.input.text).toContain("foreign agent");
    expect(world.effects.turns).toEqual([]);
  });
});

describe("a send is found by its set before the transfer can fetch it (the share-mesh e2e)", () => {
  it("as the transfer component accepts the set, where its fetch starts, the send already answers to that set id", async () => {
    world = await setupShareFilesWorld();
    let found: string | null | undefined;
    world.recorded.onAccept = (setId) => {
      // The share-files authority signs the set's fetch only for the send it finds here.
      found = receivedSendBySet(world.share().localId, setId)?.sendId ?? null;
    };
    const { announced, answer } = await arrive();
    expect(answer).toEqual({ ok: true, verdict: "waiting" });
    expect(found).toBe(announced.body.sendId);
  });
});

describe("the join wake is the owner's to fire (code review AG-2)", () => {
  function coMember(): ShareRosterMember {
    const found = listShareRoster(world.share().localId).find((row) => !row.isSelf && !row.isOwner);
    if (!found) {
      throw new Error("no co-member");
    }
    return found;
  }

  it("a send a non-owner member announces with reason join is refused bad_body before any row, and a stored join row from a non-owner never fires the join wake: no share-wake turn, the arrival stands on the card", async () => {
    world = await setupShareFilesWorld({ role: "member", memberCount: 2 });
    await armShareJoinWakeRow(world.sessionKey, world.share().localId, T0);
    const forged = memberAnnouncement(world, { reason: "join" });
    expect(await receiveShareSend({ share: world.share(), sender: coMember(), body: forged.body })).toEqual({
      ok: false,
      reason: "bad_body",
    });
    expect(listShareSendRows(world.share().localId)).toEqual([]);
    expect(world.recorded.calls.filter((call) => call.startsWith("accept"))).toEqual([]);

    // A join row from a co-member that reached the store anyway (an older
    // build, a row written before this rule) lands as an ordinary arrival.
    const announced = memberAnnouncement(world);
    const answer = await receiveShareSend({ share: world.share(), sender: coMember(), body: announced.body });
    expect(answer.ok).toBe(true);
    getPlayerOneDb()
      .prepare("UPDATE share_sends SET reason = 'join' WHERE send_id = ?")
      .run(announced.body.sendId as string);
    landAcceptedSet(world, announced.setId, announced.content);
    await settleInboundShareSet(announced.setId);
    expect(world.effects.turns).toEqual([]);
    expect(entryEvents()).toEqual(["arrived"]);
    expect(world.effects.bells).toHaveLength(1);
    // Still armed for the owner's real join offer.
    expect(await takeShareJoinWake(world.sessionKey, world.share().localId, T0)).not.toBeNull();
  });
});
