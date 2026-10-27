import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createA2aTestEnvironment,
  createA2aTestKeys,
  type A2aTestEnvironment,
  type A2aTestKeys,
} from "../a2a/a2a.test-helpers.js";
import { loadA2aInstanceIdentity } from "../a2a/identity.js";
import { memberShareChatFor } from "./chat.js";
import { resetShareFilesHooksForTests, setShareFilesHooks } from "./files-hooks.js";
import { shareCopyPath } from "./paths.js";
import { receiveRosterOnMember } from "./roster-receive.js";
import { buildRosterBody, signRoster } from "./roster.js";
import { HOSTILE_SHARE_NAMES, memberShareRow, shareUuid } from "./sharing.test-helpers.js";
import { insertMemberShareDocument, listShareDocuments } from "./store-documents.js";
import { listShareRoster } from "./store-roster.js";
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
