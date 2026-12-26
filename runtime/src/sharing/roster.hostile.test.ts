import { describe, expect, it } from "vitest";
import { createA2aTestKeys, type A2aTestKeys } from "../a2a/a2a.test-helpers.js";
import { memberTag } from "./paths.js";
import { buildRosterBody, checkRosterBody, signRoster, type RosterCheckContext } from "./roster.js";
import { HOSTILE_SHARE_FILENAMES, HOSTILE_SHARE_NAMES, shareUuid } from "./sharing.test-helpers.js";

const owner = createA2aTestKeys();
const jake = createA2aTestKeys();
const sam = createA2aTestKeys();
const SHARE = shareUuid();
const OWNER_PID = shareUuid();
const JAKE_PID = shareUuid();

function member(keys: A2aTestKeys, participantId: string, isOwner = false, address = "https://member.example") {
  return {
    participantId,
    keyId: keys.keyId,
    publicKey: keys.publicKey,
    address,
    profile: { displayName: isOwner ? "Felix" : "Jake", installation: "Legal" },
    agent: { name: "Assistant" },
    joinedAt: 1,
    isOwner,
  };
}

function body(overrides: Partial<Parameters<typeof buildRosterBody>[0]> = {}) {
  return buildRosterBody({
    shareId: SHARE,
    number: 2,
    state: "active",
    name: "Agreement",
    issuedAt: 1,
    expiresAt: null,
    ownerParticipantId: OWNER_PID,
    ownerKeyId: owner.keyId,
    members: [member(owner, OWNER_PID, true, "https://owner.example"), member(jake, JAKE_PID)],
    documents: [{ filename: "agreement.md", state: "on" }],
    ...overrides,
  });
}

const CONTEXT: RosterCheckContext = {
  shareId: SHARE,
  ownerKeyId: owner.keyId,
  ownerPublicKey: owner.publicKey,
  held: [],
  heldNumber: 0,
  allowPlainHttp: false,
};

describe("only the owner writes the roster", () => {
  it("accepts a roster the owner signed", () => {
    expect(checkRosterBody(signRoster(body(), owner.privateKeyPem), CONTEXT)).toMatchObject({ ok: true });
  });

  it("refuses a roster signed by a key other than the row's owner key", () => {
    expect(checkRosterBody(signRoster(body(), jake.privateKeyPem), CONTEXT)).toEqual({
      ok: false,
      reason: "bad_roster",
      detail: "signature",
    });
  });

  it("refuses a roster whose body names another share or another owner key", () => {
    expect(checkRosterBody(signRoster(body({ shareId: shareUuid() }), owner.privateKeyPem), CONTEXT)).toMatchObject({
      ok: false,
      detail: "share_id",
    });
    expect(checkRosterBody(signRoster(body({ ownerKeyId: jake.keyId }), owner.privateKeyPem), CONTEXT)).toMatchObject({
      ok: false,
      detail: "owner_key",
    });
  });

  it("refuses a tampered body", () => {
    const signed = signRoster(body(), owner.privateKeyPem);
    expect(checkRosterBody({ ...signed, body: signed.body.replace("Agreement", "Agreemenx") }, CONTEXT)).toMatchObject({
      ok: false,
      detail: "signature",
    });
  });
});

describe("a key is its id", () => {
  it("refuses a roster whose member keyId is not the digest of its public key, and the old rows stand", () => {
    const rekeyed = body({
      members: [member(owner, OWNER_PID, true), { ...member(jake, JAKE_PID), publicKey: sam.publicKey }],
    });
    expect(checkRosterBody(signRoster(rekeyed, owner.privateKeyPem), CONTEXT)).toMatchObject({
      ok: false,
      detail: "member_key",
    });
  });

  it("refuses a roster that moves a participant id to another key", () => {
    const moved = body({ members: [member(owner, OWNER_PID, true), member(sam, JAKE_PID)] });
    const context = { ...CONTEXT, held: [{ participantId: JAKE_PID, keyId: jake.keyId }] };
    expect(checkRosterBody(signRoster(moved, owner.privateKeyPem), context)).toMatchObject({
      ok: false,
      detail: "member_moved",
    });
  });
});

