/**
 * Which addresses a share call may reach, through the REAL outbound guard
 * (private-repo/1p/plans/shared-documents/details/build-log.md, the rulings of 2026-10-26 22:50 and
 * 23:20, F1). DNS and the socket are stubbed underneath the guard the way
 * `a2a/outbound-fetch.test.ts` stubs them, so the guard's own checks decide.
 *
 * The live failure: on the NAS, the other instance's public name resolves to
 * its LAN address, and every share call to it was refused as "unreachable".
 */

import { isIP } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, createA2aTestKeys, type A2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import { loadA2aInstanceIdentity } from "../a2a/identity.js";
import { A2A_TWO_INSTANCE_TEST_ENV } from "../a2a/two-instance-test-mode.js";
import { answerPendingShareRequest } from "./answer.js";
import { postShareAsk, postShareVerb, postShareVerbToAddress, setShareGuardStubsForTests } from "./client.js";
import { settleShareDeliveries } from "./deliveries.js";
import { deriveShareToken, mintShareLinkDigest } from "./link.js";
import { setShareNoticeDepsForTests } from "./notices.js";
import { receiveShareAsk } from "./requests.js";
import { pushRosterTo } from "./roster-push.js";
import { ownerShareRow, rosterRow, shareUuid } from "./sharing.test-helpers.js";
import { getShareRequest } from "./store-requests.js";
import { listShareRoster } from "./store-roster.js";
import { getShareByLocalId, insertShare, runShareTransaction } from "./store.js";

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
/** What each name resolves to, as the box's DNS would answer. */
let dns: Record<string, string>;
/** Requests that got past the guard to the socket. */
let reached: string[];

