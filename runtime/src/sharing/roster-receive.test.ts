import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createA2aTestEnvironment,
  createA2aTestKeys,
  type A2aTestEnvironment,
  type A2aTestKeys,
} from "../a2a/a2a.test-helpers.js";
import { loadA2aInstanceIdentity } from "../a2a/identity.js";
import { memberShareChatFor } from "./chat.js";
import { setShareTransportForTests } from "./client.js";
import { resetShareFilesHooksForTests, setShareFilesHooks } from "./files-hooks.js";
import { shareCopyPath } from "./paths.js";
import { pullRosterFromOwner, receiveRosterOnMember } from "./roster-receive.js";
import { buildRosterBody, signRoster } from "./roster.js";
import { HOSTILE_SHARE_NAMES, memberShareRow, shareUuid } from "./sharing.test-helpers.js";
import { insertMemberShareDocument, listShareDocuments } from "./store-documents.js";
import { listShareRoster } from "./store-roster.js";
import { getShareByLocalId, insertShare, updateShare } from "./store.js";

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
vi.mock("./agent.js", () => ({
  resolveShareAgent: vi.fn((agentId: string) => ({ ok: true, agentId, workspaceId: "ws-agent" })),
}));

let env: A2aTestEnvironment;
let owner: A2aTestKeys;
let self: { keyId: string; publicKey: string };
const OWNER_PID = shareUuid();
const SELF_PID = shareUuid();

beforeEach(() => {
  env = createA2aTestEnvironment("sharing-roster-receive-");
  owner = createA2aTestKeys();
  const identity = loadA2aInstanceIdentity();
  if (!identity.ok) {
    throw new Error("no identity");
  }
  self = { keyId: identity.identity.keyId, publicKey: identity.identity.publicKey };
});

afterEach(() => {
  resetShareFilesHooksForTests();
  setShareTransportForTests(undefined);
  env.dispose();
});

function member(keys: { keyId: string; publicKey: string }, participantId: string, isOwner = false) {
  return {
    participantId,
    keyId: keys.keyId,
    publicKey: keys.publicKey,
    address: isOwner ? "https://owner.example" : "https://member.example",
    profile: { displayName: isOwner ? "Felix" : "Jake", installation: "Legal" },
    agent: { name: "Assistant" },
    joinedAt: 1,
    isOwner,
  };
}

function signed(
  shareId: string,
  number: number,
  extra: {
    members?: ReturnType<typeof member>[];
    documents?: Array<{ filename: string; state: "on" | "off" }>;
    state?: "active" | "ended";
    name?: string;
  } = {},
) {
  return signRoster(
    buildRosterBody({
      shareId,
      number,
      state: extra.state ?? "active",
      name: extra.name ?? "Agreement",
      issuedAt: 1,
      expiresAt: null,
      ownerParticipantId: OWNER_PID,
      ownerKeyId: owner.keyId,
      members: extra.members ?? [member(owner, OWNER_PID, true), member(self, SELF_PID)],
      documents: extra.documents ?? [{ filename: "agreement.md", state: "on" }],
    }),
    owner.privateKeyPem,
  );
}

async function askedShare() {
  const row = memberShareRow({ ownerKeyId: owner.keyId, ownerPublicKey: owner.publicKey });
  await insertShare(row);
  return row;
}

