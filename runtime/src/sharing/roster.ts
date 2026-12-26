/**
 * The signed roster: the owner's list of who is in a share and which of its
 * documents are on (PLAN.md "the roster authorises"; lanes/core.md "Wire").
 *
 * The body travels as JSON text with a detached Ed25519 signature by the
 * owner's A2A key over its UTF-8 bytes, so every member verifies the exact
 * bytes the owner signed. `checkRosterBody` is the one gate a received roster
 * passes before a row moves, and it refuses `bad_roster` on any of: a bad
 * signature, another share's id, another owner key (finding 1), a member key
 * id that is not its key's digest or a participant id moved to another key
 * (finding 2), a share name the peer-text rule refuses (W-3), colliding
 * member tags (finding 4), a filename the rule refuses
 * or two that fold alike (finding 26), an `http:` address outside the test
 * mode (finding 22), or more than 50 members or 200 documents. Pure: no I/O.
 */

import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { readA2aDisplayName } from "../a2a/peer-text.js";
import { deriveDeviceIdFromPublicKey, signDevicePayload, verifyDeviceSignature } from "../infra/device-identity.js";
import { isShareUuid, memberTag, readShareFilename } from "./paths.js";
import type { ShareRosterMember } from "./store-rows.js";
import {
  SHARE_MAX_DOCUMENTS,
  SHARE_MAX_MEMBERS,
  SHARE_WIRE_VERSION,
  type ShareAgentFacts,
  type ShareProfile,
} from "./types.js";
import { readShareAddress, readShareName, readShareProfile, type SignedShareRoster } from "./wire.js";

const RosterMemberSchema = Type.Object({
  participantId: Type.String(),
  keyId: Type.String({ minLength: 1, maxLength: 512 }),
  publicKey: Type.String({ minLength: 1, maxLength: 512 }),
  address: Type.String({ maxLength: 512 }),
  profile: Type.Object({
    displayName: Type.String(),
    installation: Type.Optional(Type.String()),
    avatarPath: Type.Optional(Type.String()),
    avatarVersion: Type.Optional(Type.String()),
  }),
  agent: Type.Object({ name: Type.String() }),
  joinedAt: Type.Integer({ minimum: 0 }),
  isOwner: Type.Boolean(),
});

const RosterBodySchema = Type.Object({
  v: Type.Literal(SHARE_WIRE_VERSION),
  shareId: Type.String(),
  number: Type.Integer({ minimum: 1 }),
  state: Type.Union([Type.Literal("active"), Type.Literal("ended"), Type.Literal("expired")]),
  name: Type.String({ maxLength: 512 }),
  kind: Type.Literal("files"),
  issuedAt: Type.Integer({ minimum: 0 }),
  expiresAt: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  owner: Type.Object({ participantId: Type.String(), keyId: Type.String() }),
  members: Type.Array(RosterMemberSchema, { maxItems: SHARE_MAX_MEMBERS }),
  documents: Type.Array(
    Type.Object({
      filename: Type.String({ maxLength: 1024 }),
      state: Type.Union([Type.Literal("on"), Type.Literal("off")]),
    }),
    { maxItems: SHARE_MAX_DOCUMENTS },
  ),
});

export type ShareRosterBodyMember = {
  participantId: string;
  keyId: string;
  publicKey: string;
  address: string;
  profile: ShareProfile;
  agent: ShareAgentFacts;
  joinedAt: number;
  isOwner: boolean;
};

export type ShareRosterBody = Omit<Static<typeof RosterBodySchema>, "members"> & { members: ShareRosterBodyMember[] };

/** The body an owner signs. Field order is fixed so a re-sign of the same facts is the same bytes. */
export function buildRosterBody(params: {
  shareId: string;
  number: number;
  state: "active" | "ended" | "expired";
  name: string;
  issuedAt: number;
  expiresAt: number | null;
  ownerParticipantId: string;
  ownerKeyId: string;
  members: ReadonlyArray<
    Pick<
      ShareRosterMember,
      "participantId" | "keyId" | "publicKey" | "address" | "profile" | "agent" | "joinedAt" | "isOwner"
    >
  >;
  documents: ReadonlyArray<{ filename: string; state: "on" | "off" }>;
}): ShareRosterBody {
  return {
    v: SHARE_WIRE_VERSION,
    shareId: params.shareId,
    number: params.number,
    state: params.state,
    name: params.name,
    kind: "files",
    issuedAt: params.issuedAt,
    expiresAt: params.expiresAt,
    owner: { participantId: params.ownerParticipantId, keyId: params.ownerKeyId },
    members: params.members.map((member) => ({
      participantId: member.participantId,
      keyId: member.keyId,
      publicKey: member.publicKey,
      address: member.address,
      profile: member.profile,
      agent: member.agent,
      joinedAt: member.joinedAt,
      isOwner: member.isOwner,
    })),
    documents: params.documents.map((doc) => ({ filename: doc.filename, state: doc.state })),
  };
}

