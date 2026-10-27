import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import { loadA2aInstanceIdentity } from "../a2a/identity.js";
import { setShareTransportForTests } from "./client.js";
import { settleShareDeliveries } from "./deliveries.js";
import { closeOwnedShare } from "./membership.js";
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
let closedAnswer: string | null;

beforeEach(() => {
  env = createA2aTestEnvironment("sharing-sweep-");
  calls = [];
  reachable = false;
  closedAnswer = null;
  setShareTransportForTests(async ({ url }) => {
    calls.push(url);
    if (closedAnswer) {
      return new Response(JSON.stringify({ error: closedAnswer }), { status: 403 });
    }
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

describe("the sweep counts a push that missed apart from one that reached (the second live journey, O3)", () => {
  it("a member answering 500 is counted missed, never pushed; the same member answering is counted reached", async () => {
    await ownedWithOwedMember();
    setShareTransportForTests(async ({ url }) => {
      calls.push(url);
      return reachable
        ? new Response(JSON.stringify({ v: 1, ok: true, accepted: 1_000 }), { status: 200 })
        : new Response(JSON.stringify({ error: "internal" }), { status: 500 });
    });
    expect(await runShareSweep(1)).toMatchObject({ rosters: { reached: 0, missed: 1, givenUp: 0 } });
    reachable = true;
    expect(await runShareSweep(8 * DAY)).toMatchObject({ rosters: { reached: 1, missed: 0, givenUp: 0 } });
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

describe("a closed share's final roster is not owed for ever (security code review S2)", () => {
  async function closedWithOwedMember(state: "ended" | "expired") {
    const { row, memberPid } = await ownedWithOwedMember();
    const share = getShareByLocalId(row.localId);
    if (!share) {
      throw new Error("no share");
    }
    await closeOwnedShare(share, state, "operator", 1);
    // The final roster goes out on the detached sender (LOG.md 2026-10-26 22:50, rule three).
    await settleShareDeliveries();
    return { row, memberPid };
  }

  const owed = (localId: string, participantId: string) =>
    listShareRoster(localId).find((member) => member.participantId === participantId);

  it.each(["ended", "expired"] as const)(
    "an %s share's final roster to an unreachable member is given up after seven days and never sent again",
    async (state) => {
      const { row, memberPid } = await closedWithOwedMember(state);
      expect(calls).toHaveLength(1);
      for (let day = 1; day <= 8; day += 1) {
        await runShareSweep(day * DAY);
      }
      const afterDay8 = calls.length;
      expect(afterDay8).toBeGreaterThan(1);
      expect(owed(row.localId, memberPid)?.nextPushAt).toBeNull();
      for (let day = 9; day <= 40; day += 1) {
        await runShareSweep(day * DAY);
      }
      expect(calls).toHaveLength(afterDay8);
      expect(owed(row.localId, memberPid)?.nextPushAt).toBeNull();
    },
  );

  it.each(["share_ended", "share_expired"])(
    "a member answering %s to the final roster is settled on that answer",
    async (answer) => {
      closedAnswer = answer;
      const { row, memberPid } = await closedWithOwedMember("ended");
      expect(calls).toHaveLength(1);
      expect(owed(row.localId, memberPid)?.nextPushAt).toBeNull();
      await runShareSweep(DAY);
      await runShareSweep(2 * DAY);
      expect(calls).toHaveLength(1);
    },
  );

  it.each(["share_ended", "share_expired"])(
    "a closed share's push the first try missed, answered %s on the sweep's try, is counted given up, never missed (the Opus review of the live fixes, R3)",
    async (answer) => {
      const { row, memberPid } = await closedWithOwedMember("ended");
      expect(calls).toHaveLength(1);
      expect(owed(row.localId, memberPid)?.nextPushAt).not.toBeNull();
      closedAnswer = answer;
      expect(await runShareSweep(DAY)).toMatchObject({ rosters: { reached: 0, missed: 0, givenUp: 1 } });
      expect(owed(row.localId, memberPid)?.nextPushAt).toBeNull();
    },
  );

  it("still owes a live share's roster to a member answering share_ended (finding 3 stands)", async () => {
    closedAnswer = "share_ended";
    const { row, memberPid } = await ownedWithOwedMember();
    await runShareSweep(1);
    expect(calls).toHaveLength(1);
    expect(owed(row.localId, memberPid)?.nextPushAt).not.toBeNull();
  });
});
