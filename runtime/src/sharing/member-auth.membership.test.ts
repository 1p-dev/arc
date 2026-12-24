/**
 * On a share this side is a member of, a member's requests need an active membership. A share asked for again keeps the
 * roster it held; until the owner's new roster arrives, only that roster is let in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createA2aTestEnvironment,
  createA2aTestKeys,
  type A2aTestEnvironment,
  type A2aTestKeys,
} from "../a2a/a2a.test-helpers.js";
import { loadA2aInstanceIdentity } from "../a2a/identity.js";
import { signA2aRequest } from "../a2a/request-auth.js";
import { setShareTransportForTests } from "./client.js";
import { askToJoinShare } from "./join.js";
import { authorizeShareMemberRequest, verifyShareMemberSignature } from "./member-auth.js";
import { setShareNoticeDepsForTests } from "./notices.js";
import { buildRosterBody, signRoster } from "./roster.js";
import { memberShareRow, rosterRow, shareUuid } from "./sharing.test-helpers.js";
import { findShareRosterMemberByKey, type NewRosterRow } from "./store-roster.js";
import type { ShareRecord } from "./store-rows.js";
import { getShareByLocalId, insertShare, updateShare } from "./store.js";
import type { ShareMemberVerb } from "./types.js";
import { handleRosterVerb } from "./verbs.js";

vi.mock("./agent.js", () => ({
  resolveShareAgent: vi.fn((agentId: string | null) => ({
    ok: true,
    agentId: agentId ?? "general",
    workspaceId: "ws-agent",
  })),
}));
vi.mock("./chat.js", () => ({
  memberShareChatFor: vi.fn(async () => ({ sessionKey: "agent:general:dashboard:share-chat", created: true })),
}));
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

const ORIGIN = "https://me.example";
const STRANGER = { ok: false, reason: "not_on_roster", status: 401 };
const MEMBER_VERBS = ["message", "announce", "fetch"] as const;

let env: A2aTestEnvironment;
let previousPublicUrl: string | undefined;
let owner: A2aTestKeys;
/** On the roster this side held, and not on the owner's next one. */
let former: A2aTestKeys;
/** On both. */
let current: A2aTestKeys;
let shareId: string;
let requestId: string;
let ownerRow: NewRosterRow;
let selfRow: NewRosterRow;
let currentRow: NewRosterRow;

beforeEach(() => {
  env = createA2aTestEnvironment("sharing-membership-");
  previousPublicUrl = process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
  process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = ORIGIN;
  owner = createA2aTestKeys();
  former = createA2aTestKeys();
  current = createA2aTestKeys();
  shareId = shareUuid();
  requestId = shareUuid();
  const identity = loadA2aInstanceIdentity();
  if (!identity.ok) {
    throw new Error("no identity");
  }
  const row = (keys: { keyId: string; publicKey: string }, more: Partial<NewRosterRow> = {}) =>
    rosterRow({ keyId: keys.keyId, publicKey: keys.publicKey, ...more });
  ownerRow = row(owner, { isOwner: true, address: "https://owner.example" });
  selfRow = row(identity.identity, { isSelf: true, address: ORIGIN });
  currentRow = row(current);
  setShareNoticeDepsForTests({
    resolveSessionId: (sessionKey) => ({ sessionId: "asking-session", canonicalKey: sessionKey }),
    steer: () => true,
  });
  setShareTransportForTests(
    async () =>
      new Response(
        JSON.stringify({
          v: 1,
          state: "waiting",
          requestId,
          shareId,
          owner: { keyId: owner.keyId, publicKey: owner.publicKey },
        }),
        { status: 200 },
      ),
  );
});

afterEach(() => {
  setShareTransportForTests(undefined);
  setShareNoticeDepsForTests(null);
  if (previousPublicUrl === undefined) {
    delete process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
  } else {
    process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = previousPublicUrl;
  }
  env.dispose();
});

async function request(keys: A2aTestKeys, verb: ShareMemberVerb) {
  const url = `${ORIGIN}/__a2a__/shares/${shareId}/${verb}`;
  const body = JSON.stringify({ v: 1 });
  const headers = await signA2aRequest({
    method: "POST",
    url,
    body,
    keyId: keys.keyId,
    privateKeyPem: keys.privateKeyPem,
  });
  return await authorizeShareMemberRequest({
    shareId,
    verb,
    method: "POST",
    url,
    headers,
    body,
    expectedOrigin: ORIGIN,
  });
}

