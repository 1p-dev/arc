/**
 * Everything Player One-specific that crosses the wire, in one versioned envelope.
 *
 * WHY A VERSION AT ALL. Two Player One instances upgrade independently: the peer on
 * the other side of a grant is somebody else's machine and nobody rolls them
 * together. Every Player One-specific field therefore rides under one namespaced key
 * carrying its own version, and a reader that does not know that version says so
 * instead of guessing. A field read out of an envelope a build does not
 * understand is a guess about somebody else's meaning, and the two places it
 * would show up are an invented human name and a misrouted reply.
 *
 * ONE KEY, NOT A SCATTER. A2A's `Message.metadata` is a free bag and the
 * temptation is one top-level key per fact. That cannot be versioned as a whole,
 * so a half-understood envelope becomes possible. Everything Player One sends sits
 * under `player-one.a2a`, and a reader either understands the whole of it or none.
 *
 * WHAT IS NOT ON THE WIRE. The peer's identity. `docs/conversations.md` is
 * explicit that a sender is vouched for by the AUTHENTICATED peer and namespaced
 * to that connection, so the envelope carries only what a person is called and
 * whether they are a person; the peer id and the grant are stamped on this side
 * from the authenticated request. A remote human label confers no local
 * permission because it never travels as one.
 *
 * TWO WAYS TO NOT UNDERSTAND. Attribution degrades: an unreadable envelope
 * becomes an honestly attributed remote message from the published agent, never
 * an invented human. Anything whose meaning changes behaviour refuses instead,
 * through `requireReadablePlayerOneWireEnvelope`, because degrading a routing or
 * authority fact is the same as guessing it.
 */

import { readA2aHopChain } from "../conversation/hop-guard.js";
import { readA2aDisplayName } from "../peer-text.js";
import { readA2aPictureVersion } from "../profile/picture-version.js";
import { A2A_PLAYER_ONE_METADATA_KEY, A2A_PLAYER_ONE_WIRE_VERSION } from "./metadata-key.js";
import { readA2aWireReceipt, writeA2aWireReceipt, type A2aWireReceipt, type A2aWireReceiptRead } from "./receipt.js";

/**
 * The single key Player One writes into an A2A metadata bag.
 *
 * Its owner is `metadata-key.ts`, which exists so the open route can delete the
 * key from a stranger's body without importing this module -- the one it must
 * provably not reach. Re-exported here because every existing caller names it
 * through this module and a moved constant should not be a rename.
 */
export { A2A_PLAYER_ONE_METADATA_KEY } from "./metadata-key.js";

/** What this build emits. Owned by `metadata-key.ts`, beside the key. */
export { A2A_PLAYER_ONE_WIRE_VERSION } from "./metadata-key.js";

/** The oldest envelope this build can read. Raised only with a migration. */
export const A2A_PLAYER_ONE_WIRE_MIN_READABLE_VERSION = 1;

/**
 * The agent-card extension that says "this endpoint speaks Player One's dialect".
 *
 * The version is in the URI, which is how A2A identifies an extension, so a peer
 * on a later dialect advertises a URI this build simply does not recognise and
 * the exchange falls back to plain A2A rather than to a half-shared vocabulary.
 */
export const A2A_PLAYER_ONE_CARD_EXTENSION_URI = "https://1p.dev/a2a/ext/conversation/v1";

/**
 * The causal chain, so a remote loop is bounded like a local one.
 *
 * Carried inside the versioned envelope rather than as a field of its own,
 * because a build that cannot read the envelope must not read a bound out of it
 * either: a half-understood hop count is worse than none, since it reads as
 * "plenty left".
 */
export type A2aWireChain = { id: string; hop: number };

