/**
 * No tool call or RPC awaits a push to another instance (private-repo/1p/shared-
 * documents/LOG.md, the ruling of 2026-10-26 22:50, rule three).
 *
 * Every case plays the other instance with a transport that never answers on
 * its own, which is what a slow or hung peer is. Each act must come back while
 * that call is still open, with what it owes recorded; the sweep then delivers
 * it once the peer answers.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, createA2aTestKeys, type A2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import { loadA2aInstanceIdentity } from "../a2a/identity.js";
import { answerPendingShareRequest } from "./answer.js";
import { setShareTransportForTests } from "./client.js";
import { settleShareDeliveries } from "./deliveries.js";
import { resetShareFilesHooksForTests, setShareFilesHooks } from "./files-hooks.js";
import { deriveShareToken, mintShareLinkDigest } from "./link.js";
import { closeOwnedShare, leaveMemberShare, removeOwnedShareMember, rotateOwnedShareLink } from "./membership.js";
import { setShareNoticeDepsForTests } from "./notices.js";
import { applyOwnedShareUpdate } from "./owner-update.js";
import { receiveShareAsk } from "./requests.js";
import { memberShareRow, ownerShareRow, rosterRow, shareUuid } from "./sharing.test-helpers.js";
import { getShareRequest } from "./store-requests.js";
import { listShareRoster } from "./store-roster.js";
import { getShareByLocalId, insertShare } from "./store.js";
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

const HOUR = 60 * 60 * 1000;
let env: A2aTestEnvironment;
/** Calls the peer has not answered yet, released by the case. */
let held: Array<{ url: string; answer: (response: Response) => void }>;
let reachable: boolean;
let calls: string[];

beforeEach(() => {
  env = createA2aTestEnvironment("sharing-deliveries-");
  process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = "https://owner.example";
  held = [];
  calls = [];
  reachable = false;
  setShareTransportForTests(async ({ url }) => {
    calls.push(url);
    if (reachable) {
      return new Response(JSON.stringify({ v: 1, ok: true, accepted: 1_000 }), { status: 200 });
    }
    return await new Promise<Response>((answer) => held.push({ url, answer }));
  });
  setShareNoticeDepsForTests({
    resolveSessionId: (sessionKey) => ({ sessionId: "owner-session", canonicalKey: sessionKey }),
    steer: () => true,
  });
});

afterEach(async () => {
  releaseHeld();
  await settleShareDeliveries();
  resetShareFilesHooksForTests();
  setShareTransportForTests(undefined);
  setShareNoticeDepsForTests(null);
  delete process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
  env.dispose();
});

function releaseHeld(): void {
  for (const call of held.splice(0)) {
    call.answer(new Response(JSON.stringify({ error: "unreachable" }), { status: 503 }));
  }
}

/** Rejects instead of hanging, so a regression fails with a reason. */
function within<T>(work: Promise<T>, ms = 2_000): Promise<T> {
  return Promise.race([
    work,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`still waiting after ${ms} ms`)), ms)),
  ]);
}

async function ownedWithMembers(count: number) {
  const identity = loadA2aInstanceIdentity();
  if (!identity.ok) {
    throw new Error("no identity");
  }
  const ownerPid = shareUuid();
  const row = ownerShareRow({
    ownerKeyId: identity.identity.keyId,
    ownerPublicKey: identity.identity.publicKey,
    ownerParticipantId: ownerPid,
    selfParticipantId: ownerPid,
  });
  const members = Array.from({ length: count }, (_, index) =>
    rosterRow({ address: `https://member-${index}.example` }),
  );
  await insertShare({ ...row, linkDigest: mintShareLinkDigest(row.shareId, 0) }, [
    rosterRow({
      participantId: ownerPid,
      keyId: identity.identity.keyId,
      publicKey: identity.identity.publicKey,
      isOwner: true,
      isSelf: true,
    }),
    ...members,
  ]);
  const share = getShareByLocalId(row.localId);
  if (!share) {
    throw new Error("no share");
  }
  return { share, members };
}

/** Every member but the owner has acked the share's current roster number. */
function everyMemberHasTheRoster(shareLocalId: string): boolean {
  const number = getShareByLocalId(shareLocalId)?.rosterNumber ?? -1;
  return listShareRoster(shareLocalId)
    .filter((member) => !member.isSelf)
    .every((member) => member.ackedRosterNumber >= number);
}

/** The peer comes back an hour later and the sweep runs. */
async function peerReturnsAndSweepRuns(): Promise<void> {
  releaseHeld();
  await settleShareDeliveries();
  reachable = true;
  await runShareSweep(Date.now() + HOUR);
}

