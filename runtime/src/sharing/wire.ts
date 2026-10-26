/**
 * The share wire's bodies, read once at the boundary (D1, lanes/core.md
 * "Wire").
 *
 * The structure is a TypeBox schema per body; every string a peer chose is then
 * read through the A2A peer-text readers (bounded, no controls or bidi), every
 * address through `normalizeA2aOrigin` and the `https:` rule (finding 22), and
 * every filename through the one filename rule (finding 26). Anything else is
 * `bad_body` (or `bad_address`). A `send` announcement is checked only for
 * `{ v, kind, rosterNumber }` here and handed on raw to files-and-wake's parser
 * (A5).
 */

import { Type, type Static, type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { normalizeA2aOrigin } from "../a2a/origin.js";
import { readA2aDisplayName, readA2aPeerText } from "../a2a/peer-text.js";
import { readA2aPictureVersion } from "../a2a/profile/picture-version.js";
import { readA2aWireAvatarPath } from "../a2a/wire/envelope.js";
import { TEAM_CHAT_MAX_CAUSAL_HOPS } from "../sessions/team-chat.js";
import { isShareUuid } from "./paths.js";
import {
  SHARE_CLAIMED_SENDER_MAX_CHARS,
  SHARE_MESSAGE_MAX_BYTES,
  SHARE_WIRE_VERSION,
  type ShareAgentFacts,
  type ShareProfile,
  type ShareWireRefusal,
} from "./types.js";

export type WireReading<T> = { ok: true; value: T } | { ok: false; reason: ShareWireRefusal };

const BAD_BODY = { ok: false as const, reason: "bad_body" as const };

const KEY_TEXT = Type.String({ minLength: 1, maxLength: 512 });
const ID_TEXT = Type.String({ minLength: 1, maxLength: 128 });
const ProfileSchema = Type.Object({
  displayName: Type.String(),
  installation: Type.Optional(Type.String()),
  avatarPath: Type.Optional(Type.String()),
  avatarVersion: Type.Optional(Type.String()),
});
const AgentSchema = Type.Object({ name: Type.String() });

function check<S extends TSchema>(schema: S, raw: unknown): raw is Static<S> {
  return Value.Check(schema, raw);
}

/** A bare origin in its normalised spelling, `https:` unless plain http is allowed. */
export function readShareAddress(raw: unknown, allowPlainHttp: boolean): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const origin = normalizeA2aOrigin(raw);
  if (!origin || origin !== raw) {
    return null;
  }
  return origin.startsWith("https://") || (allowPlainHttp && origin.startsWith("http://")) ? origin : null;
}

/** The most a share's name may be, in code points (the RPC and card bound it the same). */
export const SHARE_NAME_MAX_CHARS = 200;

/**
 * A share's name, or null (security code review W-3). The one reader of it on
 * both sides: a member reads the roster's name through it, and the owner reads
 * every name it is given through it before a row holds it, so an owner never
 * signs a name its members would refuse. Line breaks fold into spaces; control,
 * direction and invisible formatting characters are refused.
 */
export function readShareName(raw: unknown): string | null {
  return readA2aPeerText(raw, SHARE_NAME_MAX_CHARS, { foldLineBreaks: true });
}

/** What an owner is told when a name it gave cannot be a share's name. */
export const SHARE_NAME_RULE =
  "A share's name is plain text of at most 200 characters, with no control, direction or invisible characters.";

/** A profile as data: a display name required, the rest bounded or dropped. */
export function readShareProfile(raw: Static<typeof ProfileSchema>): ShareProfile | null {
  const displayName = readA2aDisplayName(raw.displayName);
  if (!displayName) {
    return null;
  }
  const installation =
    raw.installation === undefined || raw.installation.trim() === "" ? "" : readA2aDisplayName(raw.installation);
  if (installation === null) {
    return null;
  }
  const avatarPath = readA2aWireAvatarPath(raw.avatarPath);
  const avatarVersion = readA2aPictureVersion(raw.avatarVersion);
  return {
    displayName,
    installation,
    ...(avatarPath ? { avatarPath } : {}),
    ...(avatarVersion ? { avatarVersion } : {}),
  };
}

function readAgent(raw: Static<typeof AgentSchema>): ShareAgentFacts | null {
  const name = readA2aDisplayName(raw.name);
  return name ? { name } : null;
}

const AskBodySchema = Type.Object({
  v: Type.Literal(SHARE_WIRE_VERSION),
  publicKey: KEY_TEXT,
  address: Type.String({ maxLength: 512 }),
  profile: ProfileSchema,
  agent: AgentSchema,
  claimedSender: Type.Optional(Type.String()),
});

export type ShareAskBody = {
  v: 1;
  publicKey: string;
  address: string;
  profile: ShareProfile;
  agent: ShareAgentFacts;
  claimedSender: string | null;
};

export function readShareAskBody(raw: unknown, allowPlainHttp: boolean): WireReading<ShareAskBody> {
  if (!check(AskBodySchema, raw)) {
    return BAD_BODY;
  }
  const address = readShareAddress(raw.address, allowPlainHttp);
  if (!address) {
    return { ok: false, reason: "bad_address" };
  }
  const profile = readShareProfile(raw.profile);
  const agent = readAgent(raw.agent);
  if (!profile || !agent) {
    return BAD_BODY;
  }
  let claimedSender: string | null = null;
  if (raw.claimedSender !== undefined && raw.claimedSender.trim() !== "") {
    claimedSender = readA2aPeerText(raw.claimedSender, SHARE_CLAIMED_SENDER_MAX_CHARS, { foldLineBreaks: true });
    if (claimedSender === null) {
      return BAD_BODY;
    }
  }
  return { ok: true, value: { v: 1, publicKey: raw.publicKey, address, profile, agent, claimedSender } };
}

