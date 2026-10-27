import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, createA2aTestKeys, type A2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import { loadA2aInstanceIdentity } from "../a2a/identity.js";
import { memberShareChatFor } from "./chat.js";
import { setShareTransportForTests } from "./client.js";
import { settleShareDeliveries } from "./deliveries.js";
import { resetShareFilesHooksForTests, setShareFilesHooks } from "./files-hooks.js";
import { endSharesForDeletedChat, onShareAgentDeleted } from "./lifecycle.js";
import { receiveRosterOnMember } from "./roster-receive.js";
import { buildRosterBody, signRoster } from "./roster.js";
import { memberShareRow, ownerShareRow, rosterRow, shareUuid } from "./sharing.test-helpers.js";
import { getShareByLocalId, insertShare } from "./store.js";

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
vi.mock("./chat.js", () => ({
  memberShareChatFor: vi.fn(async () => ({ sessionKey: "agent:general:dashboard:share-chat", created: true })),
}));

let env: A2aTestEnvironment;
let calls: string[];

beforeEach(() => {
  env = createA2aTestEnvironment("sharing-lifecycle-");
  calls = [];
  setShareTransportForTests(async ({ url }) => {
    calls.push(url);
    return new Response(JSON.stringify({ v: 1, ok: true }), { status: 200 });
  });
});

afterEach(() => {
  setShareTransportForTests(undefined);
  resetShareFilesHooksForTests();
  vi.mocked(memberShareChatFor).mockClear();
  env.dispose();
});

describe("shares end with the things they live in (finding 25)", () => {
  it("leaves a share the deleted agent took and tells the owner", async () => {
    const ownerPid = shareUuid();
    const row = memberShareRow({
      agentId: "mai",
      state: "active",
      ownerParticipantId: ownerPid,
      localSessionKey: "agent:mai:dashboard:share-chat",
    });
    await insertShare(row, [rosterRow({ participantId: ownerPid, isOwner: true, address: "https://owner.example" })]);
    expect(await onShareAgentDeleted({ agentId: "mai" })).toBe(1);
    await settleShareDeliveries();
    expect(getShareByLocalId(row.localId)?.state).toBe("left");
    expect(calls).toEqual([`https://owner.example/__a2a__/shares/${row.shareId}/leave`]);
  });

  it("ends the owner shares bound to a chat deleted for good, and leaves other chats' shares alone", async () => {
    const identity = loadA2aInstanceIdentity();
    if (!identity.ok) {
      throw new Error("no identity");
    }
    const owned = ownerShareRow({
      ownerKeyId: identity.identity.keyId,
      ownerPublicKey: identity.identity.publicKey,
      localSessionKey: "agent:general:dashboard:gone",
    });
    const other = ownerShareRow({ localSessionKey: "agent:general:dashboard:kept" });
    await insertShare(owned);
    await insertShare(other);
    expect(await endSharesForDeletedChat("agent:general:dashboard:gone")).toBe(1);
    expect(getShareByLocalId(owned.localId)?.state).toBe("ended");
    expect(getShareByLocalId(other.localId)?.state).toBe("active");
  });
});

describe("an ask goes with the chat it was made from (security code review S4)", () => {
  it("deleting the chat an ask was made from leaves the ask, and the owner's later welcome roster builds no chat and arms no join wake", async () => {
    const identity = loadA2aInstanceIdentity();
    if (!identity.ok) {
      throw new Error("no identity");
    }
    const owner = createA2aTestKeys();
    const ask = memberShareRow({ ownerKeyId: owner.keyId, ownerPublicKey: owner.publicKey });
    const otherAsk = memberShareRow({ askedFromSessionKey: "agent:general:dashboard:kept" });
    await insertShare(ask);
    await insertShare(otherAsk);
    expect(await endSharesForDeletedChat("agent:general:dashboard:asked-from")).toBe(1);
    expect(getShareByLocalId(ask.localId)?.state).toBe("left");
    expect(getShareByLocalId(otherAsk.localId)?.state).toBe("asked");
    // An ask the owner never answered is left with nothing sent.
    expect(calls).toEqual([]);

    const onShareJoined = vi.fn(async () => {});
    setShareFilesHooks({ onShareJoined });
    const ownerPid = shareUuid();
    const welcome = signRoster(
      buildRosterBody({
        shareId: ask.shareId,
        number: 1,
        state: "active",
        name: "Agreement",
        issuedAt: 1,
        expiresAt: null,
        ownerParticipantId: ownerPid,
        ownerKeyId: owner.keyId,
        members: [
          { ...rosterRow({ participantId: ownerPid, keyId: owner.keyId, publicKey: owner.publicKey }), isOwner: true },
          rosterRow({ keyId: identity.identity.keyId, publicKey: identity.identity.publicKey }),
        ],
        documents: [],
      }),
      owner.privateKeyPem,
    );
    const left = getShareByLocalId(ask.localId);
    if (!left) {
      throw new Error("no share");
    }
    await receiveRosterOnMember({ share: left, signed: welcome, now: 5 });
    expect(getShareByLocalId(ask.localId)?.state).toBe("left");
    expect(vi.mocked(memberShareChatFor)).not.toHaveBeenCalled();
    expect(onShareJoined).not.toHaveBeenCalled();
  });
});
