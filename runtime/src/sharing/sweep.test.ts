import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import { loadA2aInstanceIdentity } from "../a2a/identity.js";
import { setShareTransportForTests } from "./client.js";
import { ownerShareRow, rosterRow, shareUuid } from "./sharing.test-helpers.js";
import { bumpRosterNumberInTransaction, listShareRoster, markRosterPushDueInTransaction } from "./store-roster.js";
import { getShareByLocalId, insertShare, runShareTransaction } from "./store.js";
import { runShareSweep } from "./sweep.js";

vi.mock("../channels/operator/registry.js", () => ({
  askOperator: vi.fn(async () => ({
    requestId: "bell",
    token: "t",
    notifiedChannels: [],
    failedChannels: [],
    deduplicated: false,
  })),
  cancelOperatorRequestByDedupeKey: vi.fn(async () => ({ ok: true })),
}));

const DAY = 24 * 60 * 60 * 1000;
let env: A2aTestEnvironment;
let calls: string[];
let reachable: boolean;

beforeEach(() => {
  env = createA2aTestEnvironment("sharing-sweep-");
  calls = [];
  reachable = false;
  setShareTransportForTests(async ({ url }) => {
    calls.push(url);
    return reachable
      ? new Response(JSON.stringify({ v: 1, ok: true, accepted: 1_000 }), { status: 200 })
      : new Response(JSON.stringify({ error: "unreachable" }), { status: 503 });
  });
});

afterEach(() => {
  setShareTransportForTests(undefined);
  env.dispose();
});

async function ownedWithOwedMember(kind: "files" | "chat" = "files", expiresAt: number | null = null) {
  const identity = loadA2aInstanceIdentity();
  if (!identity.ok) {
    throw new Error("no identity");
  }
  const ownerPid = shareUuid();
  const row = ownerShareRow({
    kind,
    ownerKeyId: identity.identity.keyId,
    ownerPublicKey: identity.identity.publicKey,
    ownerParticipantId: ownerPid,
    selfParticipantId: ownerPid,
    expiresAt,
  });
  const memberPid = shareUuid();
  await insertShare(row, [
    rosterRow({
      participantId: ownerPid,
      keyId: identity.identity.keyId,
      publicKey: identity.identity.publicKey,
      isOwner: true,
      isSelf: true,
    }),
    rosterRow({ participantId: memberPid, address: "https://member.example" }),
  ]);
  await runShareTransaction((db) => {
    bumpRosterNumberInTransaction(db, row.localId, 0);
    markRosterPushDueInTransaction(db, row.localId, memberPid, 0);
  });
  return { row, memberPid };
}

describe("owed rosters are never given up while the share lives (finding 3)", () => {
  it("still re-pushes an owed roster to a live member after seven days", async () => {
    const { row, memberPid } = await ownedWithOwedMember();
    await runShareSweep(1);
    expect(calls).toHaveLength(1);
    reachable = true;
    await runShareSweep(8 * DAY);
    expect(calls).toHaveLength(2);
    expect(listShareRoster(row.localId).find((member) => member.participantId === memberPid)?.ackedRosterNumber).toBe(
      1,
    );
  });

  it("backs owed pushes off rather than sending every sweep", async () => {
    await ownedWithOwedMember();
    await runShareSweep(1);
    await runShareSweep(2);
    await runShareSweep(3);
    expect(calls).toHaveLength(1);
    await runShareSweep(11 * 60 * 1000);
    expect(calls).toHaveLength(2);
    await runShareSweep(11 * 60 * 1000 + 1);
    expect(calls).toHaveLength(2);
  });
});

describe("expiry", () => {
  it("expires an owned files share past its expiry and pushes the final roster", async () => {
    const { row } = await ownedWithOwedMember("files", 5);
    reachable = true;
    await runShareSweep(10);
    expect(getShareByLocalId(row.localId)?.state).toBe("expired");
    expect(calls.length).toBeGreaterThanOrEqual(1);
  });

  it("expires a chat-kind share by state alone, with no roster push (U9)", async () => {
    const { row } = await ownedWithOwedMember("chat", 5);
    await runShareTransaction((db) => db.prepare("UPDATE share_roster SET next_push_at = NULL").run());
    await runShareSweep(10);
    expect(getShareByLocalId(row.localId)?.state).toBe("expired");
    expect(calls).toEqual([]);
  });
});