const AskAnswerSchema = Type.Object({
  v: Type.Literal(SHARE_WIRE_VERSION),
  state: Type.Literal("waiting"),
  requestId: Type.String(),
  shareId: Type.String(),
  owner: Type.Object({ keyId: KEY_TEXT, publicKey: KEY_TEXT }),
});
export type ShareAskAnswer = Static<typeof AskAnswerSchema>;

export function readShareAskAnswer(raw: unknown): WireReading<ShareAskAnswer> {
  if (!check(AskAnswerSchema, raw) || !isShareUuid(raw.requestId) || !isShareUuid(raw.shareId)) {
    return BAD_BODY;
  }
  return { ok: true, value: raw };
}

const SignedRosterSchema = Type.Object({
  body: Type.String({ minLength: 2, maxLength: 60 * 1024 }),
  signature: Type.String({ minLength: 1, maxLength: 256 }),
});
export type SignedShareRoster = Static<typeof SignedRosterSchema>;

const RosterVerbSchema = Type.Union([
  Type.Object({
    v: Type.Literal(SHARE_WIRE_VERSION),
    kind: Type.Literal("roster"),
    roster: SignedRosterSchema,
    welcome: Type.Optional(Type.Object({ requestId: Type.String() })),
  }),
  Type.Object({ v: Type.Literal(SHARE_WIRE_VERSION), kind: Type.Literal("refused"), requestId: Type.String() }),
  Type.Object({
    v: Type.Literal(SHARE_WIRE_VERSION),
    kind: Type.Literal("pull"),
    rosterNumber: Type.Integer({ minimum: 0 }),
  }),
]);
export type ShareRosterVerb = Static<typeof RosterVerbSchema>;

const ChainSchema = Type.Object({ id: ID_TEXT, hop: Type.Integer({ minimum: 0 }) });

const PresenceSchema = Type.Object({
  v: Type.Literal(SHARE_WIRE_VERSION),
  kind: Type.Literal("presence"),
  turn: Type.Union([Type.Literal("running"), Type.Literal("idle")]),
  at: Type.Integer({ minimum: 0 }),
  rosterNumber: Type.Integer({ minimum: 0 }),
});
export type SharePresenceBody = Static<typeof PresenceSchema>;

const SendHeadSchema = Type.Object({
  v: Type.Literal(SHARE_WIRE_VERSION),
  kind: Type.Literal("send"),
  rosterNumber: Type.Integer({ minimum: 0 }),
});

export type ShareAnnounceBody =
  | { kind: "presence"; body: SharePresenceBody }
  | { kind: "send"; rosterNumber: number; body: Record<string, unknown> };

const MessageSchema = Type.Object({
  v: Type.Literal(SHARE_WIRE_VERSION),
  messageId: Type.String(),
  text: Type.String({ minLength: 1 }),
  chain: ChainSchema,
  rosterNumber: Type.Integer({ minimum: 0 }),
  sentAt: Type.Integer({ minimum: 0 }),
});
export type ShareMessageBody = Static<typeof MessageSchema>;

const FetchSchema = Type.Object({
  v: Type.Literal(SHARE_WIRE_VERSION),
  requestId: Type.String(),
  filename: Type.String({ minLength: 1, maxLength: 1024 }),
  rosterNumber: Type.Integer({ minimum: 0 }),
});
export type ShareFetchBody = Static<typeof FetchSchema>;

const LeaveSchema = Type.Object({ v: Type.Literal(SHARE_WIRE_VERSION), at: Type.Integer({ minimum: 0 }) });
export type ShareLeaveBody = Static<typeof LeaveSchema>;

export function readShareRosterVerb(raw: unknown): WireReading<ShareRosterVerb> {
  if (!check(RosterVerbSchema, raw)) {
    return BAD_BODY;
  }
  if (raw.kind === "refused" && !isShareUuid(raw.requestId)) {
    return BAD_BODY;
  }
  if (raw.kind === "roster" && raw.welcome && !isShareUuid(raw.welcome.requestId)) {
    return BAD_BODY;
  }
  return { ok: true, value: raw };
}

export function readShareAnnounce(raw: unknown): WireReading<ShareAnnounceBody> {
  if (check(PresenceSchema, raw)) {
    return { ok: true, value: { kind: "presence", body: raw } };
  }
  if (check(SendHeadSchema, raw)) {
    return { ok: true, value: { kind: "send", rosterNumber: raw.rosterNumber, body: raw as Record<string, unknown> } };
  }
  return BAD_BODY;
}

export function readShareMessage(raw: unknown): WireReading<ShareMessageBody> {
  if (!check(MessageSchema, raw) || !isShareUuid(raw.messageId)) {
    return BAD_BODY;
  }
  if (raw.chain.hop > TEAM_CHAT_MAX_CAUSAL_HOPS) {
    return { ok: false, reason: "hop_limit" };
  }
  if (Buffer.byteLength(raw.text, "utf8") > SHARE_MESSAGE_MAX_BYTES) {
    return { ok: false, reason: "too_large" };
  }
  return { ok: true, value: raw };
}

export function readShareFetch(raw: unknown): WireReading<ShareFetchBody> {
  if (!check(FetchSchema, raw) || !isShareUuid(raw.requestId)) {
    return BAD_BODY;
  }
  return { ok: true, value: raw };
}

export function readShareLeave(raw: unknown): WireReading<ShareLeaveBody> {
  return check(LeaveSchema, raw) ? { ok: true, value: raw } : BAD_BODY;
}

/** The roster number a member body carries, for the pull-before-handle rule (finding 3). */
export function bodyRosterNumber(raw: unknown): number | null {
  const value = (raw as { rosterNumber?: unknown } | null)?.rosterNumber;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}