describe("a narrowing act returns before the other instance answers, and the sweep delivers what it owes", () => {
  it("ends a share while the final roster's push is still open", async () => {
    const { share } = await ownedWithMembers(2);
    const ended = await within(closeOwnedShare(share, "ended", "agent", Date.now()));
    expect(ended).toMatchObject({ ok: true, share: { state: "ended" } });
    await vi.waitFor(() => expect(held).toHaveLength(2));
    expect(everyMemberHasTheRoster(share.localId)).toBe(false);
    await peerReturnsAndSweepRuns();
    expect(everyMemberHasTheRoster(share.localId)).toBe(true);
  });

  it("removes a member while the remaining member's push and the removed one's tell are still open", async () => {
    const { share, members } = await ownedWithMembers(2);
    const [gone, stays] = members;
    if (!gone || !stays) {
      throw new Error("no members");
    }
    const removed = await within(removeOwnedShareMember(share, gone.participantId, "agent", Date.now()));
    expect(removed).toMatchObject({ ok: true });
    await vi.waitFor(() =>
      expect(held.map((call) => new URL(call.url).host).toSorted()).toEqual(["member-0.example", "member-1.example"]),
    );
    await peerReturnsAndSweepRuns();
    expect(listShareRoster(share.localId).map((member) => member.participantId)).not.toContain(gone.participantId);
    expect(everyMemberHasTheRoster(share.localId)).toBe(true);
  });

  it("changes a share's name while the members' pushes are still open", async () => {
    const { share } = await ownedWithMembers(1);
    const updated = await within(applyOwnedShareUpdate(share, { name: "Contract" }, "agent", Date.now()));
    expect(updated).toMatchObject({ ok: true, share: { name: "Contract" } });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    await peerReturnsAndSweepRuns();
    expect(everyMemberHasTheRoster(share.localId)).toBe(true);
  });

  it("rotates the link with no call to another instance at all", async () => {
    const { share } = await ownedWithMembers(1);
    await expect(within(rotateOwnedShareLink(share, "agent", Date.now()))).resolves.toMatchObject({ ok: true });
    await settleShareDeliveries();
    expect(calls).toEqual([]);
  });

  it("leaves a share while the owner's tell is still open, and the sweep settles the leave", async () => {
    const ownerPid = shareUuid();
    const row = memberShareRow({
      state: "active",
      ownerParticipantId: ownerPid,
      localSessionKey: "agent:general:dashboard:share-chat",
    });
    await insertShare(row, [rosterRow({ participantId: ownerPid, isOwner: true, address: "https://owner.example" })]);
    const share = getShareByLocalId(row.localId);
    if (!share) {
      throw new Error("no share");
    }
    await expect(within(leaveMemberShare(share, "agent", Date.now()))).resolves.toMatchObject({
      ok: true,
      share: { state: "left" },
    });
    await vi.waitFor(() =>
      expect(held.map((call) => call.url)).toEqual([`https://owner.example/__a2a__/shares/${share.shareId}/leave`]),
    );
    expect(getShareByLocalId(row.localId)?.leaveSettledAt).toBeNull();
    await peerReturnsAndSweepRuns();
    expect(getShareByLocalId(row.localId)?.leaveSettledAt).not.toBeNull();
  });
});

/** A pending join request on a fresh owned share, from a new asker key. */
async function pendingRequest() {
  const { share } = await ownedWithMembers(0);
  const keys = createA2aTestKeys();
  const outcome = await receiveShareAsk({
    token: deriveShareToken(share.shareId, 0) ?? "", // secret-scan-ok: derived in the test, not a literal
    askerKeyId: keys.keyId,
    body: {
      v: 1,
      publicKey: keys.publicKey,
      address: "https://joiner.example",
      profile: { displayName: "Jake", installation: "Horizon" },
      agent: { name: "Mai" },
      claimedSender: null,
    },
    clientAddress: "203.0.113.9",
    now: Date.now(),
  });
  if (outcome.kind !== "real") {
    throw new Error("decoyed");
  }
  return { share, requestId: outcome.requestId };
}