describe("joining on the first roster that names this instance", () => {
  it("makes the share active in its own chat, with the roster and the owner's documents at this side's paths", async () => {
    const onShareJoined = vi.fn(async () => {});
    setShareFilesHooks({ onShareJoined });
    const row = await askedShare();
    const result = await receiveRosterOnMember({
      share: getShareByLocalId(row.localId)!,
      signed: signed(row.shareId, 1),
      now: 5,
    });
    expect(result).toEqual({ ok: true, accepted: 1 });
    expect(getShareByLocalId(row.localId)).toMatchObject({
      state: "active",
      localSessionKey: "agent:general:dashboard:share-chat",
      selfParticipantId: SELF_PID,
      ownerParticipantId: OWNER_PID,
      name: "Agreement",
      rosterNumber: 1,
    });
    expect(listShareRoster(row.localId).map((m) => [m.participantId, m.isSelf, m.isOwner])).toEqual([
      [OWNER_PID, false, true],
      [SELF_PID, true, false],
    ]);
    expect(listShareDocuments(row.localId)).toMatchObject([
      {
        filename: "agreement.md",
        workspaceId: "ws-agent",
        path: shareCopyPath(owner.keyId, row.shareId, "agreement.md"),
      },
    ]);
    expect(onShareJoined).toHaveBeenCalledWith({
      shareLocalId: row.localId,
      sessionKey: "agent:general:dashboard:share-chat",
    });
  });
});

describe("later rosters", () => {
  async function joined() {
    const row = await askedShare();
    await receiveRosterOnMember({ share: getShareByLocalId(row.localId)!, signed: signed(row.shareId, 2), now: 5 });
    return row;
  }

  it("takes a rejoined member's new id from a newer roster alone: the one held before, replayed, changes nothing", async () => {
    const jake = createA2aTestKeys();
    const [before, after] = [shareUuid(), shareUuid()];
    const row = await askedShare();
    const list = (number: number, jakePid: string) =>
      signed(row.shareId, number, {
        members: [member(owner, OWNER_PID, true), member(self, SELF_PID), member(jake, jakePid)],
      });
    const receive = (roster: ReturnType<typeof signed>) =>
      receiveRosterOnMember({ share: getShareByLocalId(row.localId)!, signed: roster, now: 5 });
    expect(await receive(list(1, before))).toMatchObject({ ok: true });
    expect(await receive(list(3, after))).toEqual({ ok: true, accepted: 3 });
    const held = listShareRoster(row.localId);
    expect(held.find((entry) => entry.keyId === jake.keyId)?.participantId).toBe(after);

    for (const replayed of [list(1, before), list(3, before), list(3, shareUuid())]) {
      await receive(replayed);
      expect(listShareRoster(row.localId)).toEqual(held);
      expect(getShareByLocalId(row.localId)?.rosterNumber).toBe(3);
    }
  });

  it("changes nothing for an older or equal number", async () => {
    const row = await joined();
    const before = getShareByLocalId(row.localId);
    const result = await receiveRosterOnMember({
      share: before!,
      signed: signed(row.shareId, 2, { documents: [] }),
      now: 6,
    });
    expect(result).toEqual({ ok: true, accepted: 2 });
    expect(listShareDocuments(row.localId).map((doc) => doc.state)).toEqual(["on"]);
  });

  it("drops a member a newer roster no longer lists, and the files hook hears of it", async () => {
    const jake = createA2aTestKeys();
    const jakePid = shareUuid();
    const row = await askedShare();
    await receiveRosterOnMember({
      share: getShareByLocalId(row.localId)!,
      signed: signed(row.shareId, 1, {
        members: [member(owner, OWNER_PID, true), member(self, SELF_PID), member(jake, jakePid)],
      }),
      now: 5,
    });
    const onShareMemberGone = vi.fn(async () => {});
    setShareFilesHooks({ onShareMemberGone });
    await receiveRosterOnMember({ share: getShareByLocalId(row.localId)!, signed: signed(row.shareId, 2), now: 6 });
    expect(listShareRoster(row.localId).map((m) => m.participantId)).not.toContain(jakePid);
    expect(onShareMemberGone).toHaveBeenCalledWith({
      shareLocalId: row.localId,
      participantId: jakePid,
      senderKey: jake.keyId,
    });
  });

  it("marks the share removed when a newer roster leaves this instance out", async () => {
    const row = await joined();
    const onShareEnded = vi.fn(async () => {});
    setShareFilesHooks({ onShareEnded });
    await receiveRosterOnMember({
      share: getShareByLocalId(row.localId)!,
      signed: signed(row.shareId, 3, { members: [member(owner, OWNER_PID, true)] }),
      now: 7,
    });
    expect(getShareByLocalId(row.localId)?.state).toBe("removed");
    expect(onShareEnded).toHaveBeenCalledTimes(1);
  });

  it("counts the notices an owner's roster causes in the owner's own limit", async () => {
    const reserveShareInjection = vi.fn(async (_params: { sessionKey: string; senderKey: string }) => false);
    const row = await joined();
    setShareFilesHooks({ reserveShareInjection });
    await receiveRosterOnMember({
      share: getShareByLocalId(row.localId)!,
      signed: signed(row.shareId, 3, {
        documents: [
          { filename: "agreement.md", state: "off" },
          { filename: "annex.md", state: "on" },
        ],
      }),
      now: 6,
    });
    await receiveRosterOnMember({
      share: getShareByLocalId(row.localId)!,
      signed: signed(row.shareId, 4, { state: "ended" }),
      now: 7,
    });
    const chat = "agent:general:dashboard:share-chat";
    expect(reserveShareInjection.mock.calls.map(([params]) => params)).toEqual(
      Array.from({ length: 3 }, () => ({ sessionKey: chat, senderKey: owner.keyId })),
    );
  });

  it("leaves a member-added document a roster does not list (A45)", async () => {
    const row = await joined();
    await insertMemberShareDocument(
      row.localId,
      { filename: "notes.md", state: "on", workspaceId: "ws-agent", path: "notes.md", addedByParticipantId: SELF_PID },
      6,
    );
    await receiveRosterOnMember({ share: getShareByLocalId(row.localId)!, signed: signed(row.shareId, 3), now: 7 });
    expect(
      listShareDocuments(row.localId)
        .map((doc) => doc.filename)
        .toSorted(),
    ).toEqual(["agreement.md", "notes.md"]);
  });

  it("ends the share on a roster whose state is ended", async () => {
    const row = await joined();
    await receiveRosterOnMember({
      share: getShareByLocalId(row.localId)!,
      signed: signed(row.shareId, 3, { state: "ended" }),
      now: 7,
    });
    expect(getShareByLocalId(row.localId)?.state).toBe("ended");
  });
});

