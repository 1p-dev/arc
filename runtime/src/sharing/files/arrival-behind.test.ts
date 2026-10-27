/**
 * A send built on an earlier send this side received and has not taken in
 * read "both sides changed it" when only the sender had (the third live
 * journey, O6, engram/inbox/2026-10-27-sharing-live-journey-3.md: the owner's
 * copy was still the original when the member's second send arrived). When
 * the copy is unchanged since it was last in step and the built-on hash is a
 * send received here, the words say the copy is behind by more than one send
 * and where the earlier one is, and that one's file is kept for the agent to
 * read. D17's word stays `diverged`, and a real two-sided change still reads
 * as one.
 */

import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getShareSend, markShareSendsSeen } from "../sends.js";
import { setShareDocumentBase } from "../store-documents.js";
import { getShareRosterMember } from "../store-roster.js";
import { settleInboundShareSet } from "./arrival-settle.js";
import { receiveShareSend } from "./arrival.js";
import {
  MEMBER_ID,
  landAcceptedSet,
  memberAnnouncement,
  setupShareFilesWorld,
  sha256,
  T0,
  type ShareFilesWorld,
} from "./share-files.test-helpers.js";

const V1 = "clause one\n";
const V2 = "clause one\nclause two\n";
const V3 = "clause one\nclause two\nclause three\n";

let world: ShareFilesWorld;

afterEach(() => {
  world?.dispose();
});

/** A member's send of `content` built on `builtOn` arrives, lands and settles; answers its send id. */
async function sendArrives(content: string, builtOn: string): Promise<string> {
  const sender = getShareRosterMember(world.share().localId, MEMBER_ID);
  if (!sender) {
    throw new Error("no member");
  }
  const announced = memberAnnouncement(world, { content, builtOnSha256: sha256(builtOn) });
  const answer = await receiveShareSend({ share: world.share(), sender, body: announced.body });
  if (!answer.ok) {
    throw new Error(`refused: ${answer.reason}`);
  }
  landAcceptedSet(world, announced.setId, content);
  await settleInboundShareSet(announced.setId);
  return announced.body.sendId as string;
}

/** The owner's copy is the original and in step with it; the member sends v2, a turn looks and takes nothing in. */
async function firstSendSeenNotTakenIn(): Promise<{ firstSendId: string; firstPath: string }> {
  world = await setupShareFilesWorld();
  await setShareDocumentBase(world.share().localId, "agreement.md", sha256(V1), T0);
  const firstSendId = await sendArrives(V2, V1);
  await markShareSendsSeen([world.share().localId], T0 + 1, T0 + 1);
  const first = getShareSend(world.share().localId, MEMBER_ID, firstSendId);
  if (!first?.incomingPath) {
    throw new Error("the first send did not land");
  }
  return { firstSendId, firstPath: first.incomingPath };
}

function arrivedEntries(): Array<{ text: string; data: { sync?: string; sendId?: string } }> {
  return world.effects.entries
    .filter((entry) => (entry.data as { event?: string }).event === "arrived")
    .map((entry) => ({ text: String(entry.text), data: entry.data as { sync?: string; sendId?: string } }));
}

describe("a send built on an earlier send not taken in reads behind by more than one send (the third live journey, O6)", () => {
  it("with the copy unchanged since it was last in step, the words name the earlier send and where it is, and its file stays", async () => {
    const { firstSendId, firstPath } = await firstSendSeenNotTakenIn();
    const secondSendId = await sendArrives(V3, V2);

    const second = arrivedEntries().find((entry) => entry.data.sendId === secondSendId);
    expect(second?.data.sync).toBe("diverged");
    expect(second?.text).toContain(
      `this send was built on an earlier send you received and have not taken in (send ${firstSendId}, at ${JSON.stringify(firstPath)}): your copy is behind by more than one send`,
    );
    expect(second?.text).not.toContain("both sides changed it");
    // The earlier file is still where the words say, though a turn has seen it.
    expect(getShareSend(world.share().localId, MEMBER_ID, firstSendId)?.incomingPath).toBe(firstPath);
    expect(fs.readFileSync(path.join(world.root, firstPath), "utf8")).toBe(V2);
  });

  it("a copy changed since it was last in step is a real two-sided change: it still reads diverged, both sides changed it", async () => {
    await firstSendSeenNotTakenIn();
    world.writeFile("docs/agreement.md", "clause one, as the owner edited it\n");
    const secondSendId = await sendArrives(V3, V2);

    const second = arrivedEntries().find((entry) => entry.data.sendId === secondSendId);
    expect(second?.data.sync).toBe("diverged");
    expect(second?.text).toContain("both sides changed it");
    expect(second?.text).not.toContain("behind by more than one send");
  });

  it("a send built on bytes this side never received still reads diverged, both sides changed it", async () => {
    world = await setupShareFilesWorld();
    await setShareDocumentBase(world.share().localId, "agreement.md", sha256(V1), T0);
    const sendId = await sendArrives(V3, "bytes from another member this side never had\n");

    const entry = arrivedEntries().find((candidate) => candidate.data.sendId === sendId);
    expect(entry?.data.sync).toBe("diverged");
    expect(entry?.text).toContain("both sides changed it");
    expect(entry?.text).not.toContain("behind by more than one send");
  });
});