describe("an answer to a join request returns before the asker's instance answers", () => {
  it("approves while the newcomer's first roster is still open, and the sweep's retry carries the welcome", async () => {
    const { share, requestId } = await pendingRequest();
    await expect(
      within(answerPendingShareRequest({ requestId, answer: "approve", now: Date.now() })),
    ).resolves.toMatchObject({ ok: true, request: { state: "approved" } });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    const bodies: unknown[] = [];
    setShareTransportForTests(async ({ url, body }) => {
      calls.push(url);
      bodies.push(body);
      return new Response(JSON.stringify({ v: 1, ok: true, accepted: 1_000 }), { status: 200 });
    });
    releaseHeld();
    await settleShareDeliveries();
    await runShareSweep(Date.now() + HOUR);
    expect(everyMemberHasTheRoster(share.localId)).toBe(true);
    // A newcomer still `asked` takes its first roster only with its welcome (verbs.ts).
    expect(bodies[0]).toMatchObject({ kind: "roster", welcome: { requestId } });
  });

  it("two approvals in a row: the second newcomer joins with its welcome on the first try, with no sweep (the share-mesh e2e)", async () => {
    const { share } = await ownedWithMembers(0);
    const ask = async (address: string) => {
      const keys = createA2aTestKeys();
      const outcome = await receiveShareAsk({
        token: deriveShareToken(share.shareId, 0) ?? "", // secret-scan-ok: derived in the test, not a literal
        askerKeyId: keys.keyId,
        body: {
          v: 1,
          publicKey: keys.publicKey,
          address,
          profile: { displayName: "Jake", installation: "Horizon" },
          agent: { name: "Mai" },
          claimedSender: null,
        },
        clientAddress: "203.0.113.9",
        now: Date.now(),
      });
      if (outcome.kind !== "real") {
        throw new Error("decoyed");
      }
      return outcome.requestId;
    };
    const first = await ask("https://joiner-b.example");
    const second = await ask("https://joiner-c.example");
    // Each joiner answers as an `asked` member does (verbs.ts): its first roster only with its welcome.
    const joined = new Set<string>();
    const refused: string[] = [];
    let releaseFirst: () => void = () => {};
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    setShareTransportForTests(async ({ url, body }) => {
      calls.push(url);
      const host = new URL(url).host;
      const welcome = (body as { welcome?: { requestId?: string } }).welcome?.requestId;
      if (host === "joiner-b.example" && !joined.has(host)) {
        await firstHeld;
      }
      if (!joined.has(host) && !welcome) {
        refused.push(host);
        return new Response(JSON.stringify({ error: "not_on_roster" }), { status: 401 });
      }
      joined.add(host);
      return new Response(JSON.stringify({ v: 1, ok: true, accepted: 1_000 }), { status: 200 });
    });
    await answerPendingShareRequest({ requestId: first, answer: "approve", now: Date.now() });
    // The first newcomer's push is open while the second is approved.
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await answerPendingShareRequest({ requestId: second, answer: "approve", now: Date.now() });
    releaseFirst();
    await settleShareDeliveries();
    expect(refused).toEqual([]);
    expect(everyMemberHasTheRoster(share.localId)).toBe(true);
  });

  it("refuses while the refusal's delivery is still open, and the sweep makes the last attempt", async () => {
    const { requestId } = await pendingRequest();
    await expect(
      within(answerPendingShareRequest({ requestId, answer: "refuse", now: Date.now() })),
    ).resolves.toMatchObject({ ok: true, request: { state: "refused" } });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    await peerReturnsAndSweepRuns();
    expect(getShareRequest(requestId)).toMatchObject({ refusalAttempts: 2 });
    expect(getShareRequest(requestId)?.refusalSettledAt).not.toBeNull();
  });
});

describe("the sweep counts refusals and leaves by how each came out, never by having been tried (the Opus review of the live fixes, R3)", () => {
  /** The peer answers every call from here on with this status. */
  function peerAnswers(status: number): void {
    releaseHeld();
    setShareTransportForTests(async ({ url }) => {
      calls.push(url);
      return status === 200
        ? new Response(JSON.stringify({ v: 1, ok: true, accepted: 1_000 }), { status })
        : new Response(JSON.stringify({ error: "internal" }), { status });
    });
  }

  async function refusedAndFirstAttemptMissed(): Promise<void> {
    const { requestId } = await pendingRequest();
    await answerPendingShareRequest({ requestId, answer: "refuse", now: Date.now() });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    releaseHeld();
    await settleShareDeliveries();
    expect(getShareRequest(requestId)).toMatchObject({ refusalAttempts: 1, refusalSettledAt: null });
  }

  it("a refusal's last attempt answered 500 is given up, not delivered", async () => {
    await refusedAndFirstAttemptMissed();
    peerAnswers(500);
    expect(await runShareSweep(Date.now() + HOUR)).toMatchObject({ refusals: { reached: 0, missed: 0, givenUp: 1 } });
  });

  it("a refusal's last attempt the asker takes is reached", async () => {
    await refusedAndFirstAttemptMissed();
    peerAnswers(200);
    expect(await runShareSweep(Date.now() + HOUR)).toMatchObject({ refusals: { reached: 1, missed: 0, givenUp: 0 } });
  });

  it("an owed leave answered 500 is missed and tried again, and reached once the owner takes it", async () => {
    const ownerPid = shareUuid();
    const row = memberShareRow({
      state: "active",
      ownerParticipantId: ownerPid,
      localSessionKey: "agent:general:dashboard:share-chat",
    });
    await insertShare(row, [rosterRow({ participantId: ownerPid, isOwner: true, address: "https://owner.example" })]);
    const share = getShareByLocalId(row.localId);
    if (!share) {
      throw new Error("no share");
    }
    const now = Date.now();
    await leaveMemberShare(share, "agent", now);
    await vi.waitFor(() => expect(held).toHaveLength(1));
    peerAnswers(500);
    await settleShareDeliveries();
    expect(await runShareSweep(now + HOUR)).toMatchObject({ leaves: { reached: 0, missed: 1, givenUp: 0 } });
    expect(getShareByLocalId(row.localId)?.leaveSettledAt).toBeNull();
    peerAnswers(200);
    expect(await runShareSweep(now + 2 * HOUR)).toMatchObject({ leaves: { reached: 1, missed: 0, givenUp: 0 } });
    expect(getShareByLocalId(row.localId)?.leaveSettledAt).not.toBeNull();
  });
});

