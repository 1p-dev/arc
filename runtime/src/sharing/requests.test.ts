import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, createA2aTestKeys, type A2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import { loadA2aInstanceIdentity } from "../a2a/identity.js";
import { askOperator, cancelOperatorRequestByDedupeKey } from "../channels/operator/registry.js";
import { answerPendingShareRequest } from "./answer.js";
import { setShareTransportForTests } from "./client.js";
import { settleShareDeliveries } from "./deliveries.js";
import { mintShareLinkDigest, deriveShareToken } from "./link.js";
import { setShareNoticeDepsForTests } from "./notices.js";
import { receiveShareAsk } from "./requests.js";
import { ownerShareRow, rosterRow, shareUuid } from "./sharing.test-helpers.js";
import { listShareRequests } from "./store-requests.js";
import { bumpRosterNumberInTransaction, listShareRoster } from "./store-roster.js";
import { getShareByLocalId, insertShare, runShareTransaction } from "./store.js";
import { runShareSweep } from "./sweep.js";
import { SHARE_MAX_MEMBERS } from "./types.js";
import { shareRequestView } from "./views.js";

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

let env: A2aTestEnvironment;
let calls: string[];
let answerFor: (url: string) => Response;

beforeEach(() => {
  env = createA2aTestEnvironment("sharing-requests-");
  process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = "https://owner.example";
  calls = [];
  answerFor = () => new Response(JSON.stringify({ v: 1, ok: true, accepted: 1_000 }), { status: 200 });
  setShareTransportForTests(async ({ url }) => {
    calls.push(url);
    return answerFor(url);
  });
  vi.mocked(askOperator).mockClear();
  vi.mocked(cancelOperatorRequestByDedupeKey).mockClear();
});

afterEach(() => {
  setShareTransportForTests(undefined);
  setShareNoticeDepsForTests(null);
  delete process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
  env.dispose();
});

async function ownedShare(members = 0) {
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
  const roster = [
    rosterRow({
      participantId: ownerPid,
      keyId: identity.identity.keyId,
      publicKey: identity.identity.publicKey,
      isOwner: true,
      isSelf: true,
    }),
    ...Array.from({ length: members }, () => rosterRow({ address: "https://old-member.example" })),
  ];
  await insertShare({ ...row, linkDigest: mintShareLinkDigest(row.shareId, 0) }, roster);
  if (members > 0) {
    // The members already there hold the share's roster, as members do once they joined: a member that
    // never acked is a newcomer still owed its first roster (the share-mesh e2e's F6), not an old member.
    await runShareTransaction((database) => {
      bumpRosterNumberInTransaction(database, row.localId, 0);
      database
        .prepare("UPDATE share_roster SET acked_roster_number = 1 WHERE share_local_id = ? AND is_self = 0")
        .run(row.localId);
    });
  }
  return { share: row, token: deriveShareToken(row.shareId, 0) ?? "" }; // secret-scan-ok: derived in the test, not a literal
}

