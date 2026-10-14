/**
 * The durable transfer row, against the real 1p.db.
 *
 * THE CASE THAT MATTERS MOST is the conditional claim and what a caller is
 * handed back from it. A row that did not move is not a row that moved, and
 * SQLite says so only in a change count nothing in this feature has ever read:
 * chunk B recorded that rule for chunk C, and these are the cases that make it
 * a rule rather than a note. Two arms that both want to fetch one share is not
 * hypothetical -- the boot sweep and a live notice can each start the same
 * transfer, which is the whole reason the partial is serialised as well.
 */

import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../a2a.test-helpers.js";
import {
  a2aFileTransferKey,
  claimA2aFileTransferReceipt,
  findA2aFileTransferByContent,
  getA2aFileTransfer,
  listA2aFileTransfersForContext,
  listA2aFileTransfersToResume,
  markA2aFileTransferFailed,
  markA2aFileTransferNotified,
  markA2aFileTransferReceived,
  recordA2aFileTransferOffer,
  startA2aFileTransferAttempt,
  type RecordA2aFileTransferParams,
} from "./file-transfers.js";

let env: A2aTestEnvironment;

const GRANT = "a2a_grant_one";
const SHARE = "a2a_share_one";
const DIGEST = "a".repeat(64);

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-file-transfer-store-");
  getPlayerOneDb();
});

afterEach(() => {
  env.dispose();
});

async function offer(overrides: Partial<RecordA2aFileTransferParams> = {}) {
  return await recordA2aFileTransferOffer({
    grantId: GRANT,
    contextKey: `${GRANT}:ctx-1`,
    localSessionKey: "agent:general",
    direction: "inbound",
    contentGrantId: SHARE,
    sha256: DIGEST,
    lengthBytes: 4096,
    fileName: "q3.csv",
    mediaType: "text/csv",
    uri: `https://peer.example/__files__/${SHARE}/q3.csv`,
    destinationWorkspaceId: "ws-1",
    destinationDirectory: "inbox",
    localActorAgentId: "general",
    noticeKey: "notice-1",
    now: () => 1_000,
    ...overrides,
  });
}

describe("the transfer row's identity", () => {
  it("is the connection, the share and the digest -- the partial's own three", async () => {
    const key = a2aFileTransferKey({ direction: "inbound", grantId: GRANT, contentGrantId: SHARE, sha256: DIGEST });
    expect(key).toContain(GRANT);
    expect(key).toContain(SHARE);
    expect(key).toContain(DIGEST);
    // Two connections offering one share and one digest are two transfers: the
    // share id is a string the PEER chose and nothing makes it unique across
    // connections.
    expect(
      a2aFileTransferKey({ direction: "inbound", grantId: "a2a_grant_two", contentGrantId: SHARE, sha256: DIGEST }),
    ).not.toBe(key);
    // And one connection re-offering the same bytes is one transfer.
    expect(a2aFileTransferKey({ direction: "inbound", grantId: GRANT, contentGrantId: SHARE, sha256: DIGEST })).toBe(
      key,
    );
    // And the two HALVES of one transfer are two rows, which a fixture holding
    // both sides in one process would otherwise collapse into one.
    expect(
      a2aFileTransferKey({ direction: "outbound", grantId: GRANT, contentGrantId: SHARE, sha256: DIGEST }),
    ).not.toBe(key);
  });
});

describe("recording an offer", () => {
  it("writes the row once and leaves a live transfer alone on a second offer", async () => {
    const first = await offer();
    expect(first).toMatchObject({ state: "offered", attempts: 0, noticeKey: "notice-1" });

    const claimed = await startA2aFileTransferAttempt({ transferKey: first.transferKey, now: () => 2_000 });
    expect(claimed?.state).toBe("downloading");

    // The peer resends its message, or a boot sweep meets a live notice. The
    // second offer must not walk a half-finished transfer back to `offered`,
    // nor re-point its notice sequence at a different message.
    const second = await offer({ noticeKey: "notice-2", now: () => 3_000 });
    expect(second).toMatchObject({ state: "downloading", attempts: 1, noticeKey: "notice-1" });
    expect(listA2aFileTransfersForContext(`${GRANT}:ctx-1`)).toHaveLength(1);
  });

  it("keeps everything a resume needs after a restart", async () => {
    const written = await offer();
    // Read back through a fresh query, which is what a boot does: nothing of
    // this is held in the process that recorded it.
    const reloaded = getA2aFileTransfer(written.transferKey);
    expect(reloaded).toMatchObject({
      uri: `https://peer.example/__files__/${SHARE}/q3.csv`,
      lengthBytes: 4096,
      sha256: DIGEST,
      destinationWorkspaceId: "ws-1",
      destinationDirectory: "inbox",
      localActorAgentId: "general",
      localSessionKey: "agent:general",
      fileName: "q3.csv",
    });
  });
});