/** Who actually said this, as the sending instance describes them. */
export type A2aWireAuthor = {
  kind: "human" | "agent";
  /** What to show. Never an identity and never a local principal. */
  displayName: string;
  /**
   * Where the SENDING instance serves this speaker's picture, as a bare path on
   * its own public origin: an agent's, or for a person the operator's own card
   * picture (`profile/own-picture.ts`). Only when there is one.
   *
   * A PATH, NEVER A URL. The receiver joins it to the origin it stored when the
   * pairing was approved, so a peer can say which of its own pictures is meant
   * and nothing about where to fetch it from. A URL here would be a peer
   * choosing where this instance connects, which is the request forgery the
   * guard exists to refuse.
   */
  avatarPath?: string;
  /**
   * Which picture `avatarPath` serves right now: a short hash of it
   * (`profile/picture-version.ts`), only beside a path. The receiver keeps its
   * copy while this matches the version it stored with it, and fetches again,
   * once, when it changes, so a new picture arrives on the next message and an
   * unchanged one costs nothing. Optional: an older peer sends none, and its
   * picture is imported once and kept, as before.
   */
  avatarVersion?: string;
  /**
   * Who this speaker is on the SENDING instance, as an opaque id that stays
   * the same for them across messages and conversations.
   *
   * The sender's keyed digest of its own agent id or of its operator, never
   * the id itself (`a2a/subject-id.ts`), so it says nothing about the other
   * instance except that two messages came from the same speaker. The
   * receiver joins it to the key id of the installation that signed the
   * request, so a peer can only ever name speakers of its own; that pair is
   * the address of the speaker's contact
   * (`conversation/speaker-contact.ts`). Optional: an older peer sends none
   * and the receiver falls back to a key built from the name.
   */
  subjectId?: string;
};

/**
 * The bound on a subject id, and its alphabet.
 *
 * base64url, which is what the sender's digest is written in (43 characters
 * for SHA-256). Generous enough for a future digest, short enough that an
 * address built from it stays a small index key.
 */
export const A2A_SUBJECT_ID_MIN_CHARS = 16;
export const A2A_SUBJECT_ID_MAX_CHARS = 128;
const SUBJECT_ID_SHAPE = /^[A-Za-z0-9_-]+$/;

/**
 * A usable subject id, or nothing.
 *
 * Refused rather than repaired, like the avatar path: a subject id is a key,
 * and a repaired key names somebody else.
 */
export function readA2aWireSubjectId(value: unknown): string | undefined {
  if (
    typeof value !== "string" ||
    value.length < A2A_SUBJECT_ID_MIN_CHARS ||
    value.length > A2A_SUBJECT_ID_MAX_CHARS ||
    !SUBJECT_ID_SHAPE.test(value)
  ) {
    return undefined;
  }
  return value;
}

/** Longer than any agent picture path the sender builds, short of a payload. */
export const A2A_AVATAR_PATH_MAX_CHARS = 256;

/**
 * A plain absolute path, or nothing.
 *
 * Refused rather than repaired, like a display name: a scheme or a leading
 * `//` would name another host, `..` or a backslash would climb out of the path
 * the sender meant, and a query or fragment is more than a path. The character
 * set is what `encodeURIComponent` leaves plus the separators, which covers
 * every path the sending side builds.
 */
export function readA2aWireAvatarPath(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > A2A_AVATAR_PATH_MAX_CHARS) {
    return undefined;
  }
  if (!/^\/[A-Za-z0-9._~%!'()*/-]+$/.test(value) || value.startsWith("//")) {
    return undefined;
  }
  // Decoded as well, because a server decodes `%2e%2e` into the same climb. A
  // lone `.` is refused too: it means nothing a sender would write, and the
  // URL parser would quietly fold it away.
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return undefined;
  }
  if (
    decoded.split("/").some((segment) => segment === ".." || segment === ".") ||
    decoded.includes("\\") ||
    decoded.startsWith("//")
  ) {
    return undefined;
  }
  return value;
}

export type A2aWireEnvelope = {
  version: number;
  author: A2aWireAuthor;
  /** The peer's own context id, echoed so a mismatch is visible rather than silent. */
  contextId?: string;
  /** Absent when a human broke the chain, which is the loop's natural end. */
  chain?: A2aWireChain;
  /**
   * What the sender of this message is telling the other side about a file it
   * RECEIVED. Absent on every ordinary message, and present only when it read
   * cleanly -- a caller whose behaviour depends on it asks
   * `readPlayerOneWireReceipt` instead, which says why it did not.
   */
  receipt?: A2aWireReceipt;
  /**
   * An invitation to join one hosted chat, on the FIRST message of a new
   * conversation (`a2a/invites/`). The token the host minted, carried here and
   * never in the text, so it is never a word a person or a model reads and it
   * rides only the grant's own signed request. Absent on every other message.
   */
  join?: string;
};

export type A2aWireEnvelopeRead =
  | { ok: true; envelope: A2aWireEnvelope }
  | {
      ok: false;
      /**
       * `absent`     nothing Player One-specific was sent; an ordinary A2A client
       * `malformed`  the key is there and cannot be read as an envelope
       * `unsupported_version` a version outside this build's readable range
       */
      reason: "absent" | "malformed" | "unsupported_version";
      observedVersion?: number;
    };

