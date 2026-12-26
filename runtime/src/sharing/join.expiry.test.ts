/**
 * A share asked for again starts without the expiry it had: the owner's roster, which answers the ask, brings the
 * share's own date. The ask waits its own thirty days, however long ago the share was first held.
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
import { decideExpiry, isShareLive } from "./decide.js";
import { askToJoinShare } from "./join.js";
import { authorizeShareMemberRequest } from "./member-auth.js";
import { setShareNoticeDepsForTests } from "./notices.js";
import { buildRosterBody, signRoster } from "./roster.js";
import { memberShareRow, rosterRow, shareUuid } from "./sharing.test-helpers.js";
import { findShareRosterMemberByKey } from "./store-roster.js";
import { getShareByLocalId, insertShare } from "./store.js";
import { runShareSweep } from "./sweep.js";
import { SHARE_ASK_LOCAL_EXPIRY_MS, type ShareMemberVerb } from "./types.js";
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
const DAY_MS = 24 * 60 * 60 * 1000;

let env: A2aTestEnvironment;
let previousPublicUrl: string | undefined;
let owner: A2aTestKeys;
let now: number;

beforeEach(() => {
  env = createA2aTestEnvironment("sharing-join-expiry-");
  previousPublicUrl = process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
  process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = ORIGIN;
  owner = createA2aTestKeys();
  now = Date.now();
  setShareNoticeDepsForTests({
    resolveSessionId: (sessionKey) => ({ sessionId: "asking-session", canonicalKey: sessionKey }),
    steer: () => true,
  });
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

async function ownerRequest(shareId: string, verb: ShareMemberVerb) {
  const url = `${ORIGIN}/__a2a__/shares/${shareId}/${verb}`;
  const body = JSON.stringify({ v: 1 });
  const headers = await signA2aRequest({
    method: "POST",
    url,
    body,
    keyId: owner.keyId,
    privateKeyPem: owner.privateKeyPem,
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

/** The ask for a share this side holds in `state`, first held sixty days ago, whose date has passed since. */
async function askFor(state: "left" | "expired" | "ended") {
  const shareId = shareUuid();
  const requestId = shareUuid();
  const held = memberShareRow({
    shareId,
    state,
    expiresAt: now - DAY_MS,
    ownerKeyId: owner.keyId,
    ownerPublicKey: owner.publicKey,
    now: now - 60 * DAY_MS,
  });
  await insertShare(held, [rosterRow({ keyId: owner.keyId, publicKey: owner.publicKey, isOwner: true })]);
  const answer = {
    v: 1,
    state: "waiting",
    requestId,
    shareId,
    owner: { keyId: owner.keyId, publicKey: owner.publicKey },
  };
  setShareTransportForTests(async () => new Response(JSON.stringify(answer), { status: 200 }));
  const asked = await askToJoinShare({
    link: `https://owner.example/__a2a__/join/${"T".repeat(43)}`,
    agentId: "general",
    askedFromSessionKey: "agent:general:dashboard:asked-from",
    claimedSender: null,
    profile: { displayName: "Sam Lee", installation: "Studio" },
    now,
  });
  return { asked, localId: held.localId, shareId, requestId };
}

/** The same, for a share that can be asked for again. */
async function askAgain(state: "left" | "expired" = "left") {
  const { asked, ...share } = await askFor(state);
  expect(asked).toMatchObject({ ok: true, share: { state: "asked", expiresAt: null } });
  return share;
}

/** The owner's roster for the ask, through the route's gate and its verb, with the date the share has now. */
async function approve(share: { localId: string; shareId: string; requestId: string }, expiresAt: number | null) {
  const identity = loadA2aInstanceIdentity();
  if (!identity.ok) {
    throw new Error("no identity");
  }
  const gate = await ownerRequest(share.shareId, "roster");
  if (!gate.ok) {
    throw new Error(gate.reason);
  }
  // The owner keeps the participant id this side holds for it.
  const ownerRow = rosterRow({
    participantId: findShareRosterMemberByKey(share.localId, owner.keyId)!.participantId,
    keyId: owner.keyId,
    publicKey: owner.publicKey,
    isOwner: true,
    address: "https://owner.example",
  });
  const selfRow = rosterRow({
    keyId: identity.identity.keyId,
    publicKey: identity.identity.publicKey,
    isSelf: true,
    address: ORIGIN,
  });
  const roster = signRoster(
    buildRosterBody({
      shareId: share.shareId,
      number: gate.share.rosterNumber + 1,
      state: "active",
      name: "Quarterly report",
      issuedAt: 1,
      expiresAt,
      ownerParticipantId: ownerRow.participantId,
      ownerKeyId: owner.keyId,
      members: [ownerRow, selfRow],
      documents: [],
    }),
    owner.privateKeyPem,
  );
  const answer = await handleRosterVerb(
    gate.share,
    gate.sender,
    { v: 1, kind: "roster", roster, welcome: { requestId: share.requestId } },
    now,
  );
  expect(answer).toMatchObject({ ok: true });
  return getShareByLocalId(share.localId)!;
}

describe("a share asked for again after its date has passed", () => {
  it.each([
    ["left", "a later date", 30 * DAY_MS],
    ["left", "no date", null],
    ["expired", "a later date", 30 * DAY_MS],
    ["expired", "no date", null],
  ] as const)("joins from %s on the owner's roster with %s, and keeps what it says", async (state, _case, ahead) => {
    const share = await askAgain(state);
    const expiresAt = ahead === null ? null : now + ahead;
    const joined = await approve(share, expiresAt);
    expect(joined).toMatchObject({ state: "active", expiresAt });
    expect(isShareLive(joined, now)).toBe(true);
    expect(await ownerRequest(share.shareId, "message")).toMatchObject({ ok: true });
  });

  it("is expired again when the owner's roster still carries the passed date", async () => {
    const share = await askAgain();
    const joined = await approve(share, now - DAY_MS);
    expect(joined.expiresAt).toBe(now - DAY_MS);
    expect(isShareLive(joined, now)).toBe(false);
    expect(await ownerRequest(share.shareId, "message")).toEqual({ ok: false, reason: "share_expired", status: 403 });
    expect(decideExpiry([joined], now).expireMember).toEqual([share.localId]);
  });

  it("stays as it is when its owner ended it", async () => {
    const { asked, localId } = await askFor("ended");
    expect(asked).toMatchObject({ ok: true, share: { state: "ended" } });
    expect(getShareByLocalId(localId)?.state).toBe("ended");
  });
});

describe("an ask for a share first held long ago", () => {
  it("waits thirty days from the ask, and expires when nobody has answered by then", async () => {
    const share = await askAgain();
    await runShareSweep(now + 10 * 60 * 1000);
    expect(getShareByLocalId(share.localId)?.state).toBe("asked");
    await runShareSweep(now + SHARE_ASK_LOCAL_EXPIRY_MS - 1);
    expect(getShareByLocalId(share.localId)?.state).toBe("asked");
    await runShareSweep(now + SHARE_ASK_LOCAL_EXPIRY_MS);
    expect(getShareByLocalId(share.localId)?.state).toBe("expired");
  });
});
