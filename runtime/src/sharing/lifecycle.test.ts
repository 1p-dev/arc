import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import { loadA2aInstanceIdentity } from "../a2a/identity.js";
import { setShareTransportForTests } from "./client.js";
import { endSharesForDeletedChat, onShareAgentDeleted } from "./lifecycle.js";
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
