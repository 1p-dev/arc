/**
 * Asking again for a share whose owner still has this instance on its roster: the leave never reached the owner, or the
 * share ran out only on this side. Both instances run here, one at a time, each with its own state and identity, and
 * every roster is the one the owner's own delivery sends.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import { loadA2aInstanceIdentity } from "../a2a/identity.js";
import { signA2aRequest } from "../a2a/request-auth.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { answerPendingShareRequest } from "./answer.js";
import { setShareTransportForTests } from "./client.js";
import { runShareDeliveries, settleShareDeliveries } from "./deliveries.js";
import { shareAskDecoy } from "./http/ask-decoy.js";
import { askToJoinShare } from "./join.js";
import { deriveShareToken, mintShareLinkDigest } from "./link.js";
import { authorizeShareMemberRequest } from "./member-auth.js";
import { closeOwnedShare, leaveMemberShare, removeOwnedShareMember } from "./membership.js";
import { setShareNoticeDepsForTests } from "./notices.js";
import { applyOwnedShareUpdate } from "./owner-update.js";
import { receiveShareAsk } from "./requests.js";
import { ownerShareRow, rosterRow, shareUuid } from "./sharing.test-helpers.js";
import { listShareRequests } from "./store-requests.js";
import { findShareRosterMemberByKey, listShareRoster } from "./store-roster.js";
import type { ShareRecord } from "./store-rows.js";
import { findShareByOwnerAndWireId, getShareByLocalId, insertShare, updateShare } from "./store.js";
import { runShareSweep } from "./sweep.js";
import { handleLeaveVerb, handleRosterVerb } from "./verbs.js";
import { readShareAskBody, readShareRosterVerb } from "./wire.js";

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
vi.mock("./faces.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./faces.js")>()),
  fetchShareMemberFace: vi.fn(async () => {}),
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

const DAY_MS = 24 * 60 * 60 * 1000;

type Instance = { env: A2aTestEnvironment; origin: string };

let owner: Instance;
let joiner: Instance;
/** A second member, who hears of the joiner only through the owner's rosters. */
let other: Instance;
let running: Instance;
let previousPublicUrl: string | undefined;
let now: number;
let ownerLocalId: string;
let shareId: string;
/** False while the joiner's leave cannot reach the owner. */
let ownerReachable: boolean;
/** The members the owner's rosters cannot reach. */
let unreachable: Set<Instance>;
/** What the joiner and the other member read in their chats, oldest first. */
let lines: Array<{ who: Instance; text: string }>;
/** The keys of the lines written into the chats. */
let written: Set<string>;
/** The rosters the owner sent, and what the joiner answered. */
let pushes: Array<{ welcome: unknown; status: number }>;

/** Runs `work` as one of the two instances: its state directory, its database, its identity and its address. */
async function as<T>(instance: Instance, work: () => Promise<T>): Promise<T> {
  const before = running;
  enter(instance);
  try {
    return await work();
  } finally {
    enter(before);
  }
}

function enter(instance: Instance): void {
  closePlayerOneDb();
  process.env.PLAYER_ONE_STATE_DIR = instance.env.directory;
  process.env.PLAYER_ONE_CONFIG_PATH = `${instance.env.directory}/1p.json`;
  process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = instance.origin;
  setPlayerOneDbPathForTests(instance.env.dbPath);
  running = instance;
}