beforeEach(() => {
  env = createA2aTestEnvironment("sharing-client-reach-");
  vi.stubEnv(A2A_TWO_INSTANCE_TEST_ENV, "");
  setShareNoticeDepsForTests({ resolveSessionId: () => ({ sessionId: null, canonicalKey: "" }) });
  dns = {};
  reached = [];
  setShareGuardStubsForTests({
    lookupFn: (async (hostname: string) => {
      // A literal resolves to itself, as the system resolver answers it.
      const address = dns[hostname] ?? (isIP(hostname) ? hostname : undefined);
      if (!address) {
        throw new Error(`no such host: ${hostname}`);
      }
      return [{ address, family: address.includes(":") ? 6 : 4 }];
    }) as never,
    fetchImpl: (async (url: string | URL | Request) => {
      reached.push(typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
      return new Response(JSON.stringify({ v: 1, ok: true, accepted: 1_000 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch,
  });
});

afterEach(() => {
  setShareGuardStubsForTests(undefined);
  setShareNoticeDepsForTests(null);
  vi.unstubAllEnvs();
  env.dispose();
});

async function ownedShareWith(addresses: string[]) {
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
  const members = addresses.map((address) => rosterRow({ address }));
  await insertShare(row, [
    rosterRow({
      participantId: ownerPid,
      keyId: identity.identity.keyId,
      publicKey: identity.identity.publicKey,
      isOwner: true,
      isSelf: true,
    }),
    ...members,
  ]);
  return { localId: row.localId, shareId: row.shareId, members };
}

describe("a share call reaches a roster address on the LAN and nothing nearer", () => {
  it("calls a roster member whose public name resolves to a private LAN address", async () => {
    dns["1p.example"] = "192.168.1.20";
    const { localId, shareId, members } = await ownedShareWith(["https://1p.example"]);
    const [member] = members;
    if (!member) {
      throw new Error("no member");
    }
    await expect(postShareVerb(localId, member.participantId, "message", { v: 1 })).resolves.toMatchObject({
      ok: true,
    });
    expect(reached).toEqual([`https://1p.example/__a2a__/shares/${shareId}/message`]);
  });

  it("pushes the roster to that member, and it is acked", async () => {
    dns["1p.example"] = "10.0.0.7";
    const { localId, members } = await ownedShareWith(["https://1p.example"]);
    const share = getShareByLocalId(localId);
    const [member] = listShareRoster(localId).filter((row) => !row.isSelf);
    if (!share || !member || !members[0]) {
      throw new Error("missing");
    }
    await expect(pushRosterTo(share, member, { now: Date.now() })).resolves.toBe("reached");
    expect(reached).toHaveLength(1);
  });

  it("asks at a pasted link's origin that resolves to the LAN", async () => {
    dns["owner.example"] = "192.168.0.2";
    await expect(
      postShareAsk({ origin: "https://owner.example", token: "token-value", body: { v: 1 } }),
    ).resolves.toMatchObject({ ok: true });
    expect(reached).toEqual(["https://owner.example/__a2a__/join/token-value/ask"]);
  });

  it("still refuses loopback, link-local and unique-local IPv6, by name or literal, before the socket", async () => {
    dns["loop.example"] = "127.0.0.1";
    dns["meta.example"] = "169.254.169.254";
    dns["ula.example"] = "fd12:3456::1";
    dns["ec2.example"] = "fd00:ec2::254";
    const { localId, members } = await ownedShareWith([
      "https://loop.example",
      "https://meta.example",
      "https://ula.example",
      "https://ec2.example",
      "https://127.0.0.1",
      "https://169.254.169.254",
      "https://localhost",
    ]);
    for (const member of members) {
      await expect(postShareVerb(localId, member.participantId, "message", { v: 1 }), member.address).resolves.toEqual({
        ok: false,
        status: null,
        reason: "unreachable",
      });
    }
    expect(reached).toEqual([]);
  });

  it("sends a refusal to an asker's LAN address nowhere: no person vouched for it", async () => {
    process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = "https://owner.example";
    try {
      dns["asker.example"] = "192.168.1.30";
      const { localId, shareId } = await ownedShareWith([]);
      await runShareTransaction((database) =>
        database
          .prepare("UPDATE shares SET link_digest = ? WHERE local_id = ?")
          .run(mintShareLinkDigest(shareId, 0), localId),
      );
      const keys = createA2aTestKeys();
      const asked = await receiveShareAsk({
        token: deriveShareToken(shareId, 0) ?? "", // secret-scan-ok: derived in the test, not a literal
        askerKeyId: keys.keyId,
        body: {
          v: 1,
          publicKey: keys.publicKey,
          address: "https://asker.example",
          profile: { displayName: "Jake", installation: "Horizon" },
          agent: { name: "Mai" },
          claimedSender: null,
        },
        clientAddress: "203.0.113.9",
        now: Date.now(),
      });
      if (asked.kind !== "real") {
        throw new Error("decoyed");
      }
      await answerPendingShareRequest({ requestId: asked.requestId, answer: "refuse", now: Date.now() });
      await settleShareDeliveries();
      expect(getShareRequest(asked.requestId)).toMatchObject({ state: "refused", refusalAttempts: 1 });
      expect(reached).toEqual([]);
      // The same address on a roster a person approved is reached.
      await expect(
        postShareVerbToAddress({ address: "https://asker.example", shareId, verb: "leave", body: { v: 1 } }),
      ).resolves.toMatchObject({ ok: true });
      expect(reached).toHaveLength(1);
    } finally {
      delete process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
    }
  });

  it("keeps the two-instance test's literal rule, which reaches the loopback peer", async () => {
    vi.stubEnv("PLAYER_ONE_TEST_HARNESS_PROVIDER", "1");
    vi.stubEnv(A2A_TWO_INSTANCE_TEST_ENV, "40000");
    const { localId, members } = await ownedShareWith(["http://127.0.0.1:18789"]);
    const [member] = members;
    if (!member) {
      throw new Error("no member");
    }
    await expect(postShareVerb(localId, member.participantId, "message", { v: 1 })).resolves.toMatchObject({
      ok: true,
    });
    expect(reached).toEqual([expect.stringMatching(/^http:\/\/127\.0\.0\.1:18789\/__a2a__\/shares\//)]);
  });
});
