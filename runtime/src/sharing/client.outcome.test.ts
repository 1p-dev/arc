/**
 * How `postSignedShareJson` tells `unreachable` (nothing ever left this
 * instance) from `unconfirmed` (the request may have left, no answer came back),
 * and that every existing caller reading `status: null` keeps working on
 * `unconfirmed`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import { loadA2aInstanceIdentity } from "../a2a/identity.js";
import { A2A_TWO_INSTANCE_TEST_ENV } from "../a2a/two-instance-test-mode.js";
import { TimeoutError } from "../infra/timeout.js";
import {
  announceToMembers,
  postShareVerb,
  postSignedShareJson,
  setShareGuardStubsForTests,
  setShareTransportForTests,
} from "./client.js";
import { askToJoinShare } from "./join.js";
import { deliverOwedLeave, deliverShareRefusal } from "./owed-tells.js";
import { pushRosterTo } from "./roster-push.js";
import { memberShareRow, ownerShareRow, rosterRow, shareUuid } from "./sharing.test-helpers.js";
import {
  answerShareRequestInTransaction,
  getShareRequest,
  insertPendingShareRequestInTransaction,
} from "./store-requests.js";
import { getShareRosterMember, listShareRoster } from "./store-roster.js";
import { getShareByLocalId, insertShare, runShareTransaction } from "./store.js";

vi.mock("./agent.js", () => ({
  resolveShareAgent: vi.fn((agentId: string | null) =>
    agentId ? { ok: true, agentId, workspaceId: "ws-agent" } : { ok: false, code: "agent_not_eligible", message: "no" },
  ),
}));

let env: A2aTestEnvironment;

function errorWithCode(code: string, message = `failed ${code}`): Error {
  return Object.assign(new Error(message), { code });
}

function fetchFailed(cause: unknown): TypeError {
  return new TypeError("fetch failed", { cause });
}

async function ownedShareWith(address = "https://member.example") {
  const identity = loadA2aInstanceIdentity();
  if (!identity.ok) {
    throw new Error("no identity");
  }
  const ownerPid = shareUuid();
  const member = rosterRow({ address });
  const row = ownerShareRow({
    ownerKeyId: identity.identity.keyId,
    ownerPublicKey: identity.identity.publicKey,
    ownerParticipantId: ownerPid,
    selfParticipantId: ownerPid,
  });
  await insertShare(row, [
    rosterRow({
      participantId: ownerPid,
      keyId: identity.identity.keyId,
      publicKey: identity.identity.publicKey,
      isOwner: true,
      isSelf: true,
    }),
    member,
  ]);
  const share = getShareByLocalId(row.localId);
  const storedMember = getShareRosterMember(row.localId, member.participantId);
  if (!share || !storedMember) {
    throw new Error("missing share or member");
  }
  return { share, member: storedMember };
}

beforeEach(() => {
  env = createA2aTestEnvironment("sharing-client-outcome-");
  vi.stubEnv(A2A_TWO_INSTANCE_TEST_ENV, "");
  process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = "https://me.example";
});

afterEach(() => {
  setShareGuardStubsForTests(undefined);
  setShareTransportForTests(undefined);
  vi.unstubAllEnvs();
  delete process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
  env.dispose();
});

describe("postSignedShareJson tells unreachable from unconfirmed through the real outbound guard", () => {
  it("reports a refused address as unreachable", async () => {
    setShareGuardStubsForTests({
      lookupFn: (async () => [{ address: "127.0.0.1", family: 4 }]) as never,
      fetchImpl: (async () => {
        throw new Error("must not reach socket");
      }) as typeof fetch,
    });
    const { share, member } = await ownedShareWith("https://127.0.0.1");
    await expect(postShareVerb(share.localId, member.participantId, "message", { v: 1 })).resolves.toEqual({
      ok: false,
      status: null,
      reason: "unreachable",
    });
  });

  it.each(["ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "EAI_NODATA"])(
    "reports DNS failure %s as unreachable",
    async (code) => {
      setShareGuardStubsForTests({
        lookupFn: (async () => {
          throw errorWithCode(code);
        }) as never,
        fetchImpl: (async () => {
          throw new Error("must not reach socket");
        }) as typeof fetch,
      });
      const { share, member } = await ownedShareWith();
      await expect(postShareVerb(share.localId, member.participantId, "message", { v: 1 })).resolves.toEqual({
        ok: false,
        status: null,
        reason: "unreachable",
      });
    },
  );

  it.each<[string, unknown]>([
    ["direct ECONNREFUSED", errorWithCode("ECONNREFUSED")],
    ["fetch failed caused by ECONNREFUSED", fetchFailed(errorWithCode("ECONNREFUSED"))],
    ["fetch failed caused by UND_ERR_CONNECT_TIMEOUT", fetchFailed(errorWithCode("UND_ERR_CONNECT_TIMEOUT"))],
    [
      "Happy Eyeballs AggregateError where every attempt was refused",
      fetchFailed(new AggregateError([errorWithCode("ECONNREFUSED"), errorWithCode("ECONNREFUSED")], "refused")),
    ],
  ])("reports %s as unreachable", async (_label, failure) => {
    let fetchCalls = 0;
    setShareGuardStubsForTests({
      lookupFn: (async () => [{ address: "93.184.216.34", family: 4 }]) as never,
      fetchImpl: (async () => {
        fetchCalls += 1;
        throw failure;
      }) as typeof fetch,
    });
    const { share, member } = await ownedShareWith();
    await expect(postShareVerb(share.localId, member.participantId, "message", { v: 1 })).resolves.toEqual({
      ok: false,
      status: null,
      reason: "unreachable",
    });
    expect(fetchCalls).toBe(1);
  });

  it.each<[string, unknown]>([
    ["deadline TimeoutError", new TimeoutError("fetch member.example", 30_000)],
    ["DOMException TimeoutError", new DOMException("The operation timed out.", "TimeoutError")],
    ["DOMException AbortError", new DOMException("The operation was aborted.", "AbortError")],
    ["UND_ERR_HEADERS_TIMEOUT", fetchFailed(errorWithCode("UND_ERR_HEADERS_TIMEOUT"))],
    ["UND_ERR_BODY_TIMEOUT", fetchFailed(errorWithCode("UND_ERR_BODY_TIMEOUT"))],
    ["UND_ERR_SOCKET", fetchFailed(errorWithCode("UND_ERR_SOCKET"))],
    ["ECONNRESET", fetchFailed(errorWithCode("ECONNRESET"))],
    ["ETIMEDOUT", fetchFailed(errorWithCode("ETIMEDOUT"))],
    [
      "mixed AggregateError with one timeout",
      fetchFailed(
        new AggregateError([errorWithCode("ECONNREFUSED"), new TimeoutError("fetch member.example", 30_000)], "mixed"),
      ),
    ],
    ["unknown error without a code", new Error("something broke after send")],
  ])("reports %s as unconfirmed", async (_label, failure) => {
    let fetchCalls = 0;
    setShareGuardStubsForTests({
      lookupFn: (async () => [{ address: "93.184.216.34", family: 4 }]) as never,
      fetchImpl: (async () => {
        fetchCalls += 1;
        throw failure;
      }) as typeof fetch,
    });
    const { share, member } = await ownedShareWith();
    await expect(postShareVerb(share.localId, member.participantId, "message", { v: 1 })).resolves.toEqual({
      ok: false,
      status: null,
      reason: "unconfirmed",
    });
    expect(fetchCalls).toBe(1);
  });

  it("reports a real guard deadlineSignal abort as unconfirmed", async () => {
    let fetchCalls = 0;
    setShareGuardStubsForTests({
      lookupFn: (async () => [{ address: "93.184.216.34", family: 4 }]) as never,
      fetchImpl: (async (_url, init) => {
        fetchCalls += 1;
        return await new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (signal?.aborted) {
            reject(signal.reason);
            return;
          }
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }) as typeof fetch,
    });
    const result = await postSignedShareJson({
      origin: "https://member.example",
      url: "https://member.example/__a2a__/shares/00000000-0000-4000-8000-000000000001/message",
      body: { v: 1 },
      caps: { totalMs: 10, maxBytes: 1024 },
    });
    expect(result).toEqual({ ok: false, status: null, reason: "unconfirmed" });
    expect(fetchCalls).toBe(1);
  });

  it("reports a real AbortSignal.timeout reason as unconfirmed", async () => {
    let fetchCalls = 0;
    setShareGuardStubsForTests({
      lookupFn: (async () => [{ address: "93.184.216.34", family: 4 }]) as never,
      fetchImpl: (async () => {
        fetchCalls += 1;
        const signal = AbortSignal.timeout(1);
        return await new Promise<Response>((_resolve, reject) => {
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }) as typeof fetch,
    });
    const { share, member } = await ownedShareWith();
    await expect(postShareVerb(share.localId, member.participantId, "message", { v: 1 })).resolves.toEqual({
      ok: false,
      status: null,
      reason: "unconfirmed",
    });
    expect(fetchCalls).toBe(1);
  });
});

describe("existing callers keep their behavior when a call times out as unconfirmed", () => {
  beforeEach(() => {
    setShareTransportForTests(async () => {
      throw new TimeoutError("fetch member.example", 30_000);
    });
  });

  it("roster push stays missed and owed for retry", async () => {
    const { share, member } = await ownedShareWith();
    const now = 10_000;
    await expect(pushRosterTo(share, member, { now })).resolves.toBe("missed");
    const updated = getShareRosterMember(share.localId, member.participantId);
    expect(updated?.pushAttempts).toBe(1);
    expect(updated?.nextPushAt).toBeGreaterThan(now);
  });

  it("owed leave stays missed and scheduled for retry", async () => {
    const ownerPid = shareUuid();
    const now = 10_000;
    const row = memberShareRow({
      state: "left",
      ownerParticipantId: ownerPid,
      ownerAddress: "https://owner.example",
      now,
    });
    await insertShare(row, [rosterRow({ participantId: ownerPid, isOwner: true, address: "https://owner.example" })]);
    const share = getShareByLocalId(row.localId);
    if (!share) {
      throw new Error("missing share");
    }
    await expect(deliverOwedLeave(share, now)).resolves.toBe("missed");
    const updated = getShareByLocalId(row.localId);
    expect(updated?.leaveSettledAt).toBeNull();
    expect(updated?.leaveAttempts).toBe(1);
    expect(updated?.leaveNextAt).toBeGreaterThan(now);
  });

  it("owed refusal stays missed on its first attempt", async () => {
    const { share } = await ownedShareWith();
    const requestId = shareUuid();
    const now = 10_000;
    await runShareTransaction((database) => {
      insertPendingShareRequestInTransaction(database, {
        requestId,
        shareLocalId: share.localId,
        linkGeneration: 0,
        askerKeyId: "asker-key-1",
        askerPublicKey: "asker-pub-1",
        askerAddress: "https://asker.example",
        clientAddress: "203.0.113.9",
        profile: { displayName: "Jake", installation: "Horizon" },
        agent: { name: "Assistant" },
        claimedSender: null,
        now,
      });
      answerShareRequestInTransaction(database, requestId, { state: "refused", now });
    });
    const request = getShareRequest(requestId);
    if (!request) {
      throw new Error("missing request");
    }
    await expect(deliverShareRefusal(share, request, now, false)).resolves.toBe("missed");
    expect(getShareRequest(requestId)).toMatchObject({ refusalAttempts: 1, refusalSettledAt: null });
  });

  it("join ask still reports owner_unreachable", async () => {
    const link = `https://owner.example/__a2a__/join/${"T".repeat(43)}`; // secret-scan-ok: synthetic test token
    const result = await askToJoinShare({
      link,
      agentId: "general",
      askedFromSessionKey: "agent:general:dashboard:chat",
      claimedSender: null,
      profile: { displayName: "Jake", installation: "Horizon" },
      now: 10_000,
    });
    expect(result).toMatchObject({ ok: false, code: "owner_unreachable" });
  });

  it("presence announce resolves cleanly with unconfirmed without throwing", async () => {
    const { share, member } = await ownedShareWith();
    const results = await announceToMembers({
      share,
      members: listShareRoster(share.localId),
      body: { v: 1, kind: "presence", turn: "running", at: 10_000, rosterNumber: share.rosterNumber },
    });
    expect(results).toEqual([
      {
        participantId: member.participantId,
        result: { ok: false, status: null, reason: "unconfirmed" },
      },
    ]);
  });
});