/** The bound on a join token: what the host mints (43 base64url characters) with room to spare. */
export const A2A_JOIN_TOKEN_MAX_CHARS = 256;
const JOIN_TOKEN_SHAPE = /^[A-Za-z0-9_-]+$/;

/**
 * A usable join token, or nothing.
 *
 * Refused rather than repaired, like a subject id: a token is a key, and a
 * repaired one names another invite. Bounded before anything hashes it.
 */
export function readA2aWireJoinToken(value: unknown): string | undefined {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > A2A_JOIN_TOKEN_MAX_CHARS ||
    !JOIN_TOKEN_SHAPE.test(value)
  ) {
    return undefined;
  }
  return value;
}

/**
 * How long a peer's label for a person or an agent may be, and what it may
 * contain.
 *
 * THE RULE MOVED, THE NUMBER DID NOT. `../peer-text.ts` owns "text somebody
 * else wrote, bounded before it is stored or shown" for this envelope and for
 * the share card, which needed exactly the same judgement about which
 * characters reorder a line. Re-exported here because callers name it through
 * this module and because a label's bound is part of this wire's contract.
 */
export { A2A_DISPLAY_NAME_MAX_CHARS } from "../peer-text.js";

function readAuthor(value: unknown): A2aWireAuthor | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const row = value as Record<string, unknown>;
  if (row.kind !== "human" && row.kind !== "agent") {
    return null;
  }
  const displayName = readA2aDisplayName(row.displayName);
  if (!displayName) {
    return null;
  }
  // A picture that cannot be read leaves an author without one, never an
  // unreadable author: who spoke matters more than what they look like. A
  // person's picture travels too since 2026-09-23 (the operator's card).
  const avatarPath = readA2aWireAvatarPath(row.avatarPath);
  // A version says which picture the path serves, so it means nothing without one.
  const avatarVersion = avatarPath ? readA2aPictureVersion(row.avatarVersion) : undefined;
  // The same for a subject id: without one the speaker is keyed by name, which
  // is how an older peer is keyed anyway.
  const subjectId = readA2aWireSubjectId(row.subjectId);
  return {
    kind: row.kind,
    displayName,
    ...(avatarPath ? { avatarPath } : {}),
    ...(avatarVersion ? { avatarVersion } : {}),
    ...(subjectId ? { subjectId } : {}),
  };
}

/**
 * Read Player One's envelope out of an A2A metadata bag.
 *
 * Never throws and never partially succeeds: a caller gets a whole envelope or a
 * reason it did not.
 */
export function readPlayerOneWireEnvelope(metadata: unknown): A2aWireEnvelopeRead {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return { ok: false, reason: "absent" };
  }
  const raw = (metadata as Record<string, unknown>)[A2A_PLAYER_ONE_METADATA_KEY];
  if (raw === undefined || raw === null) {
    return { ok: false, reason: "absent" };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "malformed" };
  }
  const row = raw as Record<string, unknown>;
  const version = typeof row.v === "number" && Number.isInteger(row.v) ? row.v : null;
  if (version === null) {
    return { ok: false, reason: "malformed" };
  }
  if (version < A2A_PLAYER_ONE_WIRE_MIN_READABLE_VERSION || version > A2A_PLAYER_ONE_WIRE_VERSION) {
    return { ok: false, reason: "unsupported_version", observedVersion: version };
  }
  const author = readAuthor(row.author);
  if (!author) {
    return { ok: false, reason: "malformed", observedVersion: version };
  }
  const contextId = typeof row.contextId === "string" && row.contextId.trim() ? row.contextId.trim() : undefined;
  // Through the runtime's own normaliser, so a peer cannot post a chain shape
  // this build would read differently from the local path that made one.
  const chain = readA2aHopChain(row.chain);
  // ATTRIBUTION DOES NOT DEPEND ON IT. A receipt that cannot be read leaves an
  // envelope without one rather than an unreadable envelope, because who said a
  // thing and what they said about a file are different facts and a message
  // must not lose its author over the second. A caller whose behaviour depends
  // on the receipt asks `readPlayerOneWireReceipt`, which says why it did not read.
  const receipt = readA2aWireReceipt(row.receipt);
  // The same for a join token: one that cannot be read is no join, and the
  // host then answers the message as the ordinary one it otherwise is.
  const join = readA2aWireJoinToken(row.join);
  return {
    ok: true,
    envelope: {
      version,
      author,
      ...(contextId ? { contextId } : {}),
      ...(chain ? { chain } : {}),
      ...(receipt.ok ? { receipt: receipt.receipt } : {}),
      ...(join ? { join } : {}),
    },
  };
}