/** A signed GET for the files of a set, as the transfer route verifies it. */
async function transfer(keys: A2aTestKeys) {
  const url = `${ORIGIN}/__files__/set-1/manifest`;
  const headers = await signA2aRequest({
    method: "GET",
    url,
    body: "",
    keyId: keys.keyId,
    privateKeyPem: keys.privateKeyPem,
  });
  return await verifyShareMemberSignature({
    shareId,
    method: "GET",
    url,
    headers,
    body: "",
    expectedOrigin: ORIGIN,
  });
}

async function ask(): Promise<ShareRecord> {
  const asked = await askToJoinShare({
    link: `https://owner.example/__a2a__/join/${"T".repeat(43)}`,
    agentId: "general",
    askedFromSessionKey: "agent:general:dashboard:asked-from",
    claimedSender: null,
    profile: { displayName: "Sam Lee", installation: "Studio" },
    now: 20,
  });
  if (!asked.ok) {
    throw new Error(asked.message);
  }
  expect(asked.share.state).toBe("asked");
  return asked.share;
}

/** Active with everybody on the roster, then `gone`, then asked for again. */
async function askAgainAfter(gone: "left" | "removed" | "refused"): Promise<ShareRecord> {
  const held = memberShareRow({
    shareId,
    state: "active",
    localSessionKey: "agent:general:dashboard:share-chat",
    selfParticipantId: selfRow.participantId,
    ownerParticipantId: ownerRow.participantId,
    ownerKeyId: owner.keyId,
    ownerPublicKey: owner.publicKey,
  });
  await insertShare(held, [
    ownerRow,
    selfRow,
    currentRow,
    rosterRow({ keyId: former.keyId, publicKey: former.publicKey }),
  ]);
  for (const verb of MEMBER_VERBS) {
    expect(await request(former, verb)).toMatchObject({ ok: true });
  }
  await updateShare(held.localId, { state: gone }, 10);
  const share = await ask();
  // The roster it held is still there: the state is what decides.
  expect(findShareRosterMemberByKey(share.localId, former.keyId)).toBeTruthy();
  return share;
}

/** The owner approves: its signed roster, without the former member, through the route's gate and its verb. */
async function approve(share: ShareRecord): Promise<void> {
  const gate = await request(owner, "roster");
  if (!gate.ok) {
    throw new Error(gate.reason);
  }
  const roster = signRoster(
    buildRosterBody({
      shareId,
      number: share.rosterNumber + 1,
      state: "active",
      name: "Quarterly report",
      issuedAt: 1,
      expiresAt: null,
      ownerParticipantId: ownerRow.participantId,
      ownerKeyId: owner.keyId,
      members: [ownerRow, selfRow, currentRow],
      documents: [],
    }),
    owner.privateKeyPem,
  );
  const answer = await handleRosterVerb(
    gate.share,
    gate.sender,
    { kind: "roster", roster, welcome: { requestId } } as Parameters<typeof handleRosterVerb>[2],
    30,
  );
  expect(answer).toMatchObject({ ok: true });
  expect(getShareByLocalId(share.localId)?.state).toBe("active");
}

describe.each(["left", "removed", "refused"] as const)("a share asked for again after it was %s", (gone) => {
  it("answers everybody on the roster it held as a stranger, the owner's requests included", async () => {
    await askAgainAfter(gone);
    const stranger = createA2aTestKeys();
    for (const keys of [former, current, owner, stranger]) {
      for (const verb of MEMBER_VERBS) {
        expect(await request(keys, verb)).toEqual(STRANGER);
      }
      expect(await transfer(keys)).toEqual(STRANGER);
    }
    // A roster from anybody but the owner is no answer to the ask either.
    expect(await request(former, "roster")).toEqual(STRANGER);
  });

  it("lets in the owner's roster, and then the members it names", async () => {
    const share = await askAgainAfter(gone);
    await approve(share);
    for (const keys of [owner, current]) {
      for (const verb of MEMBER_VERBS) {
        expect(await request(keys, verb)).toMatchObject({ ok: true, sender: { keyId: keys.keyId } });
      }
      expect(await transfer(keys)).toMatchObject({ ok: true, sender: { keyId: keys.keyId } });
    }
    expect(await request(former, "message")).toEqual(STRANGER);
    expect(await transfer(former)).toEqual(STRANGER);
  });
});

describe("a share asked for the first time", () => {
  it("lets in the owner's roster alone, and everything once it is active", async () => {
    const share = await ask();
    expect(await request(owner, "message")).toEqual(STRANGER);
    expect(await transfer(owner)).toEqual(STRANGER);
    await approve(share);
    expect(await request(owner, "announce")).toMatchObject({ ok: true });
    expect(await transfer(owner)).toMatchObject({ ok: true });
  });
});