function identity() {
  const loaded = loadA2aInstanceIdentity();
  if (!loaded.ok) {
    throw new Error("no identity");
  }
  return loaded.identity;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** A request signed by the instance that is running, as its own client signs it. */
async function signedByRunning(url: string, raw: unknown) {
  const { keyId, privateKeyPem } = identity();
  const body = JSON.stringify(raw);
  return { body, headers: await signA2aRequest({ method: "POST", url, body, keyId, privateKeyPem }) };
}

/** The owner's ask route, past its signature check. */
async function ownerTakesAsk(token: string, raw: unknown): Promise<Response> {
  const body = readShareAskBody(raw, false);
  if (!body.ok) {
    return json({ error: body.reason }, 400);
  }
  const askerKeyId = identity().keyId;
  return await as(owner, async () => {
    const outcome = await receiveShareAsk({ token, askerKeyId, body: body.value, clientAddress: null, now });
    const ids = outcome.kind === "real" ? outcome : shareAskDecoy({ keyId: askerKeyId, tokenDigest: token });
    const { keyId, publicKey } = identity();
    return json({
      v: 1,
      state: "waiting",
      requestId: ids && "requestId" in ids ? ids.requestId : "",
      shareId: ids && "shareId" in ids ? ids.shareId : "",
      owner: { keyId, publicKey },
    });
  });
}

/** The owner's leave route: the request the joiner signs, through the gate and the verb. */
async function ownerTakesLeave(url: string, raw: unknown): Promise<Response> {
  const { headers, body } = await signedByRunning(url, raw);
  return await as(owner, async () => {
    const auth = await authorizeShareMemberRequest({
      shareId,
      verb: "leave",
      method: "POST",
      url,
      headers,
      body,
      expectedOrigin: owner.origin,
    });
    if (!auth.ok || !auth.sender) {
      return json({ error: auth.ok ? "not_on_roster" : auth.reason }, auth.ok ? 401 : auth.status);
    }
    const answer = await handleLeaveVerb(auth.share, auth.sender, now);
    // The leave starts the owner's sender: this waits for it, behind it in the same queue, while the owner still runs.
    await runShareDeliveries(ownerLocalId, now, { sweep: false });
    return answer.ok ? json(answer.body) : json({ error: answer.reason }, answer.status);
  });
}

/** A member's roster route: the request the owner signs, through the gate and the verb. */
async function takesRoster(member: Instance, url: string, raw: unknown): Promise<Response> {
  if (running !== owner) {
    throw new Error("the owner sends while another instance runs");
  }
  const { headers, body } = await signedByRunning(url, raw);
  return await as(member, async () => {
    const auth = await authorizeShareMemberRequest({
      shareId,
      verb: "roster",
      method: "POST",
      url,
      headers,
      body,
      expectedOrigin: member.origin,
    });
    const verb = readShareRosterVerb(raw);
    if (!auth.ok || !verb.ok) {
      return json({ error: auth.ok ? "bad_body" : auth.reason }, auth.ok ? 400 : auth.status);
    }
    const answer = await handleRosterVerb(auth.share, auth.sender, verb.value, now);
    if (member === other) {
      return answer.ok ? json(answer.body) : json({ error: answer.reason }, answer.status);
    }
    pushes.push({ welcome: (raw as { welcome?: unknown }).welcome, status: answer.ok ? 200 : answer.status });
    return answer.ok ? json(answer.body) : json({ error: answer.reason }, answer.status);
  });
}

beforeEach(async () => {
  previousPublicUrl = process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
  owner = { env: createA2aTestEnvironment("sharing-owner-"), origin: "https://owner.example" };
  joiner = { env: createA2aTestEnvironment("sharing-joiner-"), origin: "https://joiner.example" };
  other = { env: createA2aTestEnvironment("sharing-other-"), origin: "https://other.example" };
  enter(owner);
  now = Date.now();
  ownerReachable = true;
  unreachable = new Set();
  lines = [];
  written = new Set();
  pushes = [];
  // A line joins the running turn, or is written into the chat when the turn has no room for it: both are read.
  setShareNoticeDepsForTests({
    resolveSessionId: (sessionKey) => ({ sessionId: "chat", canonicalKey: sessionKey }),
    steer: (_sessionId, input) => {
      lines.push({ who: running, text: input.text });
      return true;
    },
    // As the transcript does: a key the chat holds already is not written again.
    append: async (input) => {
      const key = `${running.origin} ${input.sessionKey} ${input.idempotencyKey}`;
      if (!written.has(key)) {
        written.add(key);
        lines.push({ who: running, text: input.text });
      }
      return { ok: true };
    },
  });
  setShareTransportForTests(async ({ url, body }) => {
    const { pathname } = new URL(url);
    const token = /^\/__a2a__\/join\/([^/]+)\/ask$/u.exec(pathname)?.[1]; // secret-scan-ok: read from the asked address, not a literal
    if (token) {
      return await ownerTakesAsk(token, body);
    }
    const member = [joiner, other].find((instance) => url.startsWith(instance.origin));
    if (member && pathname.endsWith("/roster") && !unreachable.has(member)) {
      return await takesRoster(member, url, body);
    }
    if (url.startsWith(owner.origin) && pathname.endsWith("/leave") && ownerReachable) {
      return await ownerTakesLeave(url, body);
    }
    if (url.startsWith(owner.origin) && ownerReachable) {
      throw new Error(`a call this file does not play: ${pathname}`);
    }
    return json({ error: "unreachable" }, 503);
  });
  const { keyId, publicKey } = identity();
  const ownerPid = shareUuid();
  const row = ownerShareRow({
    ownerKeyId: keyId,
    ownerPublicKey: publicKey,
    ownerParticipantId: ownerPid,
    selfParticipantId: ownerPid,
    ownerAddress: owner.origin,
    expiresAt: now + 10 * DAY_MS,
  });
  ownerLocalId = row.localId;
  shareId = row.shareId;
  await insertShare({ ...row, linkDigest: mintShareLinkDigest(row.shareId, 0) }, [
    rosterRow({ participantId: ownerPid, keyId, publicKey, address: owner.origin, isOwner: true, isSelf: true }),
  ]);
});

afterEach(async () => {
  await settleShareDeliveries();
  setShareTransportForTests(undefined);
  setShareNoticeDepsForTests(null);
  other.env.dispose();
  joiner.env.dispose();
  owner.env.dispose();
  if (previousPublicUrl === undefined) {
    delete process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
  } else {
    process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = previousPublicUrl;
  }
});

const ownerShare = (): Promise<ShareRecord> => as(owner, async () => getShareByLocalId(ownerLocalId)!);

async function ask(asker = joiner): Promise<ShareRecord> {
  const token = await as(owner, async () => deriveShareToken(shareId, 0));
  const asked = await as(asker, async () =>
    askToJoinShare({
      link: `${owner.origin}/__a2a__/join/${token}`,
      agentId: "general",
      askedFromSessionKey: "agent:general:dashboard:asked-from",
      claimedSender: null,
      profile: { displayName: "Sam Lee", installation: "Studio" },
      now,
    }),
  );
  if (!asked.ok) {
    throw new Error(asked.message);
  }
  return asked.share;
}

/** A member's row of the owner's share. */
async function joined(member = joiner): Promise<ShareRecord> {
  const { ownerKeyId } = await ownerShare();
  return await as(member, async () => findShareByOwnerAndWireId(ownerKeyId, shareId)!);
}

/** What the owner's sender does when its sweep comes by. */
const ownerDelivers = () => as(owner, async () => await runShareDeliveries(ownerLocalId, now, { sweep: true }));

const pending = () =>
  as(owner, async () => listShareRequests({ shareLocalId: ownerLocalId }).filter((entry) => entry.state === "pending"));

async function approvePending(): Promise<void> {
  const [request] = await pending();
  await as(owner, async () => {
    expect(await answerPendingShareRequest({ requestId: request.requestId, answer: "approve", now })).toMatchObject({
      ok: true,
    });
    // The approval starts the owner's sender; what it sends goes through the transport above.
    await settleShareDeliveries();
  });
}

/** A first join, approved by the owner and confirmed by the joiner. */
async function join(member = joiner): Promise<void> {
  await ask(member);
  await approvePending();
  expect((await joined(member)).state).toBe("active");
  expect((await rosterMember(member))?.ackedRosterNumber).toBe((await ownerShare()).rosterNumber);
  pushes.length = 0;
}

async function rosterMember(member = joiner) {
  const { keyId } = await as(member, async () => identity());
  return await as(owner, async () => findShareRosterMemberByKey(ownerLocalId, keyId));
}

/** The joiner leaves while the owner cannot be reached: the owner goes on counting it as a member. */
async function leaveUnheard(): Promise<void> {
  ownerReachable = false;
  await as(joiner, async () => {
    expect(await leaveMemberShare((await joinedHere())!, "operator", now)).toMatchObject({ ok: true });
    await settleShareDeliveries();
  });
  expect(await rosterMember()).toBeTruthy();
}

async function joinedHere(): Promise<ShareRecord | null> {
  const row = getPlayerOneDb().prepare("SELECT local_id FROM shares WHERE share_id = ?").get(shareId) as
    | { local_id: string }
    | undefined;
  return row ? getShareByLocalId(row.local_id) : null;
}

describe("asking again while the owner still has this instance on its roster", () => {
  it("joins again after a leave the owner never heard of, on the owner's own roster at the number held", async () => {
    await join();
    await leaveUnheard();
    const before = await ownerShare();

    expect((await ask()).state).toBe("asked");
    // The approval stands: nothing new for the owner to answer.
    expect(await pending()).toEqual([]);
    await ownerDelivers();

    expect(await joined()).toMatchObject({ state: "active", rosterNumber: before.rosterNumber });
    expect(pushes).toEqual([{ welcome: { requestId: expect.any(String) }, status: 200 }]);
    expect((await rosterMember())?.ackedRosterNumber).toBe(before.rosterNumber);
    // Settled: the owner's next pass owes it nothing.
    await ownerDelivers();
    expect(pushes).toHaveLength(1);
  });

  it("joins again after the share ran out only on this side, with the date the owner has given it", async () => {
    await join();
    // The owner gives the share more time while this side cannot be reached, and this side's own date passes.
    unreachable.add(joiner);
    await as(owner, async () => {
      expect(await applyOwnedShareUpdate(await ownerShare(), { expiresInDays: 40 }, "operator", now)).toMatchObject({
        ok: true,
      });
      await settleShareDeliveries();
    });
    unreachable.delete(joiner);
    now += 11 * DAY_MS;
    await as(joiner, async () => void (await runShareSweep(now)));
    expect((await joined()).state).toBe("expired");

    expect((await ask()).state).toBe("asked");
    expect(await pending()).toEqual([]);
    await ownerDelivers();
    const { expiresAt, rosterNumber } = await ownerShare();
    expect(expiresAt).toBeGreaterThan(now);
    expect(await joined()).toMatchObject({ state: "active", expiresAt, rosterNumber });
  });

  it("stays asking until the owner's roster comes, whatever it held before", async () => {
    await join();
    await leaveUnheard();
    await ask();
    expect((await joined()).state).toBe("asked");
    expect(pushes).toEqual([]);
  });
});

/** A member leaves, with the owner in reach. */
async function leave(member = joiner): Promise<void> {
  await as(member, async () => {
    expect(await leaveMemberShare((await joinedHere())!, "operator", now)).toMatchObject({ ok: true });
    await settleShareDeliveries();
  });
  expect(await rosterMember(member)).toBeNull();
}

describe("leaving a share that was asked for again", () => {
  it("tells the owner of the second leave as of the first", async () => {
    await join();
    await leave();
    expect(await rosterMember()).toBeNull();
    expect((await joined()).leaveSettledAt).not.toBeNull();

    now += DAY_MS;
    await ask();
    await approvePending();
    expect(await joined()).toMatchObject({
      state: "active",
      leaveSettledAt: null,
      leaveNextAt: null,
      leaveAttempts: 0,
    });
    expect(await rosterMember()).toBeTruthy();

    // The first leave's answer, written only now: it was still on its way when the share was asked for again.
    const { localId } = await joined();
    await as(joiner, async () => void (await updateShare(localId, { leaveSettledAt: now, leaveAttempts: 1 }, now)));
    await leave();
    expect((await joined()).state).toBe("left");
    expect(await rosterMember()).toBeNull();
  });
});

describe("asking again when the owner no longer counts this instance as a member", () => {
  it("needs a new approval after the owner removed it", async () => {
    await join();
    await leaveUnheard();
    const member = (await rosterMember())!;
    await as(owner, async () => {
      expect(await removeOwnedShareMember(await ownerShare(), member.participantId, "operator", now)).toMatchObject({
        ok: true,
      });
      await settleShareDeliveries();
    });
    pushes.length = 0;

    expect((await ask()).state).toBe("asked");
    await ownerDelivers();
    expect((await joined()).state).toBe("asked");
    expect(pushes).toEqual([]);
    expect(await pending()).toHaveLength(1);

    await approvePending();
    const again = await joined();
    expect(again).toMatchObject({ state: "active", expiresAt: (await ownerShare()).expiresAt });
    // The new approval's id is the only one this side is known by, on both sides.
    const current = (await rosterMember())!.participantId;
    expect(current).not.toBe(member.participantId);
    expect(again.selfParticipantId).toBe(current);
    expect(await as(joiner, async () => listShareRoster(again.localId).filter((row) => row.isSelf))).toMatchObject([
      { participantId: current },
    ]);
  });

  it("ends the ask when the owner removes it after it asked and before the roster went out", async () => {
    await join();
    await leaveUnheard();
    expect((await ask()).state).toBe("asked");
    const member = (await rosterMember())!;
    await as(owner, async () => {
      expect(await removeOwnedShareMember(await ownerShare(), member.participantId, "operator", now)).toMatchObject({
        ok: true,
      });
      await settleShareDeliveries();
    });
    // The roster that no longer names it is the one answer it gets.
    expect(pushes).toEqual([{ welcome: { requestId: expect.any(String) }, status: 200 }]);
    expect((await joined()).state).toBe("removed");
    await ownerDelivers();
    expect((await joined()).state).toBe("removed");

    expect((await ask()).state).toBe("asked");
    expect(await pending()).toHaveLength(1);
  });

  it.each(["ended", "expired"] as const)(
    "is not let back into a share that is %s on the owner's side",
    async (state) => {
      await join();
      await leaveUnheard();
      await as(owner, async () => {
        await closeOwnedShare(await ownerShare(), state, "operator", now);
        await settleShareDeliveries();
      });
      pushes.length = 0;

      await ask();
      await ownerDelivers();
      expect((await joined()).state).not.toBe("active");
      expect(await pending()).toEqual([]);
    },
  );
});

describe("the lines of a share joined more than once", () => {
  const read = (text: string) => lines.filter((line) => line.who === joiner && line.text.includes(text));

  it("say it joined each time, also on the approval and the roster of the time before", async () => {
    await join();
    const before = await joined();
    // The share's own chat, and the one it was asked from.
    expect(read("Joined a share")).toHaveLength(2);
    await leaveUnheard();
    await ask();
    await ownerDelivers();
    const { state, requestId, rosterNumber } = await joined();
    expect({ state, requestId, rosterNumber }).toEqual({
      state: "active",
      requestId: before.requestId,
      rosterNumber: before.rosterNumber,
    });
    expect(read("Joined a share")).toHaveLength(4);
  });

  it("say it was removed each time", async () => {
    for (const times of [1, 2]) {
      await join();
      const { participantId } = (await rosterMember())!;
      await as(owner, async () => {
        expect(await removeOwnedShareMember(await ownerShare(), participantId, "operator", now)).toMatchObject({
          ok: true,
        });
        await settleShareDeliveries();
      });
      expect((await joined()).state).toBe("removed");
      expect(read("This instance was removed from the share")).toHaveLength(times);
    }
  });
});

describe("a member that could not be reached while the roster changed", () => {
  const ids = async (instance: Instance, localId: string) =>
    await as(instance, async () =>
      listShareRoster(localId)
        .map((row) => `${row.keyId} ${row.participantId}`)
        .toSorted(),
    );

  /** The member holds the owner's own list, at its number, and knows itself by the id the owner has for it. */
  async function expectInStep(member: Instance): Promise<void> {
    const { localId, rosterNumber, state, selfParticipantId } = await joined(member);
    expect({ rosterNumber, state }).toEqual({ rosterNumber: (await ownerShare()).rosterNumber, state: "active" });
    expect(await ids(member, localId)).toEqual(await ids(owner, ownerLocalId));
    expect(selfParticipantId).toBe((await rosterMember(member))?.participantId);
  }

  /** The owner's sweep, once the pushes it owes are due again. */
  async function ownerReaches(member: Instance): Promise<void> {
    unreachable.delete(member);
    now += DAY_MS;
    await ownerDelivers();
  }

  it("takes the roster on which another member has left and joined again, and hears of it in that order", async () => {
    await join();
    await join(other);
    unreachable.add(other);
    await leave();
    await join();
    lines = [];

    await ownerReaches(other);
    await expectInStep(other);
    const read = lines.filter((line) => line.who === other).map((line) => line.text);
    expect(read).toEqual([
      expect.stringContaining("A member left the share"),
      expect.stringContaining("A member joined the share"),
    ]);
  });

  it("takes the removal that follows", async () => {
    await join();
    await join(other);
    unreachable.add(other);
    await leave();
    await join();
    await ownerReaches(other);

    const { participantId, keyId } = (await rosterMember())!;
    // The removed member's own tell goes nowhere, so one roster is on its way at a time.
    unreachable.add(joiner);
    await as(owner, async () => {
      await removeOwnedShareMember(await ownerShare(), participantId, "operator", now);
      await settleShareDeliveries();
    });
    await expectInStep(other);
    const { localId } = await joined(other);
    expect(await as(other, async () => findShareRosterMemberByKey(localId, keyId))).toBeNull();
  });

  it("joins again itself after another member has left and joined again", async () => {
    await join();
    await join(other);
    await leave();
    await leave(other);
    await join(other);
    await join();
    await expectInStep(joiner);
    await expectInStep(other);
  });

  it("goes on under its new id when the owner removed it and approved it again meanwhile", async () => {
    await join();
    const before = (await rosterMember())!.participantId;
    unreachable.add(joiner);
    await as(owner, async () => {
      await removeOwnedShareMember(await ownerShare(), before, "operator", now);
      await settleShareDeliveries();
    });
    unreachable.delete(joiner);

    // Nobody told this side of the removal: the share is still active here, and the ask reaches the owner.
    expect((await ask()).state).toBe("active");
    await approvePending();
    await expectInStep(joiner);
    expect((await joined()).selfParticipantId).not.toBe(before);
    // Its own old id is no member that left.
    expect(lines.filter((line) => line.who === joiner && line.text.includes("A member left"))).toEqual([]);
  });
});