async function askAs(token: string, address = "https://joiner.example") {
  const keys = createA2aTestKeys();
  const outcome = await receiveShareAsk({
    token,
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
  return { keys, requestId: outcome.requestId };
}

describe("join requests ring once per share", () => {
  it("raises one operator request for five asks on one share within a minute", async () => {
    const { token } = await ownedShare();
    for (let index = 0; index < 5; index += 1) {
      await askAs(token);
    }
    await vi.waitFor(() => expect(vi.mocked(askOperator)).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(vi.mocked(askOperator)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(askOperator).mock.calls[0]?.[0]).toMatchObject({ expectReply: false });
  });

  it("names the asker's host on the card", async () => {
    const { share, token } = await ownedShare();
    await askAs(token, "https://victim.example");
    const owned = getShareByLocalId(share.localId);
    const [request] = listShareRequests({ shareLocalId: share.localId });
    if (!owned || !request) {
      throw new Error("missing");
    }
    expect(shareRequestView(owned, request)).toMatchObject({ host: "victim.example", avatarUrl: null });
  });

  it("names the asker's port beside the host, so another port on a known host is visible (Fable review, LAN-2)", async () => {
    const { share, token } = await ownedShare();
    await askAs(token, "https://victim.example:5001");
    const owned = getShareByLocalId(share.localId);
    const [request] = listShareRequests({ shareLocalId: share.localId });
    if (!owned || !request) {
      throw new Error("missing");
    }
    expect(shareRequestView(owned, request)).toMatchObject({ host: "victim.example:5001" });
  });
});

describe("a member is another instance, never this one (Fable review of the LAN reach, LAN-2)", () => {
  it("an ask naming this instance's own host is refused before a row", async () => {
    const { share, token } = await ownedShare();
    const ask = (askToken: string, address: string) => {
      const keys = createA2aTestKeys();
      return receiveShareAsk({
        token: askToken,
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
    };
    // This instance is https://owner.example (beforeEach): its host on any port, and the origin itself.
    for (const address of ["https://owner.example:5001", "https://owner.example", "https://OWNER.example.:8443"]) {
      await expect(ask(token, address), address).resolves.toEqual({ kind: "refused", reason: "bad_address" });
      // The same answer for a token that names nothing: the refusal says nothing about the link.
      await expect(ask("x".repeat(43), address), address).resolves.toEqual({ kind: "refused", reason: "bad_address" });
    }
    expect(listShareRequests({ shareLocalId: share.localId })).toEqual([]);
    expect(vi.mocked(askOperator)).not.toHaveBeenCalled();
    // A host that merely starts with this one's name is another instance.
    await expect(ask(token, "https://owner.example.net:5001")).resolves.toMatchObject({ kind: "real" });
    expect(listShareRequests({ shareLocalId: share.localId })).toHaveLength(1);
  });
});

describe("approval", () => {
  it("puts exactly one member on the roster and makes its one outbound call to the roster address", async () => {
    const { share, token } = await ownedShare();
    const { keys, requestId } = await askAs(token);
    expect(calls).toEqual([]);
    const answered = await answerPendingShareRequest({ requestId, answer: "approve", now: Date.now() });
    expect(answered.ok).toBe(true);
    await settleShareDeliveries();
    const roster = listShareRoster(share.localId);
    expect(roster.filter((member) => member.keyId === keys.keyId)).toHaveLength(1);
    expect(calls).toEqual([`https://joiner.example/__a2a__/shares/${share.shareId}/roster`]);
    expect(getShareByLocalId(share.localId)?.rosterNumber).toBe(1);
  });

  it("takes the bell down once nothing is pending", async () => {
    const { token } = await ownedShare();
    const one = await askAs(token);
    const two = await askAs(token);
    await answerPendingShareRequest({ requestId: one.requestId, answer: "refuse", now: Date.now() });
    expect(vi.mocked(cancelOperatorRequestByDedupeKey)).not.toHaveBeenCalled();
    await answerPendingShareRequest({ requestId: two.requestId, answer: "approve", now: Date.now() });
    expect(vi.mocked(cancelOperatorRequestByDedupeKey)).toHaveBeenCalledTimes(1);
  });

  it("refuses the 51st approval and the roster number does not move", async () => {
    const { share, token } = await ownedShare(SHARE_MAX_MEMBERS - 1);
    const { requestId } = await askAs(token);
    const before = getShareByLocalId(share.localId)?.rosterNumber;
    expect(await answerPendingShareRequest({ requestId, answer: "approve", now: Date.now() })).toMatchObject({
      ok: false,
      code: "roster_full",
    });
    expect(getShareByLocalId(share.localId)?.rosterNumber).toBe(before);
  });

  it("tells the others of a new member only after its first ack", async () => {
    const { token } = await ownedShare(1);
    const { requestId } = await askAs(token);
    answerFor = (url) =>
      url.startsWith("https://joiner.example")
        ? new Response(JSON.stringify({ error: "unreachable" }), { status: 503 })
        : new Response(JSON.stringify({ v: 1, ok: true, accepted: 1_000 }), { status: 200 });
    await answerPendingShareRequest({ requestId, answer: "approve", now: Date.now() });
    await settleShareDeliveries();
    expect(calls.filter((url) => url.startsWith("https://old-member.example"))).toEqual([]);

    answerFor = () => new Response(JSON.stringify({ v: 1, ok: true, accepted: 1_000 }), { status: 200 });
    await runShareSweep(Date.now() + 60 * 60 * 1000);
    expect(calls.filter((url) => url.startsWith("https://old-member.example"))).toHaveLength(1);
  });

  it("says at approval whether the member was reached, and writes the joined line only at its first ack (O1)", async () => {
    const notices: Array<{ event: unknown; reason?: unknown }> = [];
    const note = (input: { type: string; data?: Record<string, unknown> }) => {
      if (input.type === "share-notice") {
        notices.push({ event: input.data?.event, reason: input.data?.reason });
      }
    };
    // A line joins the running turn, or is written into the chat when the turn has no room for it: both are read.
    setShareNoticeDepsForTests({
      resolveSessionId: (sessionKey) => ({ sessionId: "owner-session", canonicalKey: sessionKey }),
      steer: (_sessionId, input) => {
        note(input);
        return true;
      },
      append: async (input) => {
        note(input);
        return { ok: true };
      },
    });
    const { token } = await ownedShare();
    const { requestId } = await askAs(token);
    answerFor = () => new Response(JSON.stringify({ error: "unreachable" }), { status: 503 });
    await answerPendingShareRequest({ requestId, answer: "approve", now: Date.now() });
    await settleShareDeliveries();
    expect(notices).toEqual([{ event: "member-approved", reason: expect.stringContaining("not been reached") }]);

    answerFor = () => new Response(JSON.stringify({ v: 1, ok: true, accepted: 1_000 }), { status: 200 });
    await runShareSweep(Date.now() + 60 * 60 * 1000);
    expect(notices.map((notice) => notice.event)).toEqual(["member-approved", "member-joined"]);
  });

  it("refuses an answer to a request already answered", async () => {
    const { token } = await ownedShare();
    const { requestId } = await askAs(token);
    await answerPendingShareRequest({ requestId, answer: "refuse", now: Date.now() });
    expect(await answerPendingShareRequest({ requestId, answer: "approve", now: Date.now() })).toMatchObject({
      ok: false,
      code: "request_answered",
    });
    expect(
      await answerPendingShareRequest({ requestId: shareUuid(), answer: "approve", now: Date.now() }),
    ).toMatchObject({
      ok: false,
      code: "request_not_found",
    });
  });
});

describe("a refusal is best effort", () => {
  it("is attempted once more by the sweep, then given up and never sent again", async () => {
    const { token } = await ownedShare();
    const { requestId } = await askAs(token);
    answerFor = () => new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    await answerPendingShareRequest({ requestId, answer: "refuse", now: Date.now() });
    await settleShareDeliveries();
    expect(calls).toHaveLength(1);
    await runShareSweep(Date.now());
    expect(calls).toHaveLength(2);
    await runShareSweep(Date.now());
    expect(calls).toHaveLength(2);
  });
});