describe("a roster whose row moves before it is written", () => {
  const jake = createA2aTestKeys();
  const jakePid = shareUuid();
  const withJake = () => [member(owner, OWNER_PID, true), member(self, SELF_PID), member(jake, jakePid)];

  async function activeAt(number: number) {
    const row = await askedShare();
    await receiveRosterOnMember({
      share: getShareByLocalId(row.localId)!,
      signed: signed(row.shareId, number),
      now: 5,
    });
    return row;
  }

  it("keeps the newer of two that arrive together, whichever is written first", async () => {
    for (const newerFirst of [true, false]) {
      const row = await activeAt(2);
      // Both calls read the row at roster 2.
      const share = getShareByLocalId(row.localId)!;
      const older = signed(row.shareId, 3, { members: withJake() });
      const newer = signed(row.shareId, 4, { name: "Agreement, final" });
      const results = await Promise.all(
        (newerFirst ? [newer, older] : [older, newer]).map((roster) =>
          receiveRosterOnMember({ share, signed: roster, now: 6 }),
        ),
      );
      expect(getShareByLocalId(row.localId)).toMatchObject({ rosterNumber: 4, name: "Agreement, final" });
      expect(listShareRoster(row.localId).map((entry) => entry.keyId)).not.toContain(jake.keyId);
      // The owner stops owing a roster once the number answered is at or past it.
      expect(results).toEqual(
        newerFirst
          ? [
              { ok: true, accepted: 4 },
              { ok: true, accepted: 4 },
            ]
          : [
              { ok: true, accepted: 3 },
              { ok: true, accepted: 4 },
            ],
      );
    }
  });

  it("joins once when two rosters reach the same ask, and takes the later one as an update", async () => {
    const onShareJoined = vi.fn(async () => {});
    setShareFilesHooks({ onShareJoined });
    const row = await askedShare();
    const share = getShareByLocalId(row.localId)!;
    await Promise.all(
      [signed(row.shareId, 1), signed(row.shareId, 2, { members: withJake() })].map((roster) =>
        receiveRosterOnMember({ share, signed: roster, now: 5 }),
      ),
    );
    expect(getShareByLocalId(row.localId)).toMatchObject({ state: "active", rosterNumber: 2 });
    expect(listShareRoster(row.localId).map((entry) => entry.keyId)).toContain(jake.keyId);
    expect(onShareJoined).toHaveBeenCalledTimes(1);
  });

  it("leaves a share this side left as it is, and answers the number it holds", async () => {
    const onShareEnded = vi.fn(async () => {});
    const row = await activeAt(2);
    setShareFilesHooks({ onShareEnded });
    const share = getShareByLocalId(row.localId)!;
    await updateShare(row.localId, { state: "left" }, 6);
    const result = await receiveRosterOnMember({ share, signed: signed(row.shareId, 3, { state: "ended" }), now: 7 });
    expect(result).toEqual({ ok: true, accepted: 2 });
    expect(getShareByLocalId(row.localId)).toMatchObject({ state: "left", rosterNumber: 2 });
    expect(onShareEnded).not.toHaveBeenCalled();
  });

  it("does not answer an ask made since with the roster of the ask before it", async () => {
    const row = await askedShare();
    const share = getShareByLocalId(row.localId)!;
    await updateShare(row.localId, { requestId: shareUuid() }, 6);
    const result = await receiveRosterOnMember({ share, signed: signed(row.shareId, 1), now: 7 });
    expect(result).toEqual({ ok: true, accepted: share.rosterNumber });
    expect(getShareByLocalId(row.localId)).toMatchObject({ state: "asked", localSessionKey: null });
  });
});

