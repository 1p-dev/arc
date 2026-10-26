import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import {
  lastSentSend,
  openInboundSends,
  shareIncomingBytes,
  supersededIncoming,
  unseenEntriesFor,
} from "./files/sends-queries.js";
import { getShareSend, insertReceivedSend, insertSentSend, markShareSendsSeen, updateShareSend } from "./sends.js";
import { ownerShareRow, shareUuid } from "./sharing.test-helpers.js";
import { insertShare } from "./store.js";

let env: A2aTestEnvironment;
let shareLocalId: string;
const SENDER = "22222222-2222-4222-8222-222222222222";
const SELF = "00000000-0000-4000-8000-00000000000a";

beforeEach(async () => {
  env = createA2aTestEnvironment("sharing-sends-");
  const row = ownerShareRow();
  shareLocalId = row.localId;
  await insertShare(row);
});

afterEach(() => {
  env.dispose();
});

function received(overrides: Record<string, unknown> = {}) {
  return {
    shareLocalId,
    sendId: shareUuid(),
    senderParticipantId: SENDER,
    filename: "agreement.md",
    note: "",
    details: null,
    sha256: "a".repeat(64),
    builtOnSha256: null,
    size: 100,
    mediaType: null,
    reason: "send" as const,
    state: "announced" as const,
    now: 1_000,
    ...overrides,
  };
}

describe("share sends", () => {
  it("a held (sender, send id) announced again with another hash is refused send_conflict and the first row is unchanged", async () => {
    const first = received();
    expect(await insertReceivedSend(first)).toMatchObject({ ok: true, inserted: true });
    expect(await insertReceivedSend({ ...first, sha256: "b".repeat(64) })).toEqual({
      ok: false,
      code: "send_conflict",
    });
    expect(getShareSend(shareLocalId, SENDER, first.sendId)?.sha256).toBe("a".repeat(64));
  });

  it("the same announcement again is the same send, not a second row", async () => {
    const first = received();
    await insertReceivedSend(first);
    expect(await insertReceivedSend(first)).toMatchObject({ ok: true, inserted: false });
  });

  it("a send id is never reused: a second sent row with one id fails", async () => {
    const sendId = shareUuid();
    const sent = { ...received({ sendId, senderParticipantId: SELF }), state: "sent" as const };
    await insertSentSend(sent);
    await expect(insertSentSend(sent)).rejects.toThrow();
  });

  it("the last sent send is the newest this side made, never a fetch answer", async () => {
    await insertSentSend({ ...received({ senderParticipantId: SELF, sha256: "1".repeat(64), now: 1 }), state: "sent" });
    await insertSentSend({ ...received({ senderParticipantId: SELF, sha256: "2".repeat(64), now: 2 }), state: "sent" });
    await insertSentSend({
      ...received({ senderParticipantId: SELF, sha256: "2".repeat(64), now: 3, reason: "fetch" }),
      state: "fetched",
    });
    expect(lastSentSend(shareLocalId, "agreement.md")?.sha256).toBe("2".repeat(64));
    expect(lastSentSend(shareLocalId, "agreement.md")?.reason).toBe("send");
  });

  it("incoming bytes and open sets count what is on its way and what landed, not what failed", async () => {
    const landing = received({ size: 10 });
    const failed = received({ size: 1_000 });
    const arrived = received({ size: 100 });
    await insertReceivedSend(landing);
    await insertReceivedSend(failed);
    await insertReceivedSend(arrived);
    await updateShareSend({ shareLocalId, senderParticipantId: SENDER, sendId: failed.sendId }, { state: "failed" }, 2);
    await updateShareSend(
      { shareLocalId, senderParticipantId: SENDER, sendId: arrived.sendId },
      { state: "arrived", incomingPath: "shared/x/incoming/y/z/agreement.md" },
      2,
    );
    expect(shareIncomingBytes(shareLocalId)).toBe(110);
    expect(openInboundSends(shareLocalId, SENDER)).toBe(1);
  });

  it("only sends a turn has seen and that are not the newest are superseded; an unseen one never is (L9)", async () => {
    const older = received({ now: 1 });
    const unseen = received({ now: 2 });
    const newest = received({ now: 3 });
    for (const send of [older, unseen, newest]) {
      await insertReceivedSend(send);
      await updateShareSend(
        { shareLocalId, senderParticipantId: SENDER, sendId: send.sendId },
        {
          state: "arrived",
          incomingPath: `shared/x/incoming/y/${send.sendId}/agreement.md`,
          waiting: true,
          entryWritten: true,
        },
        4,
      );
    }
    expect(unseenEntriesFor(shareLocalId, SENDER, "agreement.md")).toBe(3);
    await updateShareSend({ shareLocalId, senderParticipantId: SENDER, sendId: older.sendId }, { waiting: false }, 5);
    expect(supersededIncoming(shareLocalId, SENDER, "agreement.md", newest.sendId).map((s) => s.sendId)).toEqual([
      older.sendId,
    ]);
    expect(await markShareSendsSeen([shareLocalId], 10, 11)).toBe(2);
    expect(unseenEntriesFor(shareLocalId, SENDER, "agreement.md")).toBe(0);
  });
});