describe("claiming a transfer for an attempt", () => {
  it("lets exactly one caller in, and tells the other one it did not get it", async () => {
    const written = await offer();

    const first = await startA2aFileTransferAttempt({ transferKey: written.transferKey, now: () => 2_000 });
    const second = await startA2aFileTransferAttempt({ transferKey: written.transferKey, now: () => 3_000 });

    // THE COMPARE, NOT THE STATEMENT. The second UPDATE matched no row, and the
    // only thing that says so is reading the row back and finding it did not
    // move. A caller handed a row here starts a transfer, so a caller handed one
    // wrongly starts a second one against the same partial.
    expect(first?.state).toBe("downloading");
    expect(second).toBeNull();
    expect(getA2aFileTransfer(written.transferKey)?.attempts).toBe(1);
  });

  // THE ONE THAT BITES. The case above gives its two callers different clocks,
  // which is the only arrangement the first version of the claim got right: it
  // read the row back and compared `updated_at` with the caller's own time, so
  // a loser in the SAME millisecond read a row saying `downloading` at the time
  // it had also written and believed it had won. The clock is injected, so this
  // needs no luck.
  it("lets exactly one caller in when both arrive in the same millisecond", async () => {
    const written = await offer();

    const first = await startA2aFileTransferAttempt({ transferKey: written.transferKey, now: () => 2_000 });
    const second = await startA2aFileTransferAttempt({ transferKey: written.transferKey, now: () => 2_000 });

    expect(first?.state).toBe("downloading");
    expect(second).toBeNull();
    expect(getA2aFileTransfer(written.transferKey)?.attempts).toBe(1);
  });

  it("clears the receipt stamp on a new attempt, so the new outcome owes a new receipt", async () => {
    // A failure is reported to the other chat, so a failed row carries a stamp.
    // Success supersedes failure once, which it could never do if the stamp left
    // over from the failure said a receipt had already gone.
    const written = await offer();
    await startA2aFileTransferAttempt({ transferKey: written.transferKey, now: () => 2_000 });
    await markA2aFileTransferFailed({ transferKey: written.transferKey, reason: "peer_unreachable", now: () => 3_000 });
    expect(await claimA2aFileTransferReceipt({ transferKey: written.transferKey, now: () => 4_000 })).not.toBeNull();

    const again = await startA2aFileTransferAttempt({ transferKey: written.transferKey, now: () => 5_000 });

    expect(again?.receiptAtMs).toBeUndefined();
    await markA2aFileTransferReceived({ transferKey: written.transferKey, now: () => 6_000 });
    expect(
      (await claimA2aFileTransferReceipt({ transferKey: written.transferKey, now: () => 7_000 }))?.receiptAtMs,
    ).toBe(7_000);
  });

  it("lets a failed transfer be claimed again, and counts the attempt", async () => {
    const written = await offer();
    await startA2aFileTransferAttempt({ transferKey: written.transferKey, now: () => 2_000 });
    await markA2aFileTransferFailed({
      transferKey: written.transferKey,
      reason: "peer_unreachable",
      nextAttemptAtMs: 5_000,
      now: () => 3_000,
    });

    const again = await startA2aFileTransferAttempt({ transferKey: written.transferKey, now: () => 6_000 });

    expect(again).toMatchObject({ state: "downloading", attempts: 2 });
    // The reason and the backoff are cleared by the claim: they described the
    // attempt that ended, and leaving them would make a live transfer read as a
    // failed one to anything that looked.
    expect(again?.failureReason).toBeUndefined();
    expect(again?.nextAttemptAtMs).toBeUndefined();
  });

  it("never re-opens one that arrived", async () => {
    const written = await offer();
    await startA2aFileTransferAttempt({ transferKey: written.transferKey, now: () => 2_000 });
    await markA2aFileTransferReceived({
      transferKey: written.transferKey,
      publishedPath: "inbox/q3.csv",
      now: () => 3_000,
    });

    expect(await startA2aFileTransferAttempt({ transferKey: written.transferKey, now: () => 4_000 })).toBeNull();
    // And a late failure cannot contradict it either: the file is on disk.
    await markA2aFileTransferFailed({ transferKey: written.transferKey, reason: "peer_unreachable", now: () => 5_000 });
    expect(getA2aFileTransfer(written.transferKey)).toMatchObject({
      state: "received",
      publishedPath: "inbox/q3.csv",
    });
  });
});