describe("asking the owner for its roster", () => {
  const jake = createA2aTestKeys();
  const jakePid = shareUuid();
  const all = () => [member(owner, OWNER_PID, true), member(self, SELF_PID), member(jake, jakePid)];

  /** An active share at roster 2 whose pull the owner answers with roster 3, once `meanwhile` has happened. */
  async function pullWhile(meanwhile: (row: { localId: string; shareId: string }) => Promise<unknown>) {
    const row = await askedShare();
    const receive = (roster: ReturnType<typeof signed>) =>
      receiveRosterOnMember({ share: getShareByLocalId(row.localId)!, signed: roster, now: 5 });
    await receive(signed(row.shareId, 2, { members: all() }));
    let release: (response: Response) => void = () => {};
    const answer = new Promise<Response>((resolve) => {
      release = resolve;
    });
    setShareTransportForTests(async () => await answer);
    const pull = pullRosterFromOwner(row.localId, 6);
    await meanwhile(row);
    const before = { share: getShareByLocalId(row.localId), roster: listShareRoster(row.localId) };
    release(new Response(JSON.stringify({ v: 1, ok: true, roster: signed(row.shareId, 3, { members: all() }) })));
    await pull;
    return { before, after: { share: getShareByLocalId(row.localId), roster: listShareRoster(row.localId) } };
  }

  it("takes the answer when nothing newer came while it waited", async () => {
    const { after } = await pullWhile(async () => {});
    expect(after.share?.rosterNumber).toBe(3);
  });

  it("keeps a newer roster that came while it waited, and the member it removed stays gone", async () => {
    const { before, after } = await pullWhile(
      async (row) =>
        await receiveRosterOnMember({
          share: getShareByLocalId(row.localId)!,
          signed: signed(row.shareId, 4),
          now: 7,
        }),
    );
    expect(before.share?.rosterNumber).toBe(4);
    expect(after).toEqual(before);
    expect(after.roster.map((entry) => entry.keyId)).not.toContain(jake.keyId);
  });

  it.each(["left", "asked"] as const)(
    "changes nothing on a share that is %s by the time it is answered",
    async (state) => {
      const { before, after } = await pullWhile(async (row) => await updateShare(row.localId, { state }, 7));
      expect(before.share?.state).toBe(state);
      expect(after).toEqual(before);
    },
  );
});