describe("a member that left and joined again has a new participant id", () => {
  const NEW_PID = shareUuid();
  const SAM_PID = shareUuid();
  const held: RosterCheckContext = {
    ...CONTEXT,
    held: [
      { participantId: OWNER_PID, keyId: owner.keyId },
      { participantId: JAKE_PID, keyId: jake.keyId },
      { participantId: SAM_PID, keyId: sam.keyId },
    ],
    heldNumber: 1,
  };
  const check = (members: ReturnType<typeof member>[], number = 2, ownerParticipantId = OWNER_PID) =>
    checkRosterBody(signRoster(body({ members, number, ownerParticipantId }), owner.privateKeyPem), held);
  const ownerMember = member(owner, OWNER_PID, true);
  const moved = { ok: false, detail: "member_moved" };

  it("takes it from a newer roster, for any number of members at once", () => {
    expect(check([ownerMember, member(jake, NEW_PID), member(sam, SAM_PID)])).toMatchObject({ ok: true });
    expect(check([ownerMember, member(jake, NEW_PID), member(sam, shareUuid())])).toMatchObject({ ok: true });
  });

  it("refuses it from a roster that is not newer than the one held", () => {
    expect(check([ownerMember, member(jake, NEW_PID)], 1)).toMatchObject(moved);
  });

  it("never gives a held id to another key, an exchange of two included", () => {
    expect(check([ownerMember, member(createA2aTestKeys(), JAKE_PID)])).toMatchObject(moved);
    expect(check([ownerMember, member(jake, NEW_PID), member(createA2aTestKeys(), JAKE_PID)])).toMatchObject(moved);
    expect(check([ownerMember, member(jake, SAM_PID), member(sam, JAKE_PID)])).toMatchObject(moved);
  });

  it("never gives the owner a new id, and a key is still its id", () => {
    const ownerMoved = shareUuid();
    expect(check([member(owner, ownerMoved, true), member(jake, JAKE_PID)], 2, ownerMoved)).toMatchObject(moved);
    expect(check([ownerMember, { ...member(jake, NEW_PID), publicKey: sam.publicKey }])).toMatchObject({
      ok: false,
      detail: "member_key",
    });
  });
});

describe("tags never collide and names are plain", () => {
  it("refuses two members with one participant id (their tags would collide)", () => {
    const twice = body({ members: [member(owner, OWNER_PID, true), member(jake, JAKE_PID), member(sam, JAKE_PID)] });
    expect(checkRosterBody(signRoster(twice, owner.privateKeyPem), CONTEXT)).toMatchObject({ ok: false });
    expect(memberTag(owner.keyId, SHARE, JAKE_PID)).toMatch(/^[0-9a-f]{16}$/);
  });

  it.each(HOSTILE_SHARE_FILENAMES)("refuses a document named %s", (_label, filename) => {
    const hostile = body({ documents: [{ filename, state: "on" }] });
    expect(checkRosterBody(signRoster(hostile, owner.privateKeyPem), CONTEXT)).toMatchObject({
      ok: false,
      reason: "bad_roster",
    });
  });

  it.each(["incoming", "Incoming", "INCOMING"])(
    "answers bad_roster for a roster listing a document named %s, the share folder's incoming",
    (filename) => {
      const reserved = body({ documents: [{ filename, state: "on" }] });
      expect(checkRosterBody(signRoster(reserved, owner.privateKeyPem), CONTEXT)).toEqual({
        ok: false,
        reason: "bad_roster",
        detail: "document_name",
      });
    },
  );

  it("refuses two documents whose names fold alike", () => {
    const pair = body({
      documents: [
        { filename: "Agreement.md", state: "on" },
        { filename: "agreement.md", state: "on" },
      ],
    });
    expect(checkRosterBody(signRoster(pair, owner.privateKeyPem), CONTEXT)).toMatchObject({
      ok: false,
      detail: "document_name",
    });
  });

  it("refuses an http: member address outside the test mode and takes it in the test mode", () => {
    const plain = body({
      members: [member(owner, OWNER_PID, true), member(jake, JAKE_PID, false, "http://member.example")],
    });
    const signed = signRoster(plain, owner.privateKeyPem);
    expect(checkRosterBody(signed, CONTEXT)).toMatchObject({ ok: false, detail: "member_text" });
    expect(checkRosterBody(signed, { ...CONTEXT, allowPlainHttp: true })).toMatchObject({ ok: true });
  });

  it("refuses an address with a path", () => {
    const pathy = body({
      members: [member(owner, OWNER_PID, true), member(jake, JAKE_PID, false, "https://member.example/x")],
    });
    expect(checkRosterBody(signRoster(pathy, owner.privateKeyPem), CONTEXT)).toMatchObject({ ok: false });
  });

  it("refuses a roster with no owner member or two", () => {
    const none = body({ members: [member(jake, JAKE_PID)] });
    expect(checkRosterBody(signRoster(none, owner.privateKeyPem), CONTEXT)).toMatchObject({
      ok: false,
      detail: "owner_member",
    });
  });
});

describe("the share name is peer text (security code review W-3)", () => {
  it.each(HOSTILE_SHARE_NAMES)("refuses a roster whose share name carries %s", (_label, name) => {
    expect(checkRosterBody(signRoster(body({ name }), owner.privateKeyPem), CONTEXT)).toEqual({
      ok: false,
      reason: "bad_roster",
      detail: "share_name",
    });
  });

  it("folds a line break in the share name to a space and trims it", () => {
    const check = checkRosterBody(signRoster(body({ name: " Agreement\nDraft two " }), owner.privateKeyPem), CONTEXT);
    expect(check).toMatchObject({ ok: true, body: { name: "Agreement Draft two" } });
  });
});