describe("what a boot has work to do about", () => {
  it("takes the ones that were offered or interrupted, oldest first, and stops at the cap", async () => {
    await offer({ contentGrantId: "a2a_share_a", now: () => 1_000 });
    const second = await offer({ contentGrantId: "a2a_share_b", now: () => 2_000 });
    const third = await offer({ contentGrantId: "a2a_share_c", now: () => 3_000 });
    await startA2aFileTransferAttempt({ transferKey: second.transferKey, now: () => 2_500 });
    await markA2aFileTransferReceived({ transferKey: third.transferKey, now: () => 3_500 });

    const resumable = listA2aFileTransfersToResume({ direction: "inbound", now: 10_000, limit: 10 });

    // The received one is owed nothing; the offered and the interrupted are.
    expect(resumable.map((row) => row.contentGrantId)).toEqual(["a2a_share_a", "a2a_share_b"]);
    expect(listA2aFileTransfersToResume({ direction: "inbound", now: 10_000, limit: 1 })).toHaveLength(1);
    // And the other half's rows are not this half's work.
    expect(listA2aFileTransfersToResume({ direction: "outbound", now: 10_000, limit: 10 })).toEqual([]);
  });

  it("respects a backoff that has not elapsed", async () => {
    const written = await offer();
    await startA2aFileTransferAttempt({ transferKey: written.transferKey, now: () => 2_000 });
    await markA2aFileTransferFailed({
      transferKey: written.transferKey,
      reason: "content_busy",
      nextAttemptAtMs: 9_000,
      now: () => 3_000,
    });

    // A failed row is not resumable at all by this list -- retrying a failure
    // nobody asked about is not the sweep's business -- and the backoff is kept
    // on the row for whoever does ask.
    expect(listA2aFileTransfersToResume({ direction: "inbound", now: 4_000, limit: 10 })).toEqual([]);
    expect(getA2aFileTransfer(written.transferKey)?.nextAttemptAtMs).toBe(9_000);
  });
});

describe("the receipt, which happens once", () => {
  it("is claimed by the first caller and by nobody after it", async () => {
    const written = await offer();
    await markA2aFileTransferReceived({ transferKey: written.transferKey, now: () => 2_000 });

    const first = await claimA2aFileTransferReceipt({ transferKey: written.transferKey, now: () => 3_000 });
    const second = await claimA2aFileTransferReceipt({ transferKey: written.transferKey, now: () => 4_000 });

    // A receipt re-sent after a restart, or a peer repeating one, must change
    // nothing -- and the caller learns which it was by whether it was handed a
    // row, not by asking again afterwards.
    expect(first?.receiptAtMs).toBe(3_000);
    expect(second).toBeNull();
    expect(getA2aFileTransfer(written.transferKey)?.receiptAtMs).toBe(3_000);
  });

  it("is claimed by exactly one caller when both arrive in the same millisecond", async () => {
    // The same defect as the attempt's, and the same pin: a loser that compared
    // the stamp with its own clock found them equal and sent a second receipt.
    const written = await offer();
    await markA2aFileTransferReceived({ transferKey: written.transferKey, now: () => 2_000 });

    const first = await claimA2aFileTransferReceipt({ transferKey: written.transferKey, now: () => 3_000 });
    const second = await claimA2aFileTransferReceipt({ transferKey: written.transferKey, now: () => 3_000 });

    expect(first?.receiptAtMs).toBe(3_000);
    expect(second).toBeNull();
  });

  it("is found by the pair the ruling names, on the right half", async () => {
    await offer();
    await offer({ direction: "outbound", contextKey: `${GRANT}:ctx-2`, now: () => 2_000 });

    expect(findA2aFileTransferByContent({ contentGrantId: SHARE, sha256: DIGEST, direction: "inbound" })).toMatchObject(
      { direction: "inbound" },
    );
    expect(
      findA2aFileTransferByContent({ contentGrantId: SHARE, sha256: DIGEST, direction: "outbound" }),
    ).toMatchObject({ direction: "outbound" });
    // A digest that is not this share's finds nothing, which is what makes a
    // forged receipt for a wrong sha256 change nothing.
    expect(
      findA2aFileTransferByContent({ contentGrantId: SHARE, sha256: "b".repeat(64), direction: "inbound" }),
    ).toBeNull();
  });
});

describe("what the chat was told last", () => {
  it("is remembered, which is what makes recovered sayable", async () => {
    const written = await offer();
    await startA2aFileTransferAttempt({ transferKey: written.transferKey, now: () => 2_000 });
    await markA2aFileTransferFailed({ transferKey: written.transferKey, reason: "peer_unreachable", now: () => 3_000 });
    await markA2aFileTransferNotified({ transferKey: written.transferKey, notifiedState: "failed", now: () => 3_100 });

    await startA2aFileTransferAttempt({ transferKey: written.transferKey, now: () => 4_000 });
    const arrived = await markA2aFileTransferReceived({ transferKey: written.transferKey, now: () => 5_000 });

    // The file is `received`; the CHAT last heard `failed`, and those are
    // different facts. Collapsing them would leave this transfer unable to say
    // it had recovered.
    expect(arrived).toMatchObject({ state: "received", notifiedState: "failed" });
  });
});