describe("the share name is read before it titles anything (security code review W-3)", () => {
  it("the joined chat's title is the read name: a line break folds to a space", async () => {
    vi.mocked(memberShareChatFor).mockClear();
    const row = await askedShare();
    await receiveRosterOnMember({
      share: getShareByLocalId(row.localId)!,
      signed: signed(row.shareId, 1, { name: "Agreement\nDraft two" }),
      now: 5,
    });
    expect(vi.mocked(memberShareChatFor)).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Agreement Draft two" }),
    );
    expect(getShareByLocalId(row.localId)?.name).toBe("Agreement Draft two");
  });

  it.each(HOSTILE_SHARE_NAMES)(
    "a later roster whose share name carries %s is refused and the old rows and name stand",
    async (_label, name) => {
      const row = await askedShare();
      await receiveRosterOnMember({ share: getShareByLocalId(row.localId)!, signed: signed(row.shareId, 1), now: 5 });
      const result = await receiveRosterOnMember({
        share: getShareByLocalId(row.localId)!,
        signed: signed(row.shareId, 2, { name, documents: [] }),
        now: 6,
      });
      expect(result).toEqual({ ok: false, reason: "bad_roster" });
      expect(getShareByLocalId(row.localId)).toMatchObject({ name: "Agreement", rosterNumber: 1 });
      expect(listShareDocuments(row.localId).map((doc) => doc.filename)).toEqual(["agreement.md"]);
    },
  );
});

describe("a member is another instance, never this one (Fable review of the LAN reach, LAN-2)", () => {
  afterEach(() => {
    delete process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
  });

  it("a roster naming this instance's own host as a member address is refused", async () => {
    process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = "https://self.example";
    vi.mocked(memberShareChatFor).mockClear();
    const onShareJoined = vi.fn(async () => {});
    setShareFilesHooks({ onShareJoined });
    const row = await askedShare();
    const other = createA2aTestKeys();
    const otherPid = shareUuid();
    // This instance's own row carries its own address and is fine; every other row is another instance.
    const selfRow = { ...member(self, SELF_PID), address: "https://self.example" };
    const ownerAt = (address: string) => ({ ...member(owner, OWNER_PID, true), address });
    const memberAt = (address: string) => ({ ...member(other, otherPid), address });
    for (const members of [
      [ownerAt("https://self.example:5001"), selfRow],
      [ownerAt("https://self.example"), selfRow],
      [member(owner, OWNER_PID, true), selfRow, memberAt("https://self.example:8443")],
    ]) {
      const result = await receiveRosterOnMember({
        share: getShareByLocalId(row.localId)!,
        signed: signed(row.shareId, 1, { members }),
        now: 5,
      });
      expect(result, JSON.stringify(members.map((m) => m.address))).toEqual({ ok: false, reason: "bad_roster" });
    }
    expect(getShareByLocalId(row.localId)).toMatchObject({ state: "asked", rosterNumber: 0 });
    expect(listShareRoster(row.localId)).toEqual([]);
    expect(onShareJoined).not.toHaveBeenCalled();
    expect(vi.mocked(memberShareChatFor)).not.toHaveBeenCalled();

    // The control: the same roster with the other rows elsewhere joins.
    const joined = await receiveRosterOnMember({
      share: getShareByLocalId(row.localId)!,
      signed: signed(row.shareId, 1, {
        members: [member(owner, OWNER_PID, true), selfRow, memberAt("https://other.example")],
      }),
      now: 5,
    });
    expect(joined).toEqual({ ok: true, accepted: 1 });
  });
});
