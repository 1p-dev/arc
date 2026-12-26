import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { insertReceivedSend, listShareSendRows, updateShareSend } from "../sends.js";
import { findShareDocumentByName, insertShareDocumentInTransaction } from "../store-documents.js";
import { getShareRosterMember, listShareRoster } from "../store-roster.js";
import type { ShareRosterMember } from "../store-rows.js";
import { runShareTransaction } from "../store.js";
import { SHARE_DOCUMENT_MAX_BYTES } from "../types.js";
import { settleInboundShareSet } from "./arrival-settle.js";
import { receiveShareSend } from "./arrival.js";
import { receivedSendBySet } from "./sends-queries.js";
import {
  armOperatorJoinWake,
  landAcceptedSet,
  MEMBER_ID,
  memberAnnouncement,
  setupShareFilesWorld,
  sha256,
  T0,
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

async function announce(overrides: Record<string, unknown> & { content?: string } = {}) {
  return await receiveShareSend({
    share: world.share(),
    sender: member(),
    body: memberAnnouncement(world, overrides).body,
  });
}

const accepts = () => world.recorded.calls.filter((call) => call.startsWith("accept"));

describe("arrival, hostile (findings 10 and 26, L8)", () => {
  it("the 51st document from one sender is refused document_cap before any set is accepted and the transcript carries the refusal", async () => {
    world = await setupShareFilesWorld();
    await runShareTransaction((database) => {
      for (let index = 0; index < 50; index += 1) {
        insertShareDocumentInTransaction(
          database,
          world.share().localId,
          { filename: `doc-${index}.md`, state: "on", workspaceId: null, path: null, addedByParticipantId: MEMBER_ID },
          T0,
        );
      }
    });
    const answer = await announce({ filename: "one-more.md", newDocument: true, builtOnSha256: null });
    expect(answer).toEqual({ ok: false, reason: "document_cap" });
    expect(accepts()).toEqual([]);
    expect(findShareDocumentByName(world.share().localId, "one-more.md")).toBeNull();
    const refusal = world.effects.entries[0] as { text: string; data: { event: string } };
    expect(refusal.data.event).toBe("refused");
    expect(refusal.text).toContain('"one-more.md"');
    expect(refusal.text).toContain("50 documents");
    expect(refusal.text).toContain("foreign agent");
  });

  it("a send that would pass the share's byte cap is refused too_large with nothing on disk", async () => {
    world = await setupShareFilesWorld();
    const held = randomUUID();
    await insertReceivedSend({
      shareLocalId: world.share().localId,
      sendId: held,
      senderParticipantId: MEMBER_ID,
      filename: "agreement.md",
      note: "",
      details: null,
      sha256: "f".repeat(64),
      builtOnSha256: null,
      size: 1024 * 1024 * 1024 - 5,
      mediaType: null,
      reason: "send",
      state: "announced",
      now: T0,
    });
    await updateShareSend(
      { shareLocalId: world.share().localId, senderParticipantId: MEMBER_ID, sendId: held },
      { state: "arrived", incomingPath: "shared/x/incoming/y/z/agreement.md" },
      T0,
    );
    expect(await announce()).toEqual({ ok: false, reason: "too_large" });
    expect(accepts()).toEqual([]);
    expect((world.effects.entries[0]?.data as { event: string } | undefined)?.event).toBe("refused");
  });

  it("a declared size over 64 MiB is refused too_large, nothing is accepted, and the transcript carries the refused share-announcement naming the sender as a foreign agent", async () => {
    world = await setupShareFilesWorld();
    const size = SHARE_DOCUMENT_MAX_BYTES + 1;
    const announced = memberAnnouncement(world);
    const body: Record<string, unknown> = {
      ...announced.body,
      size,
      offer: { ...(announced.body.offer as object), totalBytes: size },
    };
    expect(await receiveShareSend({ share: world.share(), sender: member(), body })).toEqual({
      ok: false,
      reason: "too_large",
    });
    expect(accepts()).toEqual([]);
    expect(listShareSendRows(world.share().localId)).toEqual([]);
    expect(world.effects.entries).toHaveLength(1);
    const refusal = world.effects.entries[0] as { text: string; data: { event: string; sendId: string } };
    expect(refusal.data).toMatchObject({ event: "refused", sendId: body.sendId });
    expect(refusal.text).toContain('"agreement.md"');
    expect(refusal.text).toContain(`${size} bytes`);
    expect(refusal.text).toContain("64 MiB");
    expect(refusal.text).toContain("foreign agent");
  });

  it.each([
    ["the same name added by another", { filename: "agreement.md", newDocument: true }],
    ["another spelling of a held name", { filename: "Agreement.md", newDocument: true }],
    ["another spelling of a held name, as an existing document", { filename: "AGREEMENT.md", newDocument: false }],
  ])("%s is refused name_taken with no row", async (_name, overrides) => {
    world = await setupShareFilesWorld();
    expect(await announce(overrides)).toEqual({ ok: false, reason: "name_taken" });
    expect(accepts()).toEqual([]);
  });

  it("a document the share does not hold, not added with this send, is document_unknown", async () => {
    world = await setupShareFilesWorld();
    expect(await announce({ filename: "stranger.md" })).toEqual({ ok: false, reason: "document_unknown" });
  });

  it("a held (sender, send id) re-announced with another hash is send_conflict and the first row stands", async () => {
    world = await setupShareFilesWorld();
    const first = memberAnnouncement(world);
    expect(await receiveShareSend({ share: world.share(), sender: member(), body: first.body })).toMatchObject({
      ok: true,
    });
    const again = { ...first.body, sha256: sha256("something else"), offer: { ...(first.body.offer as object) } };
    expect(await receiveShareSend({ share: world.share(), sender: member(), body: again })).toEqual({
      ok: false,
      reason: "send_conflict",
    });
    expect(accepts()).toHaveLength(1);
  });

  it.each([
    ["waiting", false],
    ["taken_up", true],
  ])("a send announced again hears its first answer, %s, whatever has moved since", async (verdict, running) => {
    world = await setupShareFilesWorld();
    world.runActive.value = running;
    const first = memberAnnouncement(world);
    const announceAgain = () => receiveShareSend({ share: world.share(), sender: member(), body: first.body });
    expect(await announceAgain()).toEqual({ ok: true, verdict });

    world.runActive.value = !running;
    expect(await announceAgain()).toEqual({ ok: true, verdict });
    landAcceptedSet(world, first.setId, first.content);
    await settleInboundShareSet(first.setId);
    expect(await announceAgain()).toEqual({ ok: true, verdict });
    expect(accepts()).toHaveLength(1);
  });

  it("a refused send announced again hears the same refusal, and is not offered for a second accept", async () => {
    world = await setupShareFilesWorld();
    const first = memberAnnouncement(world);
    await receiveShareSend({ share: world.share(), sender: member(), body: first.body });
    const second = { ...first.body, sendId: randomUUID() };
    const announceSecond = () => receiveShareSend({ share: world.share(), sender: member(), body: second });
    expect(await announceSecond()).toEqual({ ok: false, reason: "invalid_offer" });
    const before = accepts().length;
    expect(await announceSecond()).toEqual({ ok: false, reason: "invalid_offer" });
    expect(accepts()).toHaveLength(before);
  });

  it("a fifth open set from one member is busy", async () => {
    world = await setupShareFilesWorld();
    const answers = [];
    for (let index = 0; index < 5; index += 1) {
      answers.push(await announce({ content: `v${index}\n` }));
    }
    expect(answers.slice(0, 4).every((answer) => answer.ok)).toBe(true);
    expect(answers[4]).toEqual({ ok: false, reason: "busy" });
  });

  it.each(["../x", "a/b", "AGENTS.md", ".env", "café.md", "evil‮txt.md"])(
    "a filename %j is refused before any row or accept",
    async (filename) => {
      world = await setupShareFilesWorld();
      expect(await announce({ filename })).toEqual({ ok: false, reason: "unsafe_path" });
      expect(accepts()).toEqual([]);
    },
  );
});

describe("a document named incoming (the share's incoming folder)", () => {
  it.each(["incoming", "Incoming", "INCOMING"])("%j is refused before any row or accept", async (filename) => {
    world = await setupShareFilesWorld();
    expect(await announce({ filename, newDocument: true, builtOnSha256: null })).toEqual({
      ok: false,
      reason: "unsafe_path",
    });
    expect(accepts()).toEqual([]);
  });
});

describe("a join send (code review AG-2)", () => {
  it.each([
    ["the owner", true, 1],
    ["a co-member", false, 0],
  ] as const)(
    "a join send from %s fires the joined chat's one wake only when the owner sent it",
    async (_who, owner, turns) => {
      world = await setupShareFilesWorld({ role: "member", memberCount: 2 });
      // No first copy yet, so the wake has something to do (join-wake.ts skips it otherwise).
      fs.rmSync(path.join(world.root, "docs/agreement.md"));
      await armOperatorJoinWake(world);
      const sender = listShareRoster(world.share().localId).find((row) => !row.isSelf && row.isOwner === owner);
      if (!sender) {
        throw new Error("no sender");
      }
      const announced = memberAnnouncement(world, { reason: "join" });
      const answer = await receiveShareSend({ share: world.share(), sender, body: announced.body });
      if (answer.ok) {
        landAcceptedSet(world, announced.setId, announced.content);
        await settleInboundShareSet(announced.setId);
      } else {
        expect(answer).toEqual({ ok: false, reason: "bad_body" });
      }
      const wakes = world.effects.turns.filter(
        (turn) => (turn.input as { type?: string } | undefined)?.type === "share-wake",
      );
      expect(wakes).toHaveLength(turns);
    },
  );
});

describe("a send that goes no further lets go of its set id (the Opus review of the live fixes, R4)", () => {
  it("a second announcement of a held set under another send id is refused, keeps no set id, and the set settles the send it belongs to", async () => {
    world = await setupShareFilesWorld();
    const first = memberAnnouncement(world);
    expect(await receiveShareSend({ share: world.share(), sender: member(), body: first.body })).toMatchObject({
      ok: true,
    });
    // The same offer again under a new send id: the component refuses a held set to another destination.
    const second = { ...first.body, sendId: randomUUID() };
    expect(await receiveShareSend({ share: world.share(), sender: member(), body: second })).toEqual({
      ok: false,
      reason: "invalid_offer",
    });
    const rowOf = (sendId: unknown) => listShareSendRows(world.share().localId).find((row) => row.sendId === sendId);
    expect(rowOf(second.sendId)).toMatchObject({ state: "failed", setId: null });
    expect(receivedSendBySet(world.share().localId, first.setId)?.sendId).toBe(first.body.sendId);
    landAcceptedSet(world, first.setId, first.content);
    await settleInboundShareSet(first.setId);
    expect(rowOf(first.body.sendId)).toMatchObject({ state: "arrived", setId: first.setId });
  });

  it("a refused or failed send that kept a set id never answers for that set in place of the live one", async () => {
    world = await setupShareFilesWorld();
    const setId = "e".repeat(64);
    const send = (sendId: string, filename: string) => ({
      shareLocalId: world.share().localId,
      sendId,
      senderParticipantId: MEMBER_ID,
      filename,
      note: "",
      details: null,
      sha256: sha256(filename),
      builtOnSha256: null,
      size: 1,
      mediaType: null,
      reason: "send" as const,
      setId,
      state: "announced" as const,
      now: T0,
    });
    // The dead row first, and with the name that sorts first, as a row written before this rule could be.
    const dead = randomUUID();
    const live = randomUUID();
    await insertReceivedSend(send(dead, "0.md"));
    await updateShareSend(
      { shareLocalId: world.share().localId, senderParticipantId: MEMBER_ID, sendId: dead },
      { state: "failed", stateReason: "invalid_offer" },
      T0,
    );
    await insertReceivedSend(send(live, "agreement.md"));
    await updateShareSend(
      { shareLocalId: world.share().localId, senderParticipantId: MEMBER_ID, sendId: live },
      { state: "fetching" },
      T0,
    );
    expect(receivedSendBySet(world.share().localId, setId)?.sendId).toBe(live);
  });
});