export function signRoster(body: ShareRosterBody, privateKeyPem: string): SignedShareRoster {
  const text = JSON.stringify(body);
  return { body: text, signature: signDevicePayload(privateKeyPem, text) };
}

export function verifyRoster(signed: SignedShareRoster, ownerPublicKey: string): boolean {
  return verifyDeviceSignature(ownerPublicKey, signed.body, signed.signature);
}

export type RosterCheckContext = {
  /** The share id the route or the row names. */
  shareId: string;
  /** The owner key this side holds for the share (the member row's, or our own on the owner side). */
  ownerKeyId: string;
  ownerPublicKey: string;
  /** The roster rows this side holds now, for participant and key continuity. */
  held: ReadonlyArray<Pick<ShareRosterMember, "participantId" | "keyId">>;
  /** The roster number this side holds now. */
  heldNumber: number;
  allowPlainHttp: boolean;
};

export type RosterCheck = { ok: true; body: ShareRosterBody } | { ok: false; reason: "bad_roster"; detail: string };

function bad(detail: string): RosterCheck {
  return { ok: false, reason: "bad_roster", detail };
}

function keyIdOf(publicKey: string): string | null {
  try {
    return deriveDeviceIdFromPublicKey(publicKey);
  } catch {
    return null;
  }
}

/** The one gate a received roster passes before any row moves. */
export function checkRosterBody(signed: SignedShareRoster, context: RosterCheckContext): RosterCheck {
  if (!verifyRoster(signed, context.ownerPublicKey)) {
    return bad("signature");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(signed.body);
  } catch {
    return bad("json");
  }
  if (!Value.Check(RosterBodySchema, parsed)) {
    return bad("shape");
  }
  const raw = parsed;
  if (raw.shareId !== context.shareId) {
    return bad("share_id");
  }
  if (raw.owner.keyId !== context.ownerKeyId) {
    return bad("owner_key");
  }
  if (!isShareUuid(raw.owner.participantId)) {
    return bad("owner_participant");
  }
  // The share name is peer text like every other string on this wire (W-3):
  // it titles the member's chat and every notice.
  const name = readShareName(raw.name);
  if (!name) {
    return bad("share_name");
  }
  const heldKeyByParticipant = new Map(context.held.map((row) => [row.participantId, row.keyId]));
  const heldParticipantByKey = new Map(context.held.map((row) => [row.keyId, row.participantId]));
  const participants = new Set<string>();
  const keys = new Set<string>();
  const tags = new Set<string>();
  const members: ShareRosterBodyMember[] = [];
  let owners = 0;
  for (const member of raw.members) {
    if (!isShareUuid(member.participantId) || participants.has(member.participantId) || keys.has(member.keyId)) {
      return bad("member_identity");
    }
    if (keyIdOf(member.publicKey) !== member.keyId) {
      return bad("member_key");
    }
    const heldKey = heldKeyByParticipant.get(member.participantId);
    const heldParticipant = heldParticipantByKey.get(member.keyId);
    // A held id never takes another key. A held key takes a new id only from a newer roster: the member left and joined
    // again, and every approval gives a new id. The owner never leaves, and its documents hang on its id.
    const rejoined = raw.number > context.heldNumber && member.keyId !== context.ownerKeyId;
    if (
      (heldKey !== undefined && heldKey !== member.keyId) ||
      (heldParticipant !== undefined && heldParticipant !== member.participantId && !rejoined)
    ) {
      return bad("member_moved");
    }
    const tag = memberTag(context.ownerKeyId, raw.shareId, member.participantId);
    if (tags.has(tag)) {
      return bad("member_tag");
    }
    const address = readShareAddress(member.address, context.allowPlainHttp);
    const profile = readShareProfile(member.profile);
    if (!address || !profile) {
      return bad("member_text");
    }
    if (member.isOwner) {
      owners += 1;
      if (member.keyId !== raw.owner.keyId || member.participantId !== raw.owner.participantId) {
        return bad("owner_member");
      }
    }
    participants.add(member.participantId);
    keys.add(member.keyId);
    tags.add(tag);
    members.push({
      participantId: member.participantId,
      keyId: member.keyId,
      publicKey: member.publicKey,
      address,
      profile,
      agent: { name: readA2aDisplayName(member.agent.name) ?? "" },
      joinedAt: member.joinedAt,
      isOwner: member.isOwner,
    });
  }
  if (owners !== 1) {
    return bad("owner_member");
  }
  const names = new Set<string>();
  for (const doc of raw.documents) {
    const reading = readShareFilename(doc.filename);
    if (!reading.ok || names.has(reading.nameKey)) {
      return bad("document_name");
    }
    names.add(reading.nameKey);
  }
  return { ok: true, body: { ...raw, name, members } };
}