/** The bag this build writes. */
export function writePlayerOneWireEnvelope(envelope: Omit<A2aWireEnvelope, "version">): Record<string, unknown> {
  return {
    [A2A_PLAYER_ONE_METADATA_KEY]: {
      v: A2A_PLAYER_ONE_WIRE_VERSION,
      author: envelope.author,
      ...(envelope.contextId ? { contextId: envelope.contextId } : {}),
      ...(envelope.chain ? { chain: envelope.chain } : {}),
      ...(envelope.receipt ? { receipt: writeA2aWireReceipt(envelope.receipt) } : {}),
      ...(envelope.join ? { join: envelope.join } : {}),
    },
  };
}

/**
 * The receipt on a message's bag, or why there is not one.
 *
 * SEPARATE FROM THE ENVELOPE READ, and the split is the module's own rule:
 * attribution degrades, a fact that decides behaviour refuses. Whether a file
 * arrived decides what a chat says, so the caller that acts on it needs the
 * REASON there is no receipt -- an ordinary message with none, a peer on a
 * content contract this build does not know, or a bag that cannot be read --
 * and not merely its absence.
 *
 * An envelope this build cannot read at all carries no receipt either: a
 * receipt inside a version we do not understand is a fact stated under rules we
 * cannot see.
 */
export function readPlayerOneWireReceipt(metadata: unknown): A2aWireReceiptRead {
  const read = readPlayerOneWireEnvelope(metadata);
  if (!read.ok) {
    return read.reason === "absent"
      ? { ok: false, reason: "absent" }
      : {
          ok: false,
          reason: "malformed",
          ...(read.observedVersion === undefined ? {} : { observedVersion: read.observedVersion }),
        };
  }
  if (!metadata || typeof metadata !== "object") {
    return { ok: false, reason: "absent" };
  }
  const raw = (metadata as Record<string, unknown>)[A2A_PLAYER_ONE_METADATA_KEY] as Record<string, unknown>;
  return readA2aWireReceipt(raw.receipt);
}

/**
 * Who to attribute a message to, whatever the envelope turned out to be.
 *
 * The degrade path, and the only one attribution takes: an absent, malformed or
 * too-new envelope is an honest message from the published agent. It is never an
 * invented human, and it is never the local operator.
 */
export function resolveA2aWireAuthor(read: A2aWireEnvelopeRead, publishedAgentName: string): A2aWireAuthor {
  return read.ok ? read.envelope.author : { kind: "agent", displayName: publishedAgentName };
}

/**
 * Every token a wire refusal can carry.
 *
 * A machine token beside the sentence, for the same reason every other refusal
 * in this feature has one: a peer, a page or a log reader has to branch on the
 * cause, and a sentence is not something to branch on. `wire_version_unsupported`
 * is also a member of `conversation/native-state.ts`'s exchange-refusal
 * vocabulary, so the two surfaces say one word for one cause.
 */
export const A2A_WIRE_REFUSAL_REASONS = [
  "wire_envelope_absent",
  "wire_envelope_malformed",
  "wire_version_unsupported",
] as const;

export type A2aWireRefusalReason = (typeof A2A_WIRE_REFUSAL_REASONS)[number];

/**
 * The envelope, or a refusal.
 *
 * For a caller whose behaviour depends on understanding it. Attribution degrades;
 * a fact that decides where something goes or what it may do does not, and an
 * instance too old to read a newer peer says exactly that rather than acting on
 * half of it.
 */
export function requireReadablePlayerOneWireEnvelope(
  read: A2aWireEnvelopeRead,
): { ok: true; envelope: A2aWireEnvelope } | { ok: false; reason: A2aWireRefusalReason; detail: string } {
  if (read.ok) {
    return read;
  }
  if (read.reason === "unsupported_version") {
    return {
      ok: false,
      reason: "wire_version_unsupported",
      detail: `this instance reads Player One A2A envelope versions ${A2A_PLAYER_ONE_WIRE_MIN_READABLE_VERSION} to ${A2A_PLAYER_ONE_WIRE_VERSION}; the peer sent ${read.observedVersion}`,
    };
  }
  return read.reason === "absent"
    ? { ok: false, reason: "wire_envelope_absent", detail: "the peer sent no Player One A2A envelope" }
    : { ok: false, reason: "wire_envelope_malformed", detail: "the peer's Player One A2A envelope could not be read" };
}