describe("a newcomer the owner removes before reaching it is told with its welcome (the Opus review of the live fixes, R5)", () => {
  it("the removal's one tell carries the approved request's welcome and a roster that no longer names it", async () => {
    const { share, requestId } = await pendingRequest();
    await answerPendingShareRequest({ requestId, answer: "approve", now: Date.now() });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    releaseHeld();
    await settleShareDeliveries();
    const participantId = getShareRequest(requestId)?.participantId ?? "";
    expect(listShareRoster(share.localId).find((row) => row.participantId === participantId)).toMatchObject({
      ackedRosterNumber: 0,
    });
    const posted: Array<{ host: string; body: Record<string, unknown> }> = [];
    setShareTransportForTests(async ({ url, body }) => {
      posted.push({ host: new URL(url).host, body: body as Record<string, unknown> });
      return new Response(JSON.stringify({ v: 1, ok: true, accepted: 1_000 }), { status: 200 });
    });
    const current = getShareByLocalId(share.localId);
    if (!current) {
      throw new Error("no share");
    }
    expect(await removeOwnedShareMember(current, participantId, "operator", Date.now())).toMatchObject({ ok: true });
    await settleShareDeliveries();
    const tells = posted.filter((call) => call.host === "joiner.example");
    expect(tells).toHaveLength(1);
    const tell = tells[0]?.body ?? {};
    expect(tell).toMatchObject({ kind: "roster", welcome: { requestId } });
    const roster = JSON.parse((tell.roster as { body: string }).body) as {
      members: Array<{ participantId: string }>;
    };
    expect(roster.members.map((entry) => entry.participantId)).not.toContain(participantId);
  });
});

describe("a join cut short is finished from what the rows hold (the Opus review of the live fixes, R6)", () => {
  it("a newcomer whose join stopped part way stays owed, and the sweep's next push runs the join again and only then records the ack", async () => {
    const { share, requestId } = await pendingRequest();
    // The join stops where the gateway would have gone down: after the newcomer's ack, before the documents.
    const offered: string[] = [];
    let stopsHere = true;
    setShareFilesHooks({
      onShareMemberApproved: async ({ participantId }) => {
        offered.push(participantId);
        if (stopsHere) {
          stopsHere = false;
          throw new Error("the gateway stopped here");
        }
      },
    });
    reachable = true;
    await answerPendingShareRequest({ requestId, answer: "approve", now: Date.now() });
    await settleShareDeliveries();
    const participantId = getShareRequest(requestId)?.participantId ?? "";
    const newcomer = () => listShareRoster(share.localId).find((row) => row.participantId === participantId);
    expect(offered).toEqual([participantId]);
    // Not recorded: the join is not done, so the newcomer is still owed.
    expect(newcomer()).toMatchObject({ ackedRosterNumber: 0 });
    expect(newcomer()?.nextPushAt).not.toBeNull();

    await runShareSweep(Date.now() + HOUR);
    expect(offered).toEqual([participantId, participantId]);
    expect(newcomer()?.ackedRosterNumber).toBeGreaterThan(0);
    expect(newcomer()?.nextPushAt).toBeNull();

    // Done once: a later sweep owes it nothing and runs no join.
    await runShareSweep(Date.now() + 2 * HOUR);
    expect(offered).toHaveLength(2);
  });
});
